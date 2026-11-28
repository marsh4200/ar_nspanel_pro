// AR NSPanel Pro — panel app.
//
// Speaks the integration's MQTT protocol (see PROTOCOL.md at the repo root):
//   subscribes  {base}/config/{panels,device,license}, {base}/state/#, {base}/cmd/#,
//               {prefix}/discover, plus each alarm page's Alarmo topics
//   publishes   {base}/avail (LWT), {base}/event, {base}/sys/*
// The app owns visuals; the integration owns behaviour.

import { MqttClient } from "./mqtt.js";
import * as native from "./native.js";
import { h, glyph, iconSprite, parseJson, uid, pad2 } from "./util.js";
import { swipe, press } from "./gestures.js";
import { buildPage, alarmTopics } from "./pages.js";
import { rsClockView } from "./rsclock.js";
import { clockView } from "./clock.js";
import { MusicAssistant } from "./ma.js";
import { Spotify } from "./spotify.js";
import * as sound from "./sound.js";
import { initKnob } from "./knob.js";
import { buildElegant, EL_SKINS } from "./elegant.js";
import { wifiSection } from "./wifi.js";
import { askPin, pinSet } from "./pin.js";
import { intercomEngine, IC_TOPIC } from "./intercom.js";

const VERSION = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "dev";
const PREFIX = "ar-nspanel-pro/panel";
const LEGACY_THEMES = { cream: "warm-minimal", creamLed: "warm-minimal", white: "gallery-white", tech: "tech-loft", techLed: "tech-loft" };
const LEVEL_COLOR = { info: "#12b0f0", success: "#3fb950", warning: "#e3a008", error: "#f2543d" };
const LEVEL_ICON = { info: "notification", success: "shield-check", warning: "shield-alert", error: "shield-x" };

const log = (...a) => {
  if (window.console) console.log("[panel]", ...a);
};

// --- state -------------------------------------------------------------------

let settings = native.loadSettings();
let deviceId = settings.deviceId || "";
let base = "";
let mqtt = null;
let connected = false;
let disconnectedSince = Date.now();

let panels = native.cacheGet("panels");
// Residence settings (gear button): the customer's own screensaver, clock and
// night choices, kept on this panel and laid over the device config. Only used
// while the panel is on the Residence style; every other style sees the config as is.
let localDev = native.cacheGet("pref.device");
let deviceRaw = native.cacheGet("device") || {};
let device = withLocal(deviceRaw);
let mirror = native.cacheGet("mirror") || {};
const overlays = {}; // optimistic: key -> {patch, until}
const alarmStates = {}; // Alarmo state topic -> state string
let alarmClock = native.cacheGet("alarmClock") || { enabled: false, hour: 7, minute: 0 };
let licence = { valid: false, reason: "missing" };
let licenceToken = null;

let views = []; // [{page, view}]
let pageIdx = 0;
let awake = true;
let screenOff = false;
let lastActivity = Date.now();
let sleptAt = 0;
let returnedHome = false;
let manualBrightness = null; // from cmd/screen dim
// the customer's own brightness (Residence settings), kept on the panel; null = as set up
let userBrightness = typeof native.cacheGet("userBrightness") === "number" ? native.cacheGet("userBrightness") : null;
let lux = null;
let proxNear = false;
let motion = false;
let motionClearTimer = null;
let bootAt = Date.now();
// HDL S57 (Allwinner A64, Mali-400, Android 6): the weakest panel. There the
// screensaver doesn't animate, nothing animates under it, page redraws are
// batched and the offline copy of HA's states is saved less often (each save
// is a whole-file write the page waits for). Every other panel: unchanged.
const S57 = /sc3859q/i.test(navigator.userAgent || "");
if (S57) document.documentElement.classList.add("ar-s57");
const asleepClass = (on) => S57 && document.documentElement.classList.toggle("ar-asleep", !!on);

const ma = new MusicAssistant(() => {}, log);
// Spotify screen: Home Assistant's Spotify integration hands over the token
const spotify = new Spotify(() => publish("event", { button: "sp", action: "token" }, false), () => {});

// --- DOM scaffold ------------------------------------------------------------

const root = h("div");
root.id = "viewport";
const stage = h("div.screen.themed.kitscreen");
stage.id = "stage";
const pagesEl = h("div");
pagesEl.id = "pages";
const dotsEl = h("div");
dotsEl.id = "dots";
const saverEl = h("div");
saverEl.id = "screensaver";
const notifyEl = h("div");
notifyEl.id = "notify";
const ringEl = h("div");
ringEl.id = "ring";
const watermarkEl = h("div", null, h("div", null, "AR NSPanel Pro · unlicensed"));
watermarkEl.id = "watermark";
const statusEl = h("div");
statusEl.id = "status";
const waitingEl = h("div");
waitingEl.id = "waiting";
const settingsEl = h("div");
settingsEl.id = "settings";
const cornerEl = h("div");
cornerEl.id = "corner";
const licEl = h("div");
licEl.id = "licence";

[pagesEl, dotsEl, waitingEl, watermarkEl, saverEl, notifyEl, ringEl, statusEl, cornerEl, settingsEl, licEl].forEach((e) =>
  stage.appendChild(e),
);
root.appendChild(stage);
document.body.appendChild(iconSprite());
document.body.appendChild(root);

// The layout is authored 480 wide (the panel's native width). The screen area a
// device actually gives the WebView is not always square — status/navigation
// bars, or a taller panel — so scale to the WIDTH and let the stage be as tall
// as the screen allows: grid rows, the camera strip and the music list stretch
// into it instead of leaving black bands top and bottom.
function fit() {
  const w = window.innerWidth || 480;
  const hgt = window.innerHeight || 480;
  const s = w / 480;
  // Exactly the height the screen has (floored, so rounding never pushes the
  // last row off a wide screen — e.g. the HDL Source 10 at 2000x1200 gives a
  // 480x288 stage; the old 320 minimum cut the bottom 32 units off).
  const stageH = Math.max(160, Math.floor(hgt / s));
  window.__arScale = s;
  window.__arFit = { w: w, h: hgt, scale: Math.round(s * 1000) / 1000, stageH: stageH, dpr: window.devicePixelRatio || 1 };
  stage.style.setProperty("--stage-h", stageH + "px");
  // Wide screens (HDL Source 10: 480x288) get the compact clock / weather.
  stage.classList.toggle("short", stageH < 400);
  stage.style.height = stageH + "px";
  stage.style.transform = "scale(" + s + ")";
  stage.style.webkitTransform = stage.style.transform;
  pagesEl.style.height = stageH + "px";
}
window.addEventListener("resize", fit);
fit();

// --- helpers -----------------------------------------------------------------

function theme() {
  const t = device.theme || (panels && panels.theme) || "tech-loft";
  return LEGACY_THEMES[t] || t;
}

function publish(sub, payload, retain) {
  if (!mqtt || !base) return false;
  return mqtt.publish(base + "/" + sub, typeof payload === "string" ? payload : JSON.stringify(payload), !!retain);
}

function publishRaw(topic, payload, retain) {
  if (!mqtt) return false;
  return mqtt.publish(topic, payload, !!retain);
}

function currentPage() {
  return views[pageIdx] ? views[pageIdx].page : null;
}

let mirrorSaveTimer = null;
function saveMirrorSoon() {
  clearTimeout(mirrorSaveTimer);
  if (S57) {
    // S57: at most one save every 30 s, however busy the house is
    if (mirrorSaveTimer) return;
    mirrorSaveTimer = setTimeout(() => {
      mirrorSaveTimer = null;
      native.cacheSet("mirror", mirror);
    }, 30000);
    return;
  }
  mirrorSaveTimer = setTimeout(() => native.cacheSet("mirror", mirror), 3000);
}

// ctx handed to tiles/pages
const ctx = {
  // Settings > Panel > Restart panel: Home Assistant restarts this panel over ADB
  restartPanel() {
    if (!connected) return false;
    publish("sys/reboot", { at: Date.now() }, false);
    return true;
  },
  get(key) {
    const m = mirror[key];
    const o = overlays[key];
    if (o && Date.now() < o.until) return Object.assign({}, m || {}, o.patch);
    return m;
  },
  optimistic(key, patch) {
    overlays[key] = { patch, until: Date.now() + 4000 };
    setTimeout(() => {
      const o = overlays[key];
      if (o && Date.now() >= o.until) {
        delete overlays[key];
        updateKey(key);
      }
    }, 4100);
  },
  event(button, action, extra) {
    activity();
    const page = currentPage();
    const payload = { button, action, page: page ? page.id : null };
    if (extra) for (const k in extra) payload[k] = extra[k];
    if (!publish("event", payload, false)) log("event not sent (offline)", button, action);
  },
  publishRaw,
  device: () => device,
  // Residence: Settings > Look > Designs > "Show the clock screen now"
  sleepNow: () => sleep("button"),
  theme,
  alarmClock: () => alarmClock,
  alarmState: (topic) => alarmStates[topic],
  awake: () => awake,
  ma: () => ma,
  spotify: () => spotify,
  // Residence settings (gear button): the customer's brightness and own choices,
  // kept on this panel. Nothing else uses them.
  brightness: {
    get: () => userBrightness,
    auto: () => !!(device.autoBrightness && device.autoBrightness.enabled),
    set(v) {
      userBrightness = typeof v === "number" ? Math.max(0.05, Math.min(1, v)) : null;
      native.cacheSet("userBrightness", userBrightness);
      applyBrightness();
      publishPrefsSoon();
    },
  },
  // Residence: the customer's design choices in effect (residence.js), for sys/prefs
  reportPrefs(r) {
    rsPrefs = r && typeof r === "object" ? r : {};
    publishPrefsSoon();
  },
  prefs: {
    get: (k) => native.cacheGet("pref." + k),
    set: (k, v) => native.cacheSet("pref." + k, v),
  },
  // Residence settings: screensaver / clock / night mode for this panel
  localDevice: {
    get: () => (localDev && typeof localDev === "object" ? localDev : {}),
    set(obj) {
      localDev = obj && typeof obj === "object" && Object.keys(obj).length ? obj : null;
      native.cacheSet("pref.device", localDev);
      device = withLocal(deviceRaw);
      applyBrightness();
      publishPrefsSoon();
    },
  },
  soundVolume: () => soundVol(),
  // RTSP camera decoder (Residence Settings > Panel), on apps that have the choice
  camDecoder: {
    get: () => native.rtspDecoderGet(),
    set: (m) => native.rtspDecoder(m),
  },
  chime: () => sound.playOnce("chime", soundVol()),
  panelInfo: () => Object.assign({}, info(), { deviceId: deviceId, broker: settings.brokerUrl || "", connected: !!connected }),
  log,
  // intercom (Elegant dashboard): calls between panels (Device Setup > Dashboard)
  get intercom() {
    if (!ic || !intercomOn()) return null;
    return {
      api: icApi,
      set ui(u) {
        ic.attach(u);
      },
      get ui() {
        return ic.ui;
      },
    };
  },
};

// --- boot logo (index.html): the firework and logo, about 6 s from the start (no skip)
(function bootLogo() {
  const b = document.getElementById("boot");
  if (!b) return;
  let gone = false;
  const end = () => {
    if (gone) return;
    gone = true;
    b.classList.add("out");
    setTimeout(() => b.parentNode && b.parentNode.removeChild(b), 750);
  };
  const t0 = typeof window.__bootAt === "number" ? window.__bootAt : Date.now();
  const ms = typeof window.__bootMs === "number" ? window.__bootMs : 6000;
  // at least 2.5 s from here: the home screen is built and filled behind the logo
  setTimeout(end, Math.max(2500, ms - (Date.now() - t0)));
})();

// --- intercom ------------------------------------------------------------------
let ic = null;
const intercomOn = () => EL_SKINS.indexOf(device.dashboardStyle) >= 0 && !!device.elegant && !device.elegant.intercomOff;
// the call screen always talks to the current engine, even after the panel ID changed
const icApi = {
  panels: () => (ic ? ic.api.panels() : []),
  dial: (...a) => ic && ic.api.dial(...a),
  answer: (...a) => ic && ic.api.answer(...a),
  decline: () => ic && ic.api.decline(),
  hangup: () => ic && ic.api.hangup(),
  mute: (on) => ic && ic.api.mute(on),
};
function intercomFor(id) {
  if (ic && ic.myId === id) return ic;
  // panel ID changed: end any call on the old ID and move the call screen over
  const old = ic;
  if (old && old.busy()) old.api.hangup();
  ic = intercomEngine({
    myId: id,
    send: (topic, obj) => publishRaw(topic, JSON.stringify(obj), false),
    wake: () => {
      wake("intercom");
      activity();
    },
    enabled: intercomOn,
    autoAnswer: () => !!(device.elegant && device.elegant.autoAnswer),
    // an incoming call rings at the sounds volume, silently in Do not disturb
    sound: {
      loop: (n) => (n === "ring" && quietNow() ? { stop() {} } : sound.loop(n, CHIMES.indexOf(n) >= 0 ? soundVol() : 1)),
      playOnce: (n) => sound.playOnce(n, CHIMES.indexOf(n) >= 0 ? soundVol() : 1),
    },
    log,
  });
  ic.myId = id;
  if (old && old.ui) ic.attach(old.ui);
  return ic;
}

// --- rendering ---------------------------------------------------------------

function applyTheme() {
  stage.setAttribute("data-theme", theme());
  stage.style.setProperty("--kit-icon", (device.iconSize || 32) + "px");
  stage.style.setProperty("--kit-label", (device.labelFontSize || 19) + "px");
  stage.style.setProperty("--kit-label-dy", (device.labelOffsetY || 0) + "px");
}

function render() {
  applyTheme();
  views.forEach((v) => v.view.onHide && v.view.onHide());
  while (pagesEl.firstChild) pagesEl.removeChild(pagesEl.firstChild);
  views = [];
  const pages = panels && Array.isArray(panels.pages) ? panels.pages : [];
  // Elegant dashboard (per panel): one keypad-style view with its own Home
  // dock instead of the swipeable Classic pages, which stay untouched.
  if (EL_SKINS.indexOf(device.dashboardStyle) >= 0 && device.elegant) {
    let view;
    try {
      view = buildElegant(device.elegant, ctx, device.dashboardStyle);
    } catch (e) {
      log("elegant dashboard failed", e);
      view = { el: h("div.page", null, h("div.empty-msg", null, "Elegant dashboard failed: " + (e && e.message))), keys: [], update() {} };
    }
    views.push({ page: { id: "elegant", type: "elegant" }, view });
    pagesEl.appendChild(view.el);
    pagesEl.style.width = "480px";
    pageIdx = 0;
    showPage(0, false);
    subscribeAlarmTopics();
    updateWaiting();
    return;
  }
  pages.forEach((page) => {
    let view;
    try {
      view = buildPage(page, ctx);
    } catch (e) {
      log("page " + page.id + " failed", e);
      view = { el: h("div.page", null, h("div.empty-msg", null, "Page failed: " + (e && e.message))), keys: [], update() {} };
    }
    views.push({ page, view });
    pagesEl.appendChild(view.el);
  });
  pagesEl.style.width = Math.max(1, views.length) * 480 + "px";
  if (pageIdx >= views.length) pageIdx = 0;
  showPage(pageIdx, false);
  subscribeAlarmTopics();
  updateWaiting();
}

// While the clock / black screensaver covers the pages, nobody can see them:
// redrawing on every Home Assistant change only keeps the panel busy (a busy
// house sends several a second). Note what changed and redraw once on wake.
const pendingKeys = new Set();
const pagesHidden = () => !awake && saverEl.classList.contains("show");
window.__arHidden = pagesHidden;

function updateKey(key) {
  if (pagesHidden()) {
    pendingKeys.add(key);
    return;
  }
  views.forEach((v) => {
    if (v.view.keys && v.view.keys.indexOf(key) >= 0) v.view.update(key);
  });
}

function flushPending() {
  if (!pendingKeys.size) return;
  const keys = Array.from(pendingKeys);
  pendingKeys.clear();
  views.forEach((v) => {
    if (!v.view.keys) return;
    const mine = keys.filter((k) => v.view.keys.indexOf(k) >= 0);
    if (!mine.length) return;
    try {
      // Elegant redraws its whole page on any change: once is enough.
      // Classic pages update only the tile that changed: give them every key.
      if (v.page.type === "elegant") v.view.update(mine[mine.length - 1]);
      else mine.forEach((k) => v.view.update(k));
    } catch (e) {
      log("update after wake failed", e && e.message);
    }
  });
}

function showPage(idx, animate) {
  if (!views.length) return;
  idx = ((idx % views.length) + views.length) % views.length;
  const prev = views[pageIdx];
  if (prev && prev !== views[idx] && prev.view.onHide) prev.view.onHide();
  pageIdx = idx;
  pagesEl.classList.toggle("no-anim", animate === false);
  const tx = "translateX(" + -idx * 480 + "px)";
  pagesEl.style.transform = tx;
  pagesEl.style.webkitTransform = tx;
  const cur = views[idx];
  if (cur.view.onShow) cur.view.onShow();
  showDots();
}

let dotsTimer = null;
function showDots() {
  while (dotsEl.firstChild) dotsEl.removeChild(dotsEl.firstChild);
  if (views.length < 2) return;
  views.forEach((v, i) => dotsEl.appendChild(h("span" + (i === pageIdx ? ".on" : ""))));
  dotsEl.classList.add("show");
  clearTimeout(dotsTimer);
  dotsTimer = setTimeout(() => dotsEl.classList.remove("show"), 1500);
}

function goPage(spec) {
  if (!views.length) return;
  if (spec.id != null) {
    for (let i = 0; i < views.length; i++) if (views[i].page.id === spec.id) return showPage(i);
  } else if (spec.index != null) {
    showPage(Number(spec.index));
  } else if (spec.delta != null) {
    showPage(pageIdx + Number(spec.delta));
  }
}

function defaultPageIndex() {
  const d = device.defaultPage != null ? device.defaultPage : panels && panels.defaultPage;
  return typeof d === "number" && d >= 0 && d < views.length ? d : 0;
}

swipe(stage, (dir) => {
  if (!awake || settingsEl.classList.contains("show")) return;
  activity();
  showPage(pageIdx + dir);
});

// --- waiting / status --------------------------------------------------------

function updateWaiting() {
  const noPages = !panels || !Array.isArray(panels.pages) || !panels.pages.length;
  waitingEl.classList.toggle("show", noPages);
  if (!noPages) return;
  while (waitingEl.firstChild) waitingEl.removeChild(waitingEl.firstChild);
  waitingEl.appendChild(h("b", null, connected ? "Connected — waiting for a layout" : "Connecting to MQTT…"));
  waitingEl.appendChild(
    h("div", null, "In Home Assistant, add this panel under ", h("b", { style: { display: "inline", fontSize: "17px" } }, "AR NSPanel Pro"), " using the ID ", h("code", null, deviceId || "—"), ", then lay out its pages in the sidebar."),
  );
  waitingEl.appendChild(h("div.muted", null, "Broker " + (settings.brokerUrl || "not set") + " · long-press the top-left corner for setup"));
}

function updateStatus() {
  const off = !connected && Date.now() - disconnectedSince > 6000;
  statusEl.textContent = "Offline";
  statusEl.classList.toggle("show", off && !!panels);
}

// --- activity, screensaver, backlight ------------------------------------------

// The touch that wakes the screen only wakes it: the whole gesture (down, move,
// up and the click after it) is eaten here, before any tile, slider or swipe
// sees it. Same for a touch that lands just after the proximity sensor (or
// anything else) woke the screen.
let swallow = false;
let swallowT = 0;
let swallowUp = false; // the eaten gesture has lifted: the next touch is a new one
let wokeAt = 0;
let wokeBy = "";
window.__arWakeSwallow = () => swallow;
const eatTouch = (e) => {
  if (!swallow) return;
  e.stopImmediatePropagation();
  if (e.cancelable) e.preventDefault();
};
const releaseTouch = () => {
  swallowUp = true;
  clearTimeout(swallowT);
  swallowT = setTimeout(() => (swallow = false), 400); // the click comes after pointerup
};
document.addEventListener(
  "pointerdown",
  (e) => {
    // Like a phone: the touch that wakes the screen only wakes it, but the very
    // next tap works. Its click has been eaten by now (it comes before any new
    // touch), so a new finger down ends the swallowing at once.
    if (awake && swallow && swallowUp) {
      swallow = false;
      clearTimeout(swallowT);
    }
    if (!awake) {
      swallow = true;
      swallowUp = false;
      clearTimeout(swallowT);
      wake("touch");
    } else if (!swallow && wokeBy !== "touch" && Date.now() - wokeAt < 250) {
      swallow = true; // reached for the screen as it lit up
      swallowUp = false;
      clearTimeout(swallowT);
      activity();
    } else if (!swallow) {
      activity();
    }
    eatTouch(e);
  },
  true,
);
["pointermove", "touchstart", "touchmove", "touchend", "mousedown", "mousemove", "mouseup", "click", "contextmenu"].forEach((t) =>
  document.addEventListener(t, eatTouch, { capture: true, passive: false }),
);
document.addEventListener(
  "pointerup",
  (e) => {
    if (!swallow) return;
    eatTouch(e);
    releaseTouch();
  },
  true,
);
document.addEventListener("pointercancel", () => swallow && releaseTouch(), true);

function activity() {
  lastActivity = Date.now();
  returnedHome = false;
}

function isNight() {
  const ab = device.autoBrightness || {};
  if (!ab.enabled || lux == null) return false;
  return lux < (ab.nightThresholdLux != null ? ab.nightThresholdLux : 130);
}

function awakeBrightness() {
  if (manualBrightness != null) return manualBrightness;
  const nt = nightNow();
  let b = 1;
  if (userBrightness != null) b = userBrightness;
  else {
    const ab = device.autoBrightness || {};
    if (ab.enabled && lux != null) b = (isNight() ? ab.nightBrightness || 30 : ab.dayBrightness || 100) / 100;
  }
  return nt ? Math.min(b, typeof nt.level === "number" ? nt.level : 0.3) : b;
}

function sleepBrightness() {
  const nt = nightNow();
  if (nt) return nt.mode === "off" ? 0 : Math.min(baseSleepBrightness(), 0.05);
  return baseSleepBrightness();
}
function baseSleepBrightness() {
  const ss = device.screensaver || {};
  const ab = device.autoBrightness || {};
  if (ss.nightOffAfter && isNight() && sleptAt && Date.now() - sleptAt > ss.nightOffAfter * 1000) return 0;
  if (ab.enabled && lux != null) {
    const drop = ab.screensaverDropPoints != null ? ab.screensaverDropPoints : 10;
    return Math.max(0.01, awakeBrightness() - drop / 100);
  }
  const dim = ss.dimLevel != null ? ss.dimLevel : 0.2;
  return dim;
}

function withLocal(d) {
  const L = localDev;
  if (!d || d.dashboardStyle !== "residence" || !L || typeof L !== "object") return d || {};
  const o = Object.assign({}, d);
  if (typeof L.screensaverAfter === "number") {
    o.screensaver = Object.assign({}, d.screensaver || {});
    if (L.screensaverAfter <= 0) o.screensaver.enabled = false;
    else {
      o.screensaver.after = L.screensaverAfter;
      o.screensaver.enabled = true;
    }
  }
  if (typeof L.clock24 === "boolean") o.clockFormat24h = L.clock24;
  if (typeof L.lang === "string" && L.lang) o.clockLanguage = L.lang;
  return o;
}
// night schedule from the Residence settings: {on, from: "22:00", to: "06:00", mode: "dim"|"off", level}
function nightNow() {
  const n = device.dashboardStyle === "residence" && localDev && localDev.night;
  if (!n || !n.on) return null;
  const hm = (s, dflt) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ""));
    return m ? Number(m[1]) * 60 + Number(m[2]) : dflt;
  };
  const t = new Date();
  const now = t.getHours() * 60 + t.getMinutes();
  const f = hm(n.from, 22 * 60);
  const to = hm(n.to, 6 * 60);
  const inside = f <= to ? now >= f && now < to : now >= f || now < to;
  return inside ? n : null;
}

// Do not disturb (Residence settings > Clock & room): {on, from, to}. Chimes
// (notification sounds, intercom ringing, doorbell dings) stay silent; the
// message / call still shows. Alarm clock, sirens and security never go quiet.
function quietNow() {
  const q = device.dashboardStyle === "residence" && localDev && localDev.dnd;
  if (!q || !q.on) return false;
  const hm = (s, dflt) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ""));
    return m ? Number(m[1]) * 60 + Number(m[2]) : dflt;
  };
  const t = new Date();
  const now = t.getHours() * 60 + t.getMinutes();
  const f = hm(q.from, 22 * 60);
  const to = hm(q.to, 7 * 60);
  return f <= to ? now >= f && now < to : now >= f || now < to;
}
// Sounds volume (Residence settings): 0.25 … 1 for chimes, rings and tap sounds
function soundVol() {
  const v = device.dashboardStyle === "residence" && localDev && localDev.vol;
  return typeof v === "number" && v > 0 && v <= 1 ? v : 1;
}
const CHIMES = ["chime", "ding", "ring", "ringback"];

let lastBrightness = -1;
function applyBrightness() {
  let b = screenOff ? 0 : awake ? awakeBrightness() : sleepBrightness();
  b = Math.round(b * 100) / 100;
  if (b !== lastBrightness) {
    lastBrightness = b;
    native.setBrightness(b);
  }
}

function publishAwake(cause) {
  publish("sys/awake", { awake, cause: cause || null, ts: Date.now() }, true);
}

function screensaverAlarmPage() {
  for (let i = 0; i < views.length; i++) {
    const p = views[i].page;
    if (p.type !== "alarm") continue;
    if ((p.alarm || {}).screensaverWhenArmed === false) continue;
    const st = alarmStates[alarmTopics(p).state];
    if (st && st !== "disarmed" && st !== "unavailable") return i;
  }
  return -1;
}

function sleep(cause) {
  if (window.__arCover) window.__arCover(true); // RTSP video sits above the page
  if (!awake) return;
  awake = false;
  sleptAt = Date.now();
  const ss = device.screensaver || {};
  const armedIdx = screensaverAlarmPage();
  while (saverEl.firstChild) saverEl.removeChild(saverEl.firstChild);
  saverEl.className = "";
  if (armedIdx >= 0) {
    showPage(armedIdx, false); // armed: the keypad IS the screensaver
  } else if (ss.type === "dim") {
    /* just dim the current page */
  } else if (ss.type === "black" || ss.type === "off") {
    saverEl.className = "show black";
  } else {
    // Residence: its own clock screens (Settings > Look > Designs), else the plain clock
    const rsk = device.dashboardStyle === "residence" && ctx.rsClock ? ctx.rsClock.design() : "classic";
    const v =
      rsk !== "classic"
        ? rsClockView(device, rsk, ctx.rsClock.info, { alarm: () => alarmClock, lite: S57 || document.documentElement.classList.contains("lite") })
        : clockView(device, {
            themeKey: "clockScreensaverTheme",
            panelTheme: theme(),
            alarm: () => alarmClock,
            temp: () => (device.clockTemperature ? mirror.clocktemp : null),
          });
    saverEl.appendChild(v.el);
    saverEl.__clock = v;
    saverEl.className = "show";
  }
  const cur = views[pageIdx];
  if (cur && cur.page.type === "camera" && cur.view.onHide) cur.view.onHide(); // stop the stream
  if (saverEl.classList.contains("show")) asleepClass(true); // S57: pages underneath stop animating
  applyBrightness();
  publishAwake(cause || "timeout");
}

function wake(cause) {
  if (window.__arCover && !settingsEl.classList.contains("show")) setTimeout(() => window.__arCover && window.__arCover(false), 0);
  lastActivity = Date.now();
  screenOff = false;
  if (awake) {
    applyBrightness();
    return;
  }
  awake = true;
  wokeAt = Date.now();
  wokeBy = cause || "";
  manualBrightness = null;
  saverEl.__clock = null;
  // Build the page while the screensaver still covers it, so what lights up is
  // the finished page, not one being drawn. The screensaver goes a frame later.
  flushPending();
  const armedIdx = screensaverAlarmPage();
  if (armedIdx >= 0) showPage(armedIdx, false);
  else if (cause !== "notification") showPage(defaultPageIndex(), false);
  revealPages();
  applyBrightness();
  publishAwake(cause);
}

let revealT = null;
function revealPages() {
  if (!saverEl.classList.contains("show")) return;
  const raf = window.requestAnimationFrame || ((f) => setTimeout(f, 16));
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    clearTimeout(revealT);
    if (!awake) return; // went back to sleep meanwhile
    asleepClass(false);
    saverEl.className = "";
    while (saverEl.firstChild) saverEl.removeChild(saverEl.firstChild);
  };
  raf(() => raf(go)); // after the page has been laid out and painted once
  clearTimeout(revealT);
  revealT = setTimeout(go, 250); // never keep the screensaver up longer than this
}

function tick() {
  const now = Date.now();
  const cur = views[pageIdx];
  const blockSleep =
    (cur && cur.view.keepAwake && cur.page.type === "camera") ||
    (ic && ic.busy()) ||
    ringEl.classList.contains("show") ||
    settingsEl.classList.contains("show") ||
    (notification && notification.full);
  if (awake) {
    const inact = (device.inactivityTimeout != null ? device.inactivityTimeout : 60) * 1000;
    if (!returnedHome && now - lastActivity > inact && views.length && pageIdx !== defaultPageIndex() && !(cur && cur.view.keepOnPage)) {
      returnedHome = true;
      if (!settingsEl.classList.contains("show")) showPage(defaultPageIndex());
    }
    const ss = device.screensaver || {};
    const after = (ss.after != null ? ss.after : 120) * 1000;
    if (!blockSleep && ss.enabled !== false && now - lastActivity > after && panels) sleep("timeout");
  } else if (saverEl.__clock) {
    saverEl.__clock.update();
  }
  applyBrightness();
  updateStatus();
  checkAlarmClock();
}
setInterval(tick, 1000);

// --- sensors -----------------------------------------------------------------

// Hardware knob (HDL Source 10 etc.): every turn / push wakes the screen. It
// drives the page's selected tile (a dimmer, light, speaker …); with nothing
// selected it goes to Home Assistant as an event on the "knob" button.
initKnob((action, extra) => {
  wake("knob");
  // the knob counts as use (Residence: settings / pages close after 20 s idle)
  try {
    window.dispatchEvent(new Event("ar-activity"));
  } catch (e) {
    /* old WebView: fine */
  }
  const v = views[pageIdx] && views[pageIdx].view;
  if (v) {
    if ((action === "rotate_cw" || action === "rotate_ccw") && v.knob && v.knob(action === "rotate_cw" ? 1 : -1)) return activity();
    if (action === "press" && v.knobPress && v.knobPress()) return activity();
  }
  ctx.event("knob", action, extra);
});

let lastLuxSent = null;
let lastLuxAt = 0;
native.on("light", (d) => {
  lux = typeof d === "object" ? d.lux : Number(d);
  const now = Date.now();
  const changed = lastLuxSent == null || Math.abs(lux - lastLuxSent) > Math.max(3, lastLuxSent * 0.15);
  if (changed || now - lastLuxAt > 60000) {
    lastLuxSent = lux;
    lastLuxAt = now;
    publish("sys/light", { raw: Math.round(lux) }, true);
  }
});

// Shelly Wall Display: the built-in relay. The app does the switching
// (ShellyRelay.kt); this only carries it to and from Home Assistant.
let relayWasOn = false;
function relayConfig() {
  const st = native.shellyRelayConfig(device.shellyRelay || null);
  if (st && (st.enabled || relayWasOn)) publish("sys/relay", st, true);
  relayWasOn = !!(st && st.enabled);
}
native.on("relay", (d) => publish("sys/relay", d, true));
// the wall switch on the SW terminal: HA's "Wall switch" event entity
native.on("wallswitch", (d) => publish("event", { button: "wallswitch", action: (d && d.action) || "press", value: d && d.value, page: null }, false));

native.on("proximity", (d) => {
  const value = Number(d.value);
  const max = Number(d.max) || 0;
  const ss = device.screensaver || {};
  const prox = ss.proximity || {};
  let near;
  if (max > 0 && max <= 10) {
    near = value < max; // standard distance sensor: "near" below max range
  } else {
    // NSPanel raw counts: hysteresis between on/off thresholds
    const on = prox.on != null ? prox.on : 40;
    const off = prox.off != null ? prox.off : 10;
    near = proxNear ? value > off : value >= on;
  }
  if (near !== proxNear) {
    proxNear = near;
    if (near && !awake && ss.wakeOnProximity !== false) wake("proximity");
  }
  // motion (presence) — separate threshold + clear delay
  const m = device.motion || {};
  if (m.enabled === false) return;
  const mOn = m.on != null ? m.on : 40;
  const hit = max > 0 && max <= 10 ? value < max : value >= mOn;
  if (hit) {
    clearTimeout(motionClearTimer);
    motionClearTimer = null;
    if (!motion) {
      motion = true;
      publish("sys/motion", { motion: true }, true);
    }
  } else if (motion && !motionClearTimer) {
    motionClearTimer = setTimeout(() => {
      motionClearTimer = null;
      motion = false;
      publish("sys/motion", { motion: false }, true);
    }, (m.clearS != null ? m.clearS : 15) * 1000);
  }
});

// --- info / discovery ----------------------------------------------------------

function info() {
  const i = native.deviceInfo();
  return {
    deviceId,
    model: i.model,
    version: i.version && i.version !== "web" ? i.version : VERSION,
    uiVersion: VERSION,
    fwVersion: i.fwVersion,
    serial: i.serial,
    hardware: i.hardware || null, // e.g. "shelly_wall_display": Setup shows that panel's own options
    serverId: i.serverId,
    ip: i.ip,
    net: i.net,
    rssi: i.rssi,
    uptimeS: i.uptimeS,
    freeMemMB: i.freeMemMB,
    webview: i.webview,
    versionCode: i.versionCode,
    build: i.build || null, // "standard" | "legacy" APK: HA updates the panel with the same kind
    engine: i.engine || null,
    updater: i.updater || null, // silent | prompt | none; null = app too old to update itself
    screen: fitInfo().w + "x" + fitInfo().h,
    uiSize: "480x" + fitInfo().stageH,
    scale: fitInfo().scale,
    dpr: fitInfo().dpr,
  };
}

function fitInfo() {
  return window.__arFit || { w: 0, h: 0, stageH: 0, scale: 1, dpr: 1 };
}

// What the customer changed on this panel (Residence settings), retained on
// sys/prefs: Device Setup > Residence look > Read from panel shows it, so the
// installer can copy it into the setup before pushing. Nothing here is secret.
let rsPrefs = null;
let prefsT = null;
function publishPrefs() {
  if (!connected) return;
  // raw: exactly what is kept on this panel, so Home Assistant can back it up
  // (Customer settings > Save backup) and send it back later (restore_prefs)
  const raw = { residence: native.cacheGet("pref.residence") || null, device: localDev || null, brightness: userBrightness };
  publish("sys/prefs", { v: 2, at: Date.now(), style: device.dashboardStyle || "", residence: rsPrefs || {}, device: localDev || {}, brightness: userBrightness, raw: raw }, true);
}
// Home Assistant > Customer settings > Restore to panel: put a backup back and redraw.
// The customer's design picks win over the setup pushed since the backup (_rebase).
function restorePrefs(p) {
  if (!p || typeof p !== "object") return;
  const rs = p.residence && typeof p.residence === "object" ? Object.assign({}, p.residence, { _rebase: true }) : null;
  native.cacheSet("pref.residence", rs);
  localDev = p.device && typeof p.device === "object" && Object.keys(p.device).length ? p.device : null;
  native.cacheSet("pref.device", localDev);
  userBrightness = typeof p.brightness === "number" ? Math.max(0.05, Math.min(1, p.brightness)) : null;
  native.cacheSet("userBrightness", userBrightness);
  log("customer settings restored from Home Assistant");
  device = withLocal(deviceRaw);
  applyBrightness();
  render();
  publishPrefsSoon();
}
function publishPrefsSoon() {
  clearTimeout(prefsT);
  prefsT = setTimeout(publishPrefs, 800);
}

function publishInfo() {
  publish("sys/info", info(), true);
  // Belt and braces for the stale-will case: re-assert online every info tick.
  if (connected) publish("avail", "online", true);
}

let infoTimer = null;
function scheduleInfo() {
  clearInterval(infoTimer);
  const s = Math.max(15, device.sysInfoIntervalS || 60);
  infoTimer = setInterval(publishInfo, s * 1000);
}

// --- licence -------------------------------------------------------------------

function applyLicence(token) {
  licenceToken = token;
  const r = native.verifyLicense(token || "");
  licence = r || { valid: false, reason: "unavailable" };
  watermarkEl.classList.toggle("show", !licence.valid);
  publish("sys/license", licence, true);
  native.cacheSet("license", token || null);
}

// --- notifications -------------------------------------------------------------

let notification = null; // {id, full, timer}
let notifyAudio = null;

function notifyState(p) {
  publish("sys/notification", p, true);
}

function closeNotification(status, actionId) {
  if (!notification) return;
  const n = notification;
  notification = null;
  clearTimeout(n.timer);
  while (notifyEl.firstChild) notifyEl.removeChild(notifyEl.firstChild);
  const out = { id: n.id, status, ts: Date.now() };
  if (actionId) out.actionId = actionId;
  publish("sys/notification", out, false); // the outcome (news)…
  notifyState({}); // …then the retained state goes back to "nothing shown"
}

function playSound(ref) {
  if (!ref || quietNow()) return;
  if (/^(https?:|data:|\/)/.test(ref)) {
    try {
      if (notifyAudio) notifyAudio.pause();
      notifyAudio = new Audio(ref);
      notifyAudio.volume = soundVol();
      notifyAudio.play().catch((e) => log("sound", e && e.message));
    } catch (e) {
      log("sound failed", e);
    }
  } else {
    sound.playOnce(ref, soundVol());
  }
}

function showNotification(p) {
  if (notification) {
    clearTimeout(notification.timer);
    while (notifyEl.firstChild) notifyEl.removeChild(notifyEl.firstChild);
  }
  const id = p.id || "n-" + uid();
  const level = LEVEL_COLOR[p.level] ? p.level : "info";
  const color = LEVEL_COLOR[level];
  const actions = Array.isArray(p.actions) ? p.actions.slice(0, 3) : [];
  const full = p.priority === "high" || actions.length > 0;
  const badge = (cls) => h(cls, { style: { background: color } }, glyph(p.icon || LEVEL_ICON[level]));
  let el;
  if (full) {
    const close = h("div.nf-close", null, glyph("close"));
    press(close, { onTap: () => closeNotification("dismissed") });
    const acts = actions.length
      ? h(
          "div.nf-acts",
          null,
          actions.map((a) => {
            const b = h("div.nf-act", null, a.icon ? glyph(a.icon) : null, h("span", null, a.label || a.id));
            press(b, { onTap: () => closeNotification("action", a.id) });
            return b;
          }),
        )
      : null;
    el = h(
      "div.nf",
      { style: { borderColor: color } },
      close,
      p.image ? h("img.nf-img", { src: p.image }) : badge("div.nf-badge"),
      p.title ? h("div.nf-title", null, p.title) : null,
      p.message ? h("div.nf-msg", null, p.message) : null,
      acts,
    );
  } else {
    el = h(
      "div.nb",
      null,
      h("div.nb-bar", { style: { background: color } }),
      p.image ? h("img.nb-img", { src: p.image }) : badge("div.nb-badge"),
      h("div.nb-text", null, h("b", null, p.title || p.message || ""), p.title && p.message ? h("span", null, p.message) : null),
    );
    press(el, { onTap: () => closeNotification("dismissed") });
  }
  notifyEl.appendChild(el);
  const timeout = p.timeoutS != null ? Number(p.timeoutS) : 60;
  notification = { id, full };
  if (timeout > 0) notification.timer = setTimeout(() => closeNotification("expired"), timeout * 1000);
  wake("notification");
  activity();
  playSound(p.sound);
  notifyState({ id, status: "shown", title: p.title || null, message: p.message || null, level, priority: p.priority || "normal", ts: Date.now() });
}

// --- media player (the HA media_player entity) -----------------------------------

const player = new Audio();
player.preload = "auto";
let media = { state: "idle", volume: native.getVolume() != null ? native.getVolume() : 1, muted: false };

function publishMedia() {
  const d = player.duration;
  media.durationS = isFinite(d) ? Math.round(d) : null;
  media.positionS = isFinite(player.currentTime) ? Math.round(player.currentTime) : null;
  media.positionTs = Date.now();
  publish("sys/media", media, true);
}
["playing", "pause", "ended", "error", "loadedmetadata", "seeked"].forEach((evt) =>
  player.addEventListener(evt, () => {
    if (evt === "playing") media.state = "playing";
    else if (evt === "pause" && media.state === "playing") media.state = player.ended ? "idle" : "paused";
    else if (evt === "ended" || evt === "error") media.state = "idle";
    publishMedia();
  }),
);

function setVolume(v) {
  media.volume = Math.max(0, Math.min(1, v));
  if (!native.setVolume(media.volume)) player.volume = media.volume;
  publishMedia();
}

function mediaCmd(p) {
  const a = p.action;
  if (a === "play" && p.url) {
    media.url = p.url;
    media.title = p.title || null;
    media.asset = null;
    player.src = p.url;
    player.play().catch((e) => {
      log("play failed", e && e.message);
      media.state = "idle";
      publishMedia();
    });
    wake("media");
  } else if (a === "resume") {
    player.play().catch(() => {});
  } else if (a === "pause") {
    player.pause();
    media.state = "paused";
    publishMedia();
  } else if (a === "stop") {
    player.pause();
    player.removeAttribute("src");
    media.state = "idle";
    media.url = null;
    publishMedia();
  } else if (a === "volume" && typeof p.volume === "number") {
    setVolume(p.volume);
  } else if (a === "mute") {
    media.muted = !!p.muted;
    player.muted = media.muted;
    publishMedia();
  }
}

// --- siren (HA siren entity + Alarmo "triggered") --------------------------------

const sirenSources = {};
let sirenLoop = null;
let sirenTone = null;
function setSiren(source, on, tone) {
  if (on) sirenSources[source] = tone || "siren";
  else delete sirenSources[source];
  const want = sirenSources.ha || sirenSources.alarmo || null;
  if (want && (!sirenLoop || sirenTone !== want)) {
    if (sirenLoop) sirenLoop.stop();
    sirenTone = want;
    sirenLoop = sound.loop(want);
    wake("siren");
  } else if (!want && sirenLoop) {
    sirenLoop.stop();
    sirenLoop = null;
    sirenTone = null;
  }
}

// --- alarm clock -----------------------------------------------------------------

let ringLoop = null;
let lastRingKey = "";
let snoozeUntil = 0;
function publishAlarmClock() {
  publish("sys/alarm", alarmClock, true);
}
function checkAlarmClock() {
  const d = new Date();
  const key = d.getFullYear() + "-" + d.getMonth() + "-" + d.getDate() + " " + d.getHours() + ":" + d.getMinutes();
  const due = alarmClock.enabled && d.getHours() === alarmClock.hour && d.getMinutes() === alarmClock.minute;
  const snoozeDue = snoozeUntil && Date.now() >= snoozeUntil;
  if ((due && key !== lastRingKey) || snoozeDue) {
    lastRingKey = key;
    snoozeUntil = 0;
    ring();
  }
}
function ring() {
  if (ringLoop) return;
  wake("alarm");
  ringLoop = sound.loop("alarm");
  while (ringEl.firstChild) ringEl.removeChild(ringEl.firstChild);
  const now = new Date();
  const stop = h("div.r-btn.primary", null, "Stop");
  const snooze = h("div.r-btn", null, "Snooze");
  press(stop, { onTap: () => stopRing() });
  press(snooze, {
    onTap() {
      stopRing();
      snoozeUntil = Date.now() + 9 * 60000;
    },
  });
  ringEl.appendChild(h("div.r-time", null, pad2(now.getHours()) + ":" + pad2(now.getMinutes())));
  ringEl.appendChild(h("div.r-sub", null, "Alarm"));
  ringEl.appendChild(h("div.r-btns", null, snooze, stop));
  ringEl.classList.add("show");
  publish("event", { button: "alarm", action: "alarm_fired", page: currentPage() ? currentPage().id : null }, false);
  setTimeout(stopRing, 5 * 60000);
}
function stopRing() {
  if (ringLoop) ringLoop.stop();
  ringLoop = null;
  ringEl.classList.remove("show");
  activity();
}

// --- screenshot / remote touch -----------------------------------------------------

native.on("screenshot", (d) => {
  if (d && d.data) publish("sys/screenshot", { id: d.id, data: d.data, ts: Date.now() }, false);
});

function remoteTouch(p) {
  const s = window.__arScale || 1;
  const r = stage.getBoundingClientRect();
  const x = r.left + Number(p.x) * s;
  const y = r.top + Number(p.y) * s;
  const target = document.elementFromPoint(x, y);
  if (!target) return;
  const init = { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 77, pointerType: "touch", isPrimary: true, button: 0 };
  const P = window.PointerEvent;
  if (!P) return;
  target.dispatchEvent(new P("pointerdown", init));
  setTimeout(() => {
    target.dispatchEvent(new P("pointerup", init));
  }, Math.max(20, Math.min(2000, p.ms || 80)));
}

// --- over-the-air app update: progress to Home Assistant ----------------------------

native.on("update", (d) => {
  if (d && typeof d === "object") publish("sys/update", d, true);
});
function publishUpdateState() {
  const st = native.updateState();
  if (st && st.last) publish("sys/update", st.last, true);
}

// --- commands ------------------------------------------------------------------------

function handleCmd(name, p) {
  switch (name) {
    case "wake":
      wake("command");
      break;
    case "screen":
      if (p.action === "off") {
        screenOff = true;
        if (awake) sleep("command");
        applyBrightness();
      } else if (p.action === "dim") {
        manualBrightness = typeof p.brightness === "number" ? p.brightness : 0.2;
        screenOff = false;
        applyBrightness();
      } else {
        manualBrightness = typeof p.brightness === "number" ? p.brightness : null;
        wake("command");
        applyBrightness();
      }
      break;
    case "page":
      wake("command");
      activity();
      goPage(p);
      break;
    case "ping":
      publish("sys/pong", { id: p.id, ts: Date.now() }, false);
      break;
    case "info":
      publishInfo();
      break;
    case "screenshot":
      if (!native.requestScreenshot(p.id || uid())) log("screenshot: needs the Android app");
      break;
    case "set_alarm":
      alarmClock = { enabled: !!p.enabled, hour: Number(p.hour) || 0, minute: Number(p.minute) || 0 };
      native.cacheSet("alarmClock", alarmClock);
      publishAlarmClock();
      break;
    case "play_media":
      if (typeof p.volume === "number") setVolume(p.volume);
      if (p.url) mediaCmd({ action: "play", url: p.url });
      else if (p.asset) {
        media.asset = p.asset;
        // a doorbell / chime from HA: silent in Do not disturb, at the panel's sounds volume
        if (!(CHIMES.indexOf(p.asset) >= 0 && quietNow())) sound.playOnce(p.asset, CHIMES.indexOf(p.asset) >= 0 ? soundVol() : 1);
      }
      break;
    case "stop_media":
      mediaCmd({ action: "stop" });
      break;
    case "media":
      mediaCmd(p);
      break;
    case "siren":
      setSiren("ha", !!p.on, p.tone);
      break;
    case "relay":
      // Shelly Wall Display: the built-in relay (the app answers on sys/relay)
      native.shellyRelay(p);
      break;
    case "notify":
      showNotification(p);
      break;
    case "notify_clear":
      if (notification && (!p.id || p.id === notification.id)) closeNotification("dismissed");
      break;
    case "touch":
      remoteTouch(p);
      break;
    case "license_status":
      licenceStatus = { status: p.status || "", message: p.message || "", ts: Date.now() };
      if (licEl.classList.contains("show")) openLicence();
      break;
    case "sp_token":
      spotify.setToken(p);
      break;
    case "update":
      // Home Assistant asks the app to update itself (USB-only panels: no ADB needed)
      if (!native.updateApp(p.url, p.sha256, p.force)) {
        publish("sys/update", { state: "error", mode: "none", message: "This app build can't update itself: install the new version once over USB", ts: Date.now() }, true);
      }
      break;
    case "restore_prefs":
      restorePrefs(p);
      break;
    case "ma_auth":
      ma.configure({ url: p.url || (device.musicAssistant || {}).url, username: p.username, password: p.password });
      break;
    default:
      log("unknown cmd", name);
  }
}

// --- MQTT ----------------------------------------------------------------------------

const alarmSubs = {};
function subscribeAlarmTopics() {
  if (!mqtt) return;
  views.forEach((v) => {
    if (v.page.type !== "alarm") return;
    const t = alarmTopics(v.page);
    if (!alarmSubs[t.state]) {
      alarmSubs[t.state] = "state";
      mqtt.subscribe(t.state);
    }
    if (!alarmSubs[t.event]) {
      alarmSubs[t.event] = "event";
      mqtt.subscribe(t.event);
    }
  });
}

function onAlarmState(topic, payload) {
  const st = String(payload || "").trim();
  const prev = alarmStates[topic];
  alarmStates[topic] = st;
  views.forEach((v) => {
    if (v.page.type === "alarm" && alarmTopics(v.page).state === topic) v.view.update();
  });
  const triggered = Object.keys(alarmStates).some((k) => alarmStates[k] === "triggered");
  if (triggered !== !!sirenSources.alarmo) setSiren("alarmo", triggered, "siren");
  if (st === "triggered" && prev !== "triggered") {
    for (let i = 0; i < views.length; i++) {
      if (views[i].page.type === "alarm" && alarmTopics(views[i].page).state === topic) {
        wake("alarm");
        showPage(i);
        break;
      }
    }
  }
}

function onMessage(topic, payload) {
  // A previous connection that died without a goodbye (panel rebooted, Wi-Fi
  // dropped) has its "offline" last will published by the broker when it
  // finally times out — possibly AFTER this connection said "online". We're
  // clearly online, so say so again.
  if (topic === base + "/avail") {
    if (connected && String(payload) !== "online") {
      log("mqtt: stale offline on avail — re-announcing online");
      publish("avail", "online", true);
    }
    return;
  }
  if (ic && topic.indexOf(IC_TOPIC + "/") === 0) {
    if (topic === IC_TOPIC + "/to/" + deviceId) ic.onSignal(payload);
    else if (topic.indexOf(IC_TOPIC + "/peer/") === 0) ic.onPeer(topic.slice(IC_TOPIC.length + 6), payload);
    return;
  }
  if (ic && topic.indexOf(PREFIX + "/") === 0 && /\/avail$/.test(topic)) {
    ic.onAvail(topic.slice(PREFIX.length + 1, -6), payload);
    return;
  }
  if (alarmSubs[topic] === "state") return onAlarmState(topic, payload);
  if (alarmSubs[topic] === "event") {
    const ev = parseJson(payload);
    views.forEach((v) => {
      if (v.page.type === "alarm" && alarmTopics(v.page).event === topic && v.view.onAlarmEvent) v.view.onAlarmEvent(ev);
    });
    return;
  }
  if (topic === PREFIX + "/discover") {
    const i = info();
    publish("sys/discovery", { deviceId, model: i.model, ip: i.ip, version: i.version }, false);
    return;
  }
  if (topic.indexOf(base + "/") !== 0) return;
  const sub = topic.slice(base.length + 1);
  if (sub === "config/panels") {
    const doc = parseJson(payload);
    if (!Array.isArray(doc.pages)) {
      if (!payload) {
        panels = null;
        native.cacheSet("panels", null);
        render();
      }
      return;
    }
    panels = doc;
    native.cacheSet("panels", panels);
    render();
  } else if (sub === "config/device") {
    deviceRaw = parseJson(payload);
    native.cacheSet("device", deviceRaw);
    device = withLocal(deviceRaw);
    relayConfig();
    const maCfg = device.musicAssistant || {};
    if (maCfg.enabled === false) ma.configure(null);
    else if (maCfg.url && (!ma.cfg || ma.cfg.url !== maCfg.url)) ma.configure({ url: maCfg.url, username: ma.cfg && ma.cfg.username, password: ma.cfg && ma.cfg.password });
    scheduleInfo();
    render();
  } else if (sub === "config/license") {
    applyLicence(payload);
  } else if (sub.indexOf("state/") === 0) {
    const key = sub.slice(6);
    if (!payload) delete mirror[key];
    else mirror[key] = parseJson(payload);
    delete overlays[key];
    updateKey(key);
    saveMirrorSoon();
  } else if (sub.indexOf("cmd/") === 0) {
    handleCmd(sub.slice(4), parseJson(payload));
  }
}

function connect() {
  if (mqtt) mqtt.stop();
  mqtt = null;
  connected = false;
  if (!settings.brokerUrl || !deviceId) {
    openSettings();
    return;
  }
  base = PREFIX + "/" + deviceId;
  intercomFor(deviceId);
  mqtt = new MqttClient({
    url: settings.brokerUrl,
    // one fixed name per panel: when it reconnects, the broker drops the old
    // (dead) session at once instead of announcing it "offline" 45 s later
    clientId: "ar-nspanel-" + deviceId,
    username: settings.username || "",
    password: settings.password || "",
    keepalive: 30,
    will: { topic: base + "/avail", payload: "offline", retain: true },
    log,
    onConnect() {
      connected = true;
      connectError = null;
      log("mqtt: connected to " + settings.brokerUrl + " as panel " + deviceId);
      publish("avail", "online", true);
      publishInfo();
      publishAwake("connect");
      publishAlarmClock();
      publishMedia();
      publishUpdateState();
      publishPrefsSoon();
      if (licence && licence.reason) publish("sys/license", licence, true);
      notifyState({});
      updateWaiting();
      scheduleInfo();
    },
    onClose() {
      connected = false;
      disconnectedSince = Date.now();
      updateWaiting();
    },
    onRefused(rc) {
      connectError = rc === 4 || rc === 5 ? "Broker refused the username/password" : "Broker refused the connection (code " + rc + ")";
    },
    onMessage,
  });
  [
    base + "/config/panels",
    base + "/config/device",
    base + "/config/license",
    base + "/state/#",
    base + "/cmd/#",
    base + "/avail",
    PREFIX + "/discover",
    // intercom: who the other panels are, whether they're online, and my inbox
    IC_TOPIC + "/peer/+",
    PREFIX + "/+/avail",
    IC_TOPIC + "/to/" + deviceId,
  ].forEach((t) => mqtt.subscribe(t));
  Object.keys(alarmSubs).forEach((t) => mqtt.subscribe(t));
  mqtt.start();
  subscribeAlarmTopics();
}
// Wi-Fi back: reconnect now instead of waiting out the backoff
window.addEventListener("online", () => {
  if (mqtt) mqtt.kick();
});
// LAN cable plugged in or pulled out: the app now talks over the other network
native.on("network", (d) => {
  log("network: now using " + (d && d.via === "lan" ? "the LAN cable" : "Wi-Fi"));
  if (mqtt) mqtt.reconnectNow();
});

// --- settings / setup screen ------------------------------------------------------

let connectError = null;
let adbScanTarget = null;
native.on("adb", (d) => {
  if (!adbScanTarget || !d || typeof d !== "object") return;
  if (!d.ip) {
    while (adbScanTarget.firstChild) adbScanTarget.removeChild(adbScanTarget.firstChild);
    adbScanTarget.appendChild(
      document.createTextNode(
        "No network: this panel has no IP address, so neither ADB nor MQTT can reach it. On an HDL Source 10 this happens when HDL is switched off — re-enable it in Android Settings → Apps.",
      ),
    );
    return;
  }
  const ip = d.ip;
  const ports = Array.isArray(d.ports) ? d.ports : [];
  const plain = ports.filter((p) => p.kind === "adb").map((p) => ip + ":" + p.port);
  const tls = ports.filter((p) => p.kind === "tls").map((p) => ip + ":" + p.port);
  const lines = [];
  if (plain.length) lines.push("ADB: " + plain.join(", ") + " — use this in Device Setup");
  if (tls.length) lines.push("Wireless debugging: " + tls.join(", ") + " (pair first, or run adb tcpip 8555 through it)");
  if (!lines.length) lines.push("ADB: no open port. " + (d.usbDebugging ? "Debugging is on but not on the network — tap Open Wireless debugging." : "Debugging is off — tap Turn debugging on."));
  while (adbScanTarget.firstChild) adbScanTarget.removeChild(adbScanTarget.firstChild);
  lines.forEach((t, n) => {
    if (n) adbScanTarget.appendChild(h("br"));
    adbScanTarget.appendChild(document.createTextNode(t));
  });
});

function openSettings() {
  while (settingsEl.firstChild) settingsEl.removeChild(settingsEl.firstChild);
  const i = info();
  const field = (label, key, type, placeholder) => {
    const input = h("input", { type: type || "text", value: settings[key] || "", placeholder: placeholder || "", autocapitalize: "off", autocorrect: "off", spellcheck: "false" });
    input.addEventListener("pointerdown", (e) => e.stopPropagation());
    return { label: h("label", null, label), input, key };
  };
  const fields = [
    field("MQTT broker (WebSocket URL)", "brokerUrl", "text", "ws://192.168.1.10:1884"),
    field("Username", "username"),
    field("Password", "password", "password"),
    field("Panel ID (the id you add in Home Assistant)", "deviceId", "text", "panel-kitchen"),
  ];
  if (native.isNative) fields.push(field("Load UI from (optional URL, blank = built-in)", "uiUrl", "text", "http://homeassistant.local:8123/ar_nspanel_pro_static/app/index.html"));
  if (!settings.deviceId) fields[3].input.value = deviceId || "panel-" + uid().slice(0, 6);
  const err = h("div.err", null, connectError || "");
  const save = h("button.primary", null, "Save & connect");
  const cancel = h("button", null, "Close");
  save.addEventListener("click", () => {
    const next = Object.assign({}, settings);
    fields.forEach((f) => (next[f.key] = f.input.value.trim()));
    if (!/^wss?:\/\//i.test(next.brokerUrl)) {
      err.textContent = "The broker URL must start with ws:// or wss:// (e.g. ws://192.168.1.10:1884 for the Mosquitto add-on).";
      return;
    }
    if (!next.deviceId || next.deviceId.toLowerCase() === "discover" || /[\s/#+]/.test(next.deviceId)) {
      err.textContent = "Pick a panel ID without spaces, / # or +.";
      return;
    }
    const uiChanged = (next.uiUrl || "") !== (settings.uiUrl || "");
    settings = next;
    native.saveSettings(settings);
    deviceId = settings.deviceId;
    settingsEl.classList.remove("show");
    if (window.__arCover) window.__arCover(false);
    if (uiChanged && native.isNative) {
      native.setUiUrl(settings.uiUrl || "");
      return;
    }
    connect();
    updateWaiting();
  });
  cancel.addEventListener("click", () => {
    settingsEl.classList.remove("show");
    if (window.__arCover) window.__arCover(false);
    activity();
  });
  settingsEl.appendChild(h("h2", null, "Panel setup"));
  settingsEl.appendChild(h("div.sub", null, "AR NSPanel Pro " + VERSION + (connected ? " · connected" : " · not connected")));
  fields.forEach((f) => {
    settingsEl.appendChild(f.label);
    settingsEl.appendChild(f.input);
  });
  settingsEl.appendChild(err);
  settingsEl.appendChild(h("div.row", null, cancel, save));

  // Moving the panel to another site / Home Assistant: forget this one.
  // Tap twice to confirm. The licence stays (it belongs to the panel).
  const reset = h("button.danger", null, "Reset for a new site");
  let armed = null;
  reset.addEventListener("click", () => {
    if (!armed) {
      reset.textContent = "Tap again to erase this site's setup";
      reset.classList.add("armed");
      armed = setTimeout(() => {
        armed = null;
        reset.textContent = "Reset for a new site";
        reset.classList.remove("armed");
      }, 4000);
      return;
    }
    clearTimeout(armed);
    ["panels", "device", "mirror", "alarmClock"].forEach((k) => native.cacheSet(k, null));
    native.saveSettings({});
    if (native.isNative && settings.uiUrl) native.setUiUrl("");
    else native.reloadApp();
  });
  settingsEl.appendChild(h("div.row", null, reset));
  settingsEl.appendChild(
    h("div.hint", null, "Clears the broker, login, panel ID, UI address and the saved pages, then restarts at this setup screen. The licence is kept."),
  );
  // ADB: where the panel can be reached right now (it can move — the HDL
  // Source 10 switches network ADB off when another app takes over).
  if (native.isNative) {
    const adbInfo = h("div.kv.adb", null, "ADB: looking for the port…");
    const findBtn = h("button", null, "Find ADB port");
    const onBtn = h("button", null, "Turn debugging on");
    const openBtn = h("button", null, "Open Wireless debugging");
    const scan = () => {
      adbInfo.textContent = "ADB: looking for the port…";
      if (!native.findAdb(uid())) adbInfo.textContent = "ADB: update the panel app (Device Setup → Install) to see its ADB port here.";
    };
    adbScanTarget = adbInfo;
    findBtn.addEventListener("click", scan);
    onBtn.addEventListener("click", () => {
      if (!native.enableAdb(true)) {
        adbInfo.textContent = "ADB: this app isn't allowed to switch debugging on. Reinstall it from Home Assistant's Device Setup, or use Open Wireless debugging.";
        return;
      }
      adbInfo.textContent = "ADB: switched on — looking for the port…";
      setTimeout(scan, 2500);
    });
    openBtn.addEventListener("click", () => native.openAdbSettings());
    settingsEl.appendChild(h("label", null, "ADB (for Home Assistant's Device Setup)"));
    settingsEl.appendChild(adbInfo);
    settingsEl.appendChild(h("div.row", null, findBtn, onBtn, openBtn));
    scan();
    // Recovery: only on a panel the app has locked (kiosk = device owner, the
    // HDL Source 7). It has no reset button, so these are the way out when
    // Home Assistant / ADB can't reach it. Other panels don't show this.
    const ks = native.kioskState();
    if (ks.owner) {
      const recInfo = h("div.kv", null, "This panel is locked for wall use. If Home Assistant or ADB can't reach it any more, unlock it here, or wipe it back to factory state.");
      const unlockBtn = h("button", null, "Unlock panel");
      const wipeBtn = h("button.danger", null, "Factory reset");
      let armed = 0;
      unlockBtn.addEventListener("click", () => {
        native.kioskUnlock();
        recInfo.textContent = "Unlocked. Install again from Home Assistant's Device Setup to lock it again.";
      });
      wipeBtn.addEventListener("click", () => {
        if (Date.now() - armed > 5000) {
          armed = Date.now();
          wipeBtn.textContent = "Tap again to erase EVERYTHING";
          wipeBtn.classList.add("armed");
          recInfo.textContent = "Factory reset erases the whole panel: this app, its settings and everything else on it. It restarts as it came from the factory. Tap the red button again within 5 seconds to go ahead.";
          setTimeout(() => {
            if (Date.now() - armed >= 5000) {
              wipeBtn.textContent = "Factory reset";
              wipeBtn.classList.remove("armed");
            }
          }, 5100);
          return;
        }
        recInfo.textContent = "Erasing the panel… it restarts by itself.";
        if (!native.factoryReset())
          recInfo.textContent = "Android didn't allow the reset yet. Restart the panel once (or reinstall the app from Device Setup) and try again.";
      });
      settingsEl.appendChild(h("label", null, "Panel recovery"));
      settingsEl.appendChild(recInfo);
      settingsEl.appendChild(h("div.row", null, unlockBtn, wipeBtn));
    }
    // Shelly Wall Display: the way back to Shelly's own screen, with no Home
    // Assistant and no computer. The work is done by the app itself (Shelly.kt):
    // this only opens its page. Same page: keep holding the top-left corner 10 s.
    const sh = native.shellyState();
    if (sh && sh.shelly) {
      const shInfo = h(
        "div.kv",
        null,
        (sh.off && sh.off.length ? "Shelly's own app is switched off (" + sh.off.join(", ") + "). " : "Shelly's own app is on. ") +
          "If anything goes wrong, this puts the Shelly screen back. If this setup screen ever doesn't open, keep holding the top-left corner for 10 seconds: the app opens its own Back to Shelly page.",
      );
      const shBtn = h("button.danger", null, "Back to Shelly screen");
      shBtn.addEventListener("click", () => {
        if (!native.shellyRescue()) shInfo.textContent = "Update the panel app to use this.";
      });
      settingsEl.appendChild(h("label", null, "Shelly screen"));
      settingsEl.appendChild(shInfo);
      settingsEl.appendChild(h("div.row", null, shBtn));
    }
    // Wi-Fi: on every panel, so a panel can move to a new site's Wi-Fi from here
    wifiSection(settingsEl, native);
  }
  settingsEl.appendChild(
    h(
      "div.kv",
      null,
      "IP " + (i.ip || "—") + (i.net ? " · " + (i.net === "lan" ? "LAN cable" : "Wi-Fi") : ""),
      h("br"),
      "Licence Server ID " + (i.serverId || "—") + " · " + (licence.valid ? "licensed" : licence.reason || "unlicensed"),
      h("br"),
      "Model " + (i.model || "—") + " · WebView " + (i.webview || "—"),
      h("br"),
      "Screen " + fitInfo().w + "x" + fitInfo().h + " · UI 480x" + fitInfo().stageH + " · scale " + fitInfo().scale + " · dpr " + fitInfo().dpr,
    ),
  );
  settingsEl.appendChild(
    h("div.credit", null, "This application was developed by arsmarthome.co.za in collaboration with 1PM Technologies."),
  );
  settingsEl.classList.add("show");
  if (window.__arCover) window.__arCover(true);
}

// --- licence request (tap the watermark) ------------------------------------------
//
// The panel never talks to the licence server itself — it asks Home Assistant,
// which posts the Server ID and keeps checking until the key is issued.

let licenceStatus = { status: "", message: "" };
const licFields = { client: "", email: "" };

function licenceLabel() {
  if (licence.valid) return ["Licensed", "This panel is licensed. No watermark."];
  switch (licence.reason) {
    case "missing":
      return ["Not licensed", "Request a licence for this panel — the watermark goes away once it is issued."];
    case "expired":
      return ["Licence expired", "Request a renewal for this panel."];
    case "serial_mismatch":
      return ["Wrong panel", "This key was issued for a different Server ID."];
    case "wrong_product":
      return ["Wrong product", "This key was issued for a different AR product."];
    case "bad_signature":
      return ["Invalid key", "This key was not signed by AR Smart Home."];
    case "unavailable":
      return ["Cannot verify", "Licences are only verified by the AR NSPanel Pro app."];
    default:
      return ["Not licensed", licence.reason || ""];
  }
}

function openLicence() {
  const i = info();
  const serverId = licence.serial || i.serverId || "—";
  while (licEl.firstChild) licEl.removeChild(licEl.firstChild);
  const label = licenceLabel();
  const field = (text, key, placeholder) => {
    const input = h("input", { type: "text", value: licFields[key], placeholder: placeholder, autocapitalize: "off", spellcheck: "false" });
    input.addEventListener("input", () => (licFields[key] = input.value));
    input.addEventListener("pointerdown", (e) => e.stopPropagation());
    return [h("label", null, text), input];
  };
  const client = field("Site / client (optional)", "client", "Kruger Lodge");
  const email = field("Email (optional)", "email", "you@example.com");
  const req = h("button.primary", null, licence.valid ? "Renew licence" : "Request licence");
  const close = h("button", null, "Close");
  req.addEventListener("click", () => {
    licenceStatus = { status: "sending", message: "Sending…" };
    publish("sys/license_request", { action: "request", client: licFields.client, email: licFields.email, ts: Date.now() }, false);
    openLicence();
  });
  close.addEventListener("click", () => {
    licEl.classList.remove("show");
    activity();
  });
  const statusClass =
    licenceStatus.status === "issued" ? ".ok" : licenceStatus.status === "error" ? ".bad" : licenceStatus.status ? ".wait" : "";
  licEl.appendChild(h("h2", null, label[0]));
  licEl.appendChild(h("div.sub", null, label[1]));
  licEl.appendChild(h("label", null, "Server ID"));
  licEl.appendChild(h("div.serial", null, serverId));
  licEl.appendChild(client[0]);
  licEl.appendChild(client[1]);
  licEl.appendChild(email[0]);
  licEl.appendChild(email[1]);
  if (licenceStatus.message) licEl.appendChild(h("div.licmsg" + statusClass, null, licenceStatus.message));
  licEl.appendChild(h("div.row", null, close, req));
  if (!connected) licEl.appendChild(h("div.licmsg.bad", null, "Not connected to Home Assistant — the request cannot be sent yet."));
  licEl.classList.add("show");
  activity();
}

watermarkEl.addEventListener("click", () => {
  if (!awake) return;
  openLicence();
});

// long-press the top-left corner (3 s) opens setup — after the setup password,
// when the installer set one (Device Setup > Licence > ⋮)
let cornerTimer = null;
function holdOpensSetup() {
  // Residence: its installer PIN (Device -> Residence look) guards the setup
  if (ctx.setupGate && ctx.setupGate(openSettings)) return;
  if (pinSet(device.setupPin)) askPin(stage, device.setupPin, openSettings);
  else openSettings();
}
ctx.openSetup = holdOpensSetup;
// the setup screen straight away (Residence: its PIN was already entered)
ctx.openSetupNow = () => openSettings();
let cornerDownAt = 0;
cornerEl.addEventListener("pointerdown", () => {
  cornerDownAt = Date.now();
  clearTimeout(cornerTimer);
  cornerTimer = setTimeout(holdOpensSetup, 3000);
});
// Residence: the back arrow sits under this corner, so a short tap goes through
// to whatever is under it (a hold still opens setup). Other styles unchanged.
cornerEl.addEventListener("pointerup", (ev) => {
  if (Date.now() - cornerDownAt > 700 || !document.querySelector(".el-root.skin-residence")) return;
  cornerEl.style.pointerEvents = "none";
  const t = document.elementFromPoint(ev.clientX, ev.clientY);
  cornerEl.style.pointerEvents = "";
  if (t && t !== cornerEl) t.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: ev.clientX, clientY: ev.clientY }));
});
["pointerup", "pointercancel", "pointerleave"].forEach((e) => cornerEl.addEventListener(e, () => clearTimeout(cornerTimer)));

// --- boot ------------------------------------------------------------------------------

applyLicence(native.cacheGet("license"));
render();
applyBrightness();
connect();
log("AR NSPanel Pro UI " + VERSION + " started" + (native.isNative ? " (native)" : " (browser)"));
window.__arPanel = { ctx, mirror: () => mirror, views: () => views, handleCmd, onMessage, settings: () => settings, sleep, wake };
void bootAt;
