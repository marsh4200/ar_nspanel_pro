// Elegant dashboard: a keypad-style home screen with category buttons,
// separate pages and a Home dock — no swiping. Chosen per panel with
// device.dashboardStyle = "elegant"; the Classic pages are untouched.
//
// Config (device.elegant): { title, weather?, lights[], climate[], music[],
// cameras[], security (alarm entity), shades[], scenes[] } — entity ids.
// Home Assistant mirrors each entity on state/<slug> (richer "elegant"
// payload) and runs the panel's controls, sent as events on button "el":
//   {action, value: {entity, v?, mode?, cmd?, code?}}
//
// Laid out on a 1000-wide canvas scaled to the panel's 480-wide stage, so it
// looks the same on a Source 10 (5:3) and adapts on taller screens.

import { slugify } from "./util.js";
import { playHls } from "./livevideo.js";
import * as native from "./native.js";
import { mountIntercom, intercomIcon } from "./intercom.js";
import { mountResidence } from "./residence.js";
import { scene as lightScene, paintScene, kelvinRgb } from "./lightscene.js";

const W = 1000;
const ICON = {
  home: '<path d="m3 11 9-8 9 8M5 10v10h5v-6h4v6h5V10"/>',
  lights: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2V16h5v-.1c0-.8.4-1.5 1-2A6 6 0 0 0 12 3z"/>',
  climate: '<path d="M14 14.8V4a2 2 0 0 0-4 0v10.8a4 4 0 1 0 4 0z"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  cameras: '<path d="m16 13 5.2 3.1a.5.5 0 0 0 .8-.4V8.3a.5.5 0 0 0-.8-.4L16 11"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
  security: '<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/>',
  shades: '<path d="M3 3h18M5 3v15h14V3M5 8h14M5 13h14M12 18v3"/>',
  utilities: '<path d="M12 2.7 6.3 9a7 7 0 1 0 11.4 0z"/><path d="m12.5 10-2.5 4h4l-2.5 4"/>',
  u_pump: '<circle cx="12" cy="12" r="5"/><path d="M12 7V3M12 21v-4M3 12h4M17 12h4"/><path d="m10 10 4 4M14 10l-4 4"/>',
  u_drop: '<path d="M12 2.7 6.3 9a7 7 0 1 0 11.4 0z"/>',
  u_sprinkler: '<path d="M12 20v-7M9 20h6M12 13a5 5 0 0 0-5-5M12 13a5 5 0 0 1 5-5M12 13V7M5 5l1.5 1.5M19 5l-1.5 1.5M12 3v1"/>',
  u_flame: '<path d="M12 2c2 4 6 6 6 11a6 6 0 0 1-12 0c0-3 2-5 3-7 1 2 3 3 3 3s0-4 0-7z"/>',
  u_gate: '<path d="M3 21V5M21 21V5M3 9h18M3 15h18M8 9v12M13 9v12M18 9v12"/>',
  u_power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.8 0"/>',
  u_fence: '<path d="m13 2-8 12h6l-2 8 8-12h-6z"/>',
  chev: '<path d="m9 6 6 6-6 6"/>',
  s_sun: '<circle cx="12" cy="12" r="4.5"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8"/>',
  s_grid: '<path d="M8 22 12 2l4 20M6 8h12M5 14h14M9.5 14 12 8l2.5 6"/>',
  s_batt: '<rect x="3" y="7" width="16" height="10" rx="2"/><path d="M22 11v2"/>',
  s_inv: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 9h8M8 13c1-1.5 2-1.5 3 0s2 1.5 3 0"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  backsp: '<path d="M9 5h11a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H9l-6-7z"/><path d="m12 9 6 6M18 9l-6 6"/>',
  sun: '<path d="M12 2v2M4.9 4.9l1.4 1.4M2 12h2M19.1 4.9l-1.4 1.4"/><path d="M17.5 19H9a5 5 0 1 1 4.6-7"/><path d="M17.5 19a3.5 3.5 0 0 0 0-7h-1.3"/>',
  minus: '<path d="M5 12h14"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  cool: '<path d="M12 2v20M4 6l16 12M20 6 4 18"/>',
  heat: '<path d="M12 2c2 4 6 6 6 11a6 6 0 0 1-12 0c0-3 2-5 3-7 1 2 3 3 3 3s0-4 0-7z"/>',
  auto: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  dry: '<path d="M12 2.7 6.3 9a7 7 0 1 0 11.4 0z"/>',
  fan: '<path d="M12 12c-3-4-1-9 2-9s3 4-2 9zM12 12c4-3 9-1 9 2s-4 3-9-2zM12 12c3 4 1 9-2 9s-3-4 2-9zM12 12c-4 3-9 1-9-2s4-3 9 2z"/>',
  off: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.8 0"/>',
  vol: '<path d="M11 5 6 9H2v6h4l5 4zM15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>',
  speaker: '<rect x="6" y="2" width="12" height="20" rx="2"/><circle cx="12" cy="14" r="3"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  moon: '<path d="M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10z"/>',
  unlock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>',
  house: '<path d="m3 11 9-8 9 8M5 10v10h14V10"/>',
  sofa: '<path d="M4 11V8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v3"/><path d="M2 13a2 2 0 0 1 4 0v2h12v-2a2 2 0 0 1 4 0v5H2z"/>',
  pot: '<path d="M3 10h18M5 10v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8M9 6c0-1 1-2 1-3M13 6c0-1 1-2 1-3"/>',
  bed: '<path d="M2 18V6M2 14h20v4M22 18v-4a3 3 0 0 0-3-3H10v3"/><circle cx="6" cy="11" r="2"/>',
  star: '<path d="m12 3 2.6 5.6 6 .7-4.5 4.1 1.2 6L12 16.5 6.7 19.4l1.2-6L3.4 9.3l6-.7z"/>',
  bath: '<path d="M4 12h16v3a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5zM6 12V5a2 2 0 0 1 4 0"/>',
  desk: '<path d="M3 7h18M5 7v12M19 7v12M5 12h6"/>',
  tree: '<path d="M12 22v-6M8 16h8l-4-6 3 0-3-5-3 5 3 0z"/>',
  car: '<path d="M5 17h14M6 17v2M18 17v2M4 13l2-6h12l2 6v4H4z"/>',
};
const FILLED = {
  play: '<path d="M7 4v16l13-8z"/>',
  pause: '<path d="M7 5h4v14H7zM13 5h4v14h-4z"/>',
  prev: '<path d="M6 6h2v12H6zM20 6v12l-9-6z"/>',
  next: '<path d="M16 6h2v12h-2zM4 6l9 6-9 6z"/>',
};
function svg(name, cls) {
  if (FILLED[name]) return '<svg class="' + (cls || "") + '" viewBox="0 0 24 24" fill="currentColor">' + FILLED[name] + "</svg>";
  return '<svg class="' + (cls || "") + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + (ICON[name] || "") + "</svg>";
}
function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
}
function txt(tag, cls, text) {
  const e = el(tag, cls);
  e.textContent = text == null ? "" : String(text);
  return e;
}
const list = (v) => (Array.isArray(v) ? v : typeof v === "string" && v ? [v] : []).filter((x) => typeof x === "string" && x.indexOf(".") > 0);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const WX = { "clear-night": "Clear", cloudy: "Cloudy", exceptional: "Severe weather", fog: "Fog", hail: "Hail", lightning: "Thunderstorms",
  "lightning-rainy": "Thunderstorms", partlycloudy: "Partly cloudy", pouring: "Heavy rain", rainy: "Rain", snowy: "Snow",
  "snowy-rainy": "Sleet", sunny: "Sunny", windy: "Windy", "windy-variant": "Windy" };
const CATS = [
  { key: "lights", title: "Lights" },
  { key: "climate", title: "Climate" },
  { key: "music", title: "Music" },
  { key: "cameras", title: "Cameras" },
  { key: "security", title: "Security" },
  { key: "shades", title: "Shades" },
  { key: "utilities", title: "Utilities" },
];
const MODE_ICON = { cool: "cool", heat: "heat", heat_cool: "auto", auto: "auto", dry: "dry", fan_only: "fan", off: "off" };
const MODE_NAME = { cool: "Cool", heat: "Heat", heat_cool: "Heat/Cool", auto: "Auto", dry: "Dry", fan_only: "Fan", off: "Off" };

// Styles on the Elegant engine (device.dashboardStyle): the same pages and
// controls, each with its own colours and navigation (app.css, .skin-*).
export const EL_SKINS = ["elegant", "aurora", "nordic", "studio", "tiles", "residence"];

export function buildElegant(cfg, ctx, skin) {
  cfg = cfg || {};
  skin = EL_SKINS.indexOf(skin) > 0 ? skin : "elegant";
  // Residence (residence.js) runs on this engine; RX is only ever set for it
  const RS = skin === "residence";
  let RX = null;
  let rsStartWhole = false;
  // Music Assistant (Device tab): when set up, the Music page uses its
  // speakers, playlists and radio instead of (or as well as) HA media players.
  const maCfg = (ctx.device && ctx.device().musicAssistant) || {};
  const ma = ctx.ma ? ctx.ma() : null;
  const maOn = !!(ma && maCfg.url && maCfg.enabled !== false);
  // Spotify (Device Setup > Music): through Home Assistant's Spotify integration
  const sp = ctx.spotify ? ctx.spotify() : null;
  const spCfg = (ctx.device && ctx.device().spotify) || {};
  const spOn = !!(sp && spCfg.enabled);
  let musicSrc = maOn && spCfg.start !== "spotify" ? "ma" : "sp";
  const useSP = () => spOn && (musicSrc === "sp" || !maOn);
  // Rooms: cfg.rooms = [{name, icon, lights, climate, music, shades, scenes}],
  // cfg.start (index), cfg.wholeHouse. Cameras + security are house-wide. An
  // older single-room config (categories at the top level) becomes one room.
  const ROOM_KEYS = ["lights", "climate", "music", "shades", "scenes", "presence"].concat(RS ? ["watch"] : []);
  let ROOMS = (Array.isArray(cfg.rooms) ? cfg.rooms : []).filter((r) => r && typeof r === "object");
  if (!ROOMS.length) {
    const r0 = { name: cfg.title || "", icon: "sofa" };
    ROOM_KEYS.forEach((k) => (r0[k] = cfg[k]));
    ROOMS = [r0];
  }
  ROOMS = ROOMS.map((r) => {
    const o = { name: r.name || "", icon: r.icon || "sofa" };
    ROOM_KEYS.forEach((k) => (o[k] = list(r[k])));
    return o;
  });
  // RTSP cameras (cfg.rtsp = [{name, url}]): played by the Android app straight
  // from the camera, next to (or instead of) HA camera entities; 4 in total
  const RTSP = (Array.isArray(cfg.rtsp) ? cfg.rtsp : []).filter((c) => c && typeof c.url === "string" && c.url);
  const isRtsp = (e) => typeof e === "string" && e.indexOf("rtsp:") === 0;
  const rtspCam = (e) => RTSP[Number(e.slice(5))] || {};
  // Utilities (pool pump, borehole, irrigation…): house-wide, only when the
  // installer ticked "Utilities section" in Device Setup
  // Cameras: a grid of snapshots (Home Assistant makes the RTSP ones, see
  // cam_snap.py), live video only for the one camera opened - so up to 8 fit.
  // camLiveGrid = the old way: up to 4, all of them live at once.
  const CAM_LIVE_GRID = !!cfg.camLiveGrid;
  const CAM_MAX = CAM_LIVE_GRID ? 4 : 8;
  const SNAP = cfg.snap && typeof cfg.snap.url === "string" && cfg.snap.url ? cfg.snap : null;
  const house = { cameras: list(cfg.cameras).concat(RTSP.map((c, i) => "rtsp:" + i)).slice(0, CAM_MAX), security: list(cfg.security), utilities: cfg.utilitiesOn ? list(cfg.utilities) : [] };
  // Solar (a tab in Utilities): cfg.solar = {pv, load, grid, battery, soc, today}
  // sensor entity ids; grid + = buying, battery + = discharging (HA's convention)
  const SOLAR = cfg.utilitiesOn && cfg.solar && typeof cfg.solar.pv === "string" && cfg.solar.pv ? cfg.solar : null;
  const SOLAR_KEYS = SOLAR ? ["pv", "load", "grid", "battery", "soc", "today"].filter((k) => typeof SOLAR[k] === "string" && SOLAR[k]) : [];
  const wholeOn = cfg.wholeHouse !== false && ROOMS.length > 1;
  const uniq = (a) => a.filter((x, i) => a.indexOf(x) === i);
  const union = {};
  ROOM_KEYS.forEach((k) => (union[k] = uniq([].concat.apply([], ROOMS.map((r) => r[k])))));
  // pages exist for anything any room uses; the dock shows what this room has
  const ents = {};
  CATS.forEach((c) => (ents[c.key] = c.key === "cameras" || c.key === "security" || c.key === "utilities" ? house[c.key] : union[c.key]));
  if (RS) ents.watch = union.watch;
  let scenes = [];
  let roomIdx = clamp(typeof cfg.start === "number" ? cfg.start : 0, 0, ROOMS.length - 1);
  let whole = false;
  const lightRoom = {};
  ROOMS.forEach((r, i) => r.lights.forEach((e) => (lightRoom[e] = i)));
  // Residence settings > Rooms: the customer's own room names, order and hidden
  // rooms. Display only - ROOMS (and every room index sent to HA) stay as set up.
  const rmName = (i) => (RX && RX.roomName && RX.roomName(i)) || (ROOMS[i] && ROOMS[i].name) || "Room " + (i + 1);
  const lrName = (e) => (lightRoom[e] != null ? rmName(lightRoom[e]) : "");
  const roomOrder = () => (RX && RX.roomOrder ? RX.roomOrder() : ROOMS.map((r, i) => i));
  const keys = ["weather"];
  Object.keys(ents).forEach((k) => ents[k].forEach((e) => keys.push(slugify(e))));
  union.scenes.forEach((e) => keys.push(slugify(e)));
  union.presence.forEach((e) => keys.push(slugify(e)));
  if (RS) union.watch.forEach((e) => keys.push(slugify(e)));
  if (RS) keys.push("rs_cal"); // Residence: its Calendar page
  if (RS) keys.push("rs_watch"); // Residence: Watch sources (steps running, what's on)
  const WHOLE = RS ? "Whole Home" : "Whole House";
  SOLAR_KEYS.forEach((k) => keys.push(slugify(SOLAR[k])));
  // lighting scenes the customer made in the AR Lighting Scenes card and pushed
  // to this panel: [{entity: "scene.ar_movie_night", name: "Movie night"}], 4 at most
  keys.push("client_scenes");
  keys.push("client_media"); // AR Lighting Scenes uploads (Residence: Settings > Icons / Backgrounds)
  const clientScenes = () => {
    const c = get("client_scenes");
    return (c && Array.isArray(c.scenes) ? c.scenes : []).filter((s) => s && typeof s.entity === "string").slice(0, 4);
  };
  const runScene = (b, entity, name) => {
    send("toggle", { entity: entity });
    b.classList.add("hit");
    setTimeout(() => b.classList.remove("hit"), 600);
    toast(name);
  };
  function curCats() {
    if (RX) return RX.cats();
    return CATS.filter((c) => (ents[c.key] && ents[c.key].length) || (c.key === "music" && (maOn || spOn)) || (c.key === "utilities" && SOLAR));
  }

  const page = el("div", "page page-elegant");
  // Light mode for weak panels: an old web engine (Chrome < 76, e.g. the HDL
  // Source 7's Chrome 61 on a Rockchip PX30) means a slow chip. Fades, glows and
  // blur are switched off there and redraws are batched a little longer.
  // HDL Source 7: old web engine AND its 1280x720 screen. Also every Shelly
  // Wall Display (below). The Source 10 and NSPanel Pro keep the full look.
  const cv = /Chrome\/(\d+)/.exec(navigator.userAgent || "");
  const scr = window.screen || {};
  // Shelly Wall Display (model "SAWD-…"; the X2i is a Rockchip RK3326 with a
  // small Mali-G31 driving 1440x720): runs out of GPU memory and flashes white
  // when pages are switched quickly, so it gets Light mode too. Recognised from
  // the model in the WebView's user agent, or the app's own hardware tag.
  // The Wall Display XL (SAWD-3A…) is a Rockchip RK3566 / Mali-G52 with 2 GB:
  // it keeps the full look, drawn the RK3566-safe way (GSAFE, below).
  let SHELLY = /SAWD-/i.test(navigator.userAgent || "");
  let SHELLY_XL = /SAWD-3A/i.test(navigator.userAgent || "");
  try {
    const di = native.deviceInfo() || {};
    if (!SHELLY) SHELLY = di.hardware === "shelly_wall_display";
    if (!SHELLY_XL) SHELLY_XL = di.shellyModel === "xl";
  } catch (e) {
    /* not in the app: keep what the user agent says */
  }
  const LITE = (SHELLY && !SHELLY_XL) || (!!(cv && Number(cv[1]) < 76) && Math.max(scr.width || 0, scr.height || 0) === 1280 && Math.min(scr.width || 0, scr.height || 0) === 720);
  // Rockchip RK3566 (HDL Source 10): its Mali GPU driver can fault on the
  // frosted-glass blur and take the whole panel down (kernel panic, reboot).
  // There the glass is drawn without the blur and lamps without glow filters.
  // The TDX panel is the same RK3566 / Mali-G52, but its model ("TDX_0XXE") and
  // build ("TDX_024Ev3_LVDS_…") don't say so, so it was missed and drew every
  // glow filter, reflection and lit-arc at 1920x1080 inside the page animation.
  let RK356 = SHELLY_XL || /RK356[68]/i.test(navigator.userAgent || "");
  if (!RK356) {
    try {
      const di = native.deviceInfo() || {};
      RK356 = /\bTDX_/i.test(di.model || "") || /^TDX_/i.test(di.fwVersion || "");
    } catch (e) {
      /* not in the app: keep false */
    }
  }
  const GSAFE = !LITE && RK356;
  // HDL S57 (Allwinner A64, Mali-400): the look stays, but a busy house's updates
  // are redrawn once per batch (as on the Source 7), not up to every frame
  const S57 = /sc3859q/i.test(navigator.userAgent || "");
  const root = el("div", "el-root skin-" + skin + (LITE ? " lite" : "") + (GSAFE ? " gsafe" : ""));
  page.appendChild(root);
  const room = el("div", "el-room");
  root.appendChild(room);

  // Which HA states the page on screen actually shows: every read is noted
  // against that page, so an update for something it doesn't show (a light in
  // another room, a sensor on another page) doesn't rebuild it.
  let readKeys = null;
  const get = (e) => {
    const k = slugify(e);
    if (readKeys) readKeys.add(k);
    return ctx.get(k) || {};
  };
  // a name given in the Home Assistant setup (Rooms > rename) beats the HA friendly name
  const NAMES = cfg.names && typeof cfg.names === "object" ? cfg.names : {};
  const setupName = (e) => (typeof NAMES[e] === "string" && NAMES[e].trim()) || "";
  const rawNameOf = (e) => (isRtsp(e) ? rtspCam(e).name || "Camera" : setupName(e) || get(e).name || e.split(".")[1].replace(/_/g, " "));
  // a nickname the customer gave it on the panel (Residence settings > Rooms) wins
  const nameOf = (e) => (RX && RX.nick && RX.nick(e)) || rawNameOf(e);
  // speed readout: a light switched / dimmed here, until HA reports it changed
  const SPD = (window.__arSpeed = window.__arSpeed || {});
  let spdCmd = null;
  function speedPaint(t0, done) {
    const raf = window.requestAnimationFrame || ((f) => setTimeout(f, 16));
    raf(() => raf(() => done(Math.round((window.performance ? performance.now() : Date.now()) - t0))));
  }
  const send = (action, value) => {
    const e = value && value.entity;
    if (typeof e === "string" && e.indexOf("light.") === 0 && (action === "toggle" || action === "dim")) spdCmd = { key: slugify(e), name: rawNameOf(e), t0: Date.now() };
    ctx.event("el", action, { value: value });
  };
  function patch(e, p) {
    ctx.optimistic(slugify(e), p);
  }

  // --- top bar + toast + dock ---------------------------------------------------
  const top = el("div", "el-top");
  const title = txt("div", "el-title", "Home");
  const sub = el("div", "el-roomname");
  const status = el("div", "el-status");
  const wxChip = el("span", "el-chip");
  const secChip = el("span", "el-chip");
  const clock = txt("span", "el-clock", "");
  status.appendChild(wxChip);
  status.appendChild(secChip);
  // intercom: a phone button next to the clock calls another panel
  if (ctx.intercom) {
    const callBtn = el("span", "el-callbtn", intercomIcon());
    callBtn.addEventListener("click", () => ctx.intercom.ui && ctx.intercom.ui.open());
    status.appendChild(callBtn);
  }
  status.appendChild(clock);
  // Tiles style has no dock: a Home button in the top bar instead
  const backBtn = el("div", "el-back", svg("chev") + "<span>Home</span>");
  backBtn.addEventListener("click", () => go("home"));
  top.appendChild(backBtn);
  top.appendChild(title);
  top.appendChild(sub);
  sub.addEventListener("click", () => {
    if (ROOMS.length > 1 || wholeOn) openRooms();
  });
  top.appendChild(el("div", "el-sp"));
  top.appendChild(status);
  root.appendChild(top);
  const toastEl = el("div", "el-toast");
  root.appendChild(toastEl);
  if (ctx.intercom) ctx.intercom.ui = mountIntercom(root, ctx.intercom.api);
  let toastT = null;
  function toast(m) {
    toastEl.textContent = m;
    toastEl.classList.add("show");
    clearTimeout(toastT);
    toastT = setTimeout(() => toastEl.classList.remove("show"), 1600);
  }

  const pages = {};
  const dock = el("div", "el-dock");
  function buildDock() {
    dock.innerHTML = "";
    dock.classList.toggle("many", curCats().length >= 6);
    [{ key: "home", title: "Home" }].concat(curCats()).forEach((c) => {
      const b = el("div", "el-dockbtn", svg(c.key === "home" ? "home" : c.key) + "<span></span>");
      b.lastChild.textContent = c.title;
      b.setAttribute("data-go", c.key);
      b.addEventListener("click", () => go(c.key));
      dock.appendChild(b);
    });
  }

  // --- pages ---------------------------------------------------------------------
  function mkPage(key) {
    const p = el("div", "el-page");
    pages[key] = { el: p, render: () => {} };
    root.appendChild(p);
    return pages[key];
  }

  // home
  const home = mkPage("home");
  home.render = function () {
    if (RX) return RX.renderHome(home.el);
    const p = home.el;
    p.innerHTML = "";
    const grid = el("div", "el-home");
    const hero = el("div", "el-glass el-hero");
    const d = new Date();
    hero.appendChild(txt("div", "el-big", pad(d.getHours()) + ":" + pad(d.getMinutes())));
    let ds = "";
    try {
      ds = d.toLocaleDateString(ctx.device().clockLanguage || "en-GB", { weekday: "long", day: "numeric", month: "long" });
    } catch (e) {
      ds = d.toDateString();
    }
    hero.appendChild(txt("div", "el-date", ds));
    const w = get("weather");
    if (w && w.value) {
      const wx = el("div", "el-wx", svg("sun", "el-wxic") + '<div><div class="el-wxt"></div><div class="el-wxd"></div></div>');
      wx.querySelector(".el-wxt").textContent = typeof w.temperature === "number" ? Math.round(w.temperature) + "°" : "—";
      const f = Array.isArray(w.forecast) && w.forecast[0];
      wx.querySelector(".el-wxd").textContent = (WX[w.value] || cap(w.value)) + (f && typeof f.temperature === "number" ? " · High " + Math.round(f.temperature) + "°" + (typeof f.templow === "number" ? " · Low " + Math.round(f.templow) + "°" : "") : "");
      hero.appendChild(wx);
    }
    // the customer's own lighting scenes first, then the room's scenes from Device Setup
    const homeScenes = clientScenes()
      .map((s) => ({ e: s.entity, n: s.name || nameOf(s.entity) }))
      .concat(scenes.map((s) => ({ e: s, n: nameOf(s) })))
      .slice(0, 4);
    if (homeScenes.length) {
      const row = el("div", "el-scenes");
      homeScenes.forEach((s) => {
        const b = txt("div", "el-scene", s.n);
        b.addEventListener("click", () => runScene(b, s.e, s.n));
        row.appendChild(b);
      });
      hero.appendChild(row);
    }
    grid.appendChild(hero);
    const cc = curCats();
    const tiles = el("div", "el-tiles n" + Math.min(8, cc.length));
    cc.forEach((c) => {
      const t = el("div", "el-glass el-tile cat-" + c.key, '<span class="el-glow"></span>' + svg("chev", "el-arrow") + '<span class="el-ic">' + svg(c.key) + '</span><div class="el-name"></div><div class="el-sub"></div>');
      t.querySelector(".el-name").textContent = c.title;
      const s = summary(c.key);
      t.querySelector(".el-sub").textContent = s.text;
      if (s.lit) t.classList.add("lit");
      t.addEventListener("click", () => go(c.key));
      tiles.appendChild(t);
    });
    grid.appendChild(tiles);
    p.appendChild(grid);
  };

  function summary(key) {
    const es = ents[key] || [];
    if (key === "lights") {
      const n = es.filter((e) => get(e).on).length;
      return { text: n ? n + " on" : "All off", lit: n > 0 };
    }
    if (key === "climate") {
      const c = get(es[0]);
      if (!c.value || c.value === "off") return { text: "Off" };
      return { text: (MODE_NAME[c.value] || cap(c.value)) + (typeof c.temp === "number" ? " · " + fmtT(c.temp) + "°" : ""), lit: false };
    }
    if (key === "music" && useSP() && sp.player) {
      const it = sp.player.item;
      return sp.player.is_playing && it ? { text: "Spotify · " + it.name, lit: true } : { text: "Spotify" };
    }
    if (key === "music" && maOn && ma.status === "ready") {
      const pl = ma.list().filter((x) => (x.playback_state || x.state) === "playing")[0];
      return pl ? { text: "Playing" + (pl.current_media && pl.current_media.title ? " · " + pl.current_media.title : " · " + (pl.display_name || pl.name)), lit: true } : { text: "Not playing" };
    }
    if (key === "music") {
      const m = es.map(get).filter((x) => x.value === "playing")[0];
      return m ? { text: "Playing" + (m.title ? " · " + m.title : ""), lit: true } : { text: "Not playing" };
    }
    if (key === "cameras") return { text: es.length + (es.length === 1 ? " camera" : " cameras") };
    if (key === "security") return { text: alarmName(get(es[0]).value) };
    if (key === "shades") {
      const n = es.filter((e) => get(e).on).length;
      return { text: n ? n + " open" : "All closed" };
    }
    if (key === "utilities") {
      const n = es.filter((e) => get(e).on).length;
      return { text: n ? n + " running" : "All off", lit: n > 0 };
    }
    return { text: "" };
  }

  // --- presence: "Motion in Lounge" above the Lights page's buttons ------------------
  const ago = (t) => {
    if (typeof t !== "number") return "";
    const m = Math.max(0, Math.round((Date.now() / 1000 - t) / 60));
    return m < 1 ? "just now" : m < 60 ? m + " min ago" : Math.round(m / 60) + " h ago";
  };
  function presenceLine() {
    const rooms = whole ? ROOMS : [ROOMS[roomIdx]];
    const withSensors = rooms.filter((r) => r && r.presence.length);
    if (!withSensors.length) return null;
    const busy = withSensors.filter((r) => r.presence.some((e) => get(e).on));
    const line = el("div", "el-pres" + (busy.length ? " on" : ""), "<i></i><b></b><span></span>");
    const names = (rs) => rs.map((r) => r.name || "this room").join(", ");
    let last = 0;
    withSensors.forEach((r) => r.presence.forEach((e) => (last = Math.max(last, get(e).since || 0))));
    if (busy.length) {
      line.querySelector("b").textContent = "Motion in " + names(busy);
      line.querySelector("span").textContent = last ? "· " + ago(last) : "";
    } else {
      line.querySelector("b").textContent = whole ? "No motion anywhere" : "No motion in " + names(withSensors);
      line.querySelector("span").textContent = last ? "· last " + ago(last) : "";
    }
    return line;
  }

  // lights
  let selLight = 0;
  let dragging = false;
  // Residence: - / + beside a volume slider. Tap = one step, hold = keeps going
  // until let go. apply(v) paints the bar and sends the level.
  function volButtons(vol, apply) {
    if (!RS) return;
    const fill = vol.querySelector(".el-fill");
    const cur = () => (parseFloat(fill.style.width) || 0) / 100;
    const mk = (dir) => {
      const b = el("div", "el-volb", svg(dir < 0 ? "minus" : "plus"));
      let t1 = null;
      let t2 = null;
      b.addEventListener("pointerdown", (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        dragging = true;
        window.__arClaimGesture = true;
        b.classList.add("down");
        apply(clamp(Math.round((cur() + dir * 0.05) * 100) / 100, 0, 1));
        t1 = setTimeout(() => {
          t2 = setInterval(() => apply(clamp(Math.round((cur() + dir * 0.03) * 100) / 100, 0, 1)), 220);
        }, 450);
        const up = () => {
          clearTimeout(t1);
          clearInterval(t2);
          b.classList.remove("down");
          dragging = false;
          window.__arClaimGesture = false;
          window.removeEventListener("pointerup", up);
          window.removeEventListener("pointercancel", up);
        };
        window.addEventListener("pointerup", up);
        window.addEventListener("pointercancel", up);
      });
      b.addEventListener("click", (ev) => ev.stopPropagation());
      return b;
    };
    const sl = vol.querySelector(".el-slider");
    vol.insertBefore(mk(-1), sl);
    vol.insertBefore(mk(1), sl.nextSibling);
    vol.classList.add("el-volbtns");
  }
  if (ents.lights) {
    const lp = mkPage("lights");
    lp.render = function () {
      if (dragging) return;
      // Residence: lamp faders, unless the old cards were picked (Settings > Look / Device Setup)
      if (RS && RX && RX.lightsPage() !== "classic") return rsLights(lp.el);
      const p = lp.el;
      p.__rsLt = null;
      p.innerHTML = "";
      const pres = presenceLine();
      p.classList.toggle("pres", !!pres);
      if (pres) p.appendChild(pres);
      const bar = el("div", "el-subbar");
      // the customer's lighting scenes, left of All on / All off
      clientScenes().forEach((s) => {
        const nm = s.name || nameOf(s.entity);
        const b = txt("div", "el-act sc", nm);
        b.addEventListener("click", () => runScene(b, s.entity, nm));
        bar.appendChild(b);
      });
      bar.appendChild(el("div", "el-sp"));
      const off = txt("div", "el-act", "All off");
      off.addEventListener("click", () => {
        ents.lights.forEach((e) => {
          if (get(e).on) {
            patch(e, { on: false });
            send("dim", { entity: e, v: 0 });
          }
        });
        lp.render();
        toast("All lights off");
      });
      const on = txt("div", "el-act on", "All on");
      on.addEventListener("click", () => {
        // every light full on (100 %), including ones already on lower
        ents.lights.forEach((e) => {
          patch(e, { on: true, brightness: 1 });
          send("dim", { entity: e, v: 1 });
        });
        lp.render();
        toast("All lights on");
      });
      bar.appendChild(on);
      bar.appendChild(off);
      p.appendChild(bar);
      const g = el("div", "el-cards");
      ents.lights.forEach((e, i) => g.appendChild(levelCard(e, i, "light")));
      p.appendChild(g);
    };
  }

  // Residence Lights: the realistic lamps (lightscene.js) in the layout the
  // installer or the customer picked (RX.lightsPage()):
  //   faders   one tall fader per light, its lamp shining down it
  //   tiles    rounded glass tiles, the light pouring down inside each one
  //   bubbles  round glass bubbles with a gold level ring
  //   keypad   Control4-style rows: lamp, name, long slider, OFF / ON
  //   dial     the list of lights + a big brightness dial for the one picked
  //   gallery  big cards, lamp on the left, long slider and a switch
  // (classic = the old cards, drawn by lp.render above.) Moods on the right in
  // every layout: the customer's lighting scenes, All on, All off (under the
  // lights on a square panel). Built once per layout / size / list; HA updates
  // and the knob only repaint it.
  const lvlOf = (e) => levelOf(e, "light");
  // the colour a lamp is drawn in: the light's own colour from Home Assistant
  // (colour temperature or RGB), else the white picked for it in Device Setup
  // (Residence > Lights page > Light colour); null = dim to warm
  const TONES = { warm: 2700, soft: 3000, neutral: 4000, cool: 5000, daylight: 6500 };
  // (a little lifted towards white: light on a screen reads as glow, not paint)
  const soft = (c, f) => c.map((v) => Math.round(v + (255 - v) * f));
  const toneOf = (e) => {
    const s = get(e);
    if (Array.isArray(s.rgb) && s.rgb.length === 3) return soft(s.rgb, 0.12);
    if (typeof s.kelvin === "number" && s.kelvin > 0) return soft(kelvinRgb(s.kelvin), 0.25);
    const t = RX && RX.lightTone ? RX.lightTone(e) : "warm";
    return t === "dim" ? null : soft(kelvinRgb(TONES[t] || TONES.warm), 0.25);
  };
  const dimOk = (e) => e.split(".")[0] === "light" && get(e).dim !== false;
  const lightLabel = (e) => (whole && lrName(e) ? nameOf(e) + " · " + lrName(e) : nameOf(e));
  const FLAT = LITE || GSAFE;
  function rsLights(p) {
    const list = ents.lights || [];
    const lp = lpNow();
    const lay = lp && !RX.livePhotoOff(roomIdx) ? "photo" : RX.lightsPage();
    const tall = root.classList.contains("tall");
    const W = Math.max(300, (p.clientWidth || 1000) - 52 - (tall ? 0 : 204));
    const H = Math.max(260, (p.clientHeight || 436) - 6 - (tall ? 76 : 0));
    const sc = clientScenes();
    const key = lay + "|" + list.join(",") + "|" + W + "x" + H + "|" + sc.map((s) => s.entity).join(",") + "|" + whole + (lay === "fourc" ? "|" + fcTab + fcFilter : "") + (lp ? "|lp" + roomIdx : "");
    if (p.__rsLt !== key) {
      p.__rsLt = key;
      p.innerHTML = "";
      const wrap = el("div", "rs-lt rs-lt-" + lay);
      const main = el("div", "rs-ltmain");
      if (lay === "photo") {
        rsPhoto(main, p, list, lp, W, H);
        wrap.appendChild(main);
        wrap.appendChild(rsMoods(p, list));
        p.appendChild(wrap);
        return rsLightsPaint(p);
      }
      if (lay === "fourc") {
        rs4c(main, p, list);
        wrap.appendChild(main);
        p.appendChild(wrap);
        return rsLightsPaint(p);
      }
      if (lay === "dial") rsDial(main, list, W, H);
      else {
        const pad = lay === "pills" || lay === "plates" || lay === "minimal" || lay === "tall";
        const box = el("div", "rs-ltbox" + (lay === "faders" ? " x" : " y") + (lay === "faders" && list.length > 4 ? " many" : "") + (pad ? " pad" : ""));
        const mk = { faders: rsFader, tiles: rsTile, bubbles: rsBubble, keypad: rsKeyRow, gallery: rsGCard, pills: rsPill, plates: rsPlate, minimal: rsMin, tall: rsTall }[lay] || rsFader;
        list.forEach((e, i) => box.appendChild(mk(e, i, W, H, list.length)));
        main.appendChild(box);
      }
      wrap.appendChild(main);
      wrap.appendChild(rsMoods(p, list));
      p.appendChild(wrap);
    }
    rsLightsPaint(p);
  }
  // 4C style: Lights / Scenes at the top; a row per light (its lamp, name, level,
  // a long slider, a power button); This room / All rooms / Only on / All off at
  // the bottom. Scenes: the customer's lighting scenes as big buttons.
  let fcTab = "lights";
  let fcFilter = "room";
  function rs4c(main, p, list) {
    const box = el("div", "rs-4c");
    const again = () => {
      p.__rsLt = null;
      rsLights(p);
    };
    const seg = el("div", "rs-4cseg");
    [["lights", "Lights"], ["scenes", "Scenes"]].forEach((o) => {
      const b = txt("span", fcTab === o[0] ? "on" : "", o[1]);
      b.addEventListener("click", () => {
        fcTab = o[0];
        again();
      });
      seg.appendChild(b);
    });
    box.appendChild(seg);
    const all = uniq(union.lights || []);
    const shown = (fcFilter === "all" ? all : list).filter((e) => fcFilter !== "on" || lvlOf(e) > 0);
    if (fcTab === "lights") {
      const g = el("div", "rs-4clist");
      shown.forEach((e) => {
        const i = list.indexOf(e);
        const c = rsItem("rs-4crow", e, i, '<div class="rs-4cic rs-lthit">' + lightScene(lightIconOf(e), 60, 72, FLAT) + '</div><div class="rs-4ctx"><div class="rs-ltnm"></div><div class="rs-ltpc"></div>' + (dimOk(e) ? '<div class="rs-ltks"><i></i><b></b></div>' : "") + '</div><span class="rs-4cpw rs-noop">' + svg("u_power") + "</span>");
        if (fcFilter === "all" && lrName(e)) c.querySelector(".rs-ltnm").textContent = nameOf(e) + " · " + lrName(e);
        c.querySelector(".rs-4cpw").addEventListener("click", () => rsToggle(c, e, i));
        const ks = c.querySelector(".rs-ltks");
        if (ks) rsDim(c, e, i, { axis: "x", tapSets: true, zone: ks, area: () => ks });
        else rsDim(c, e, i, {});
        g.appendChild(c);
      });
      if (!shown.length) g.appendChild(txt("div", "rs-4cnone", fcFilter === "on" ? "All the lights are off." : "No lights here."));
      box.appendChild(g);
    } else {
      const g = el("div", "rs-4cscn");
      const add = (nm, sub, dot, fn) => {
        const b = el("div", "rs-4csc", '<i style="background:' + dot + '"></i><b></b><small></small>');
        b.querySelector("b").textContent = nm;
        b.querySelector("small").textContent = sub;
        b.addEventListener("click", () => fn(b));
        g.appendChild(b);
      };
      clientScenes().forEach((s) => add(s.name || nameOf(s.entity), "Scene", "radial-gradient(circle at 40% 35%,#fff,#ffcf8a)", (b) => runScene(b, s.entity, s.name || nameOf(s.entity))));
      add("All on", "Every light full", "radial-gradient(circle at 40% 35%,#fff,#fff4d6)", () => {
        list.forEach((e) => {
          patch(e, { on: true, brightness: 1 });
          send("dim", { entity: e, v: 1 });
        });
        toast("All lights on");
      });
      add("All off", "Every light in the room", "radial-gradient(circle at 40% 35%,#8a8d94,#3a3d44)", () => {
        list.forEach((e) => {
          if (get(e).on) {
            patch(e, { on: false });
            send("dim", { entity: e, v: 0 });
          }
        });
        toast("All lights off");
      });
      box.appendChild(g);
    }
    const ft = el("div", "rs-4cft");
    [["room", whole ? "This page" : "This room"], ["all", "All rooms"], ["on", "Only on"]].forEach((o) => {
      const b = txt("span", fcFilter === o[0] && fcTab === "lights" ? "on" : "", o[1]);
      b.addEventListener("click", () => {
        fcFilter = o[0];
        fcTab = "lights";
        again();
      });
      ft.appendChild(b);
    });
    ft.appendChild(el("i", "rs-4csp"));
    if (lpNow()) {
      const ph = txt("span", "", "Live Photo");
      ph.addEventListener("click", () => lpSwitch(p, true));
      ft.appendChild(ph);
    }
    const off = txt("span", "", "All off");
    off.addEventListener("click", () => {
      shown.forEach((e) => {
        if (get(e).on) {
          patch(e, { on: false });
          send("dim", { entity: e, v: 0 });
        }
      });
      rsLightsPaint(p);
      toast("Lights off");
    });
    ft.appendChild(off);
    box.appendChild(ft);
    main.appendChild(box);
  }
  function rsMoods(p, list) {
    const moods = el("div", "rs-ltmoods");
    moods.appendChild(txt("div", "rs-lth", "Moods"));
    const mood = (nm, dot, fn) => {
      const b = el("div", "rs-ltmood", '<i style="background:' + dot + '"></i><span></span>');
      b.querySelector("span").textContent = nm;
      b.addEventListener("click", () => fn(b));
      moods.appendChild(b);
    };
    clientScenes().forEach((s) => mood(s.name || nameOf(s.entity), "radial-gradient(circle at 40% 35%,#fff,#ffcf8a)", (b) => runScene(b, s.entity, s.name || nameOf(s.entity))));
    mood("All on", "radial-gradient(circle at 40% 35%,#fff,#fff4d6)", () => {
      list.forEach((e) => {
        patch(e, { on: true, brightness: 1 });
        send("dim", { entity: e, v: 1 });
      });
      rsLightsPaint(p);
      toast("All lights on");
    });
    mood("All off", "radial-gradient(circle at 40% 35%,#8a8d94,#3a3d44)", () => {
      list.forEach((e) => {
        if (get(e).on) {
          patch(e, { on: false });
          send("dim", { entity: e, v: 0 });
        }
      });
      rsLightsPaint(p);
      toast("All lights off");
    });
    const lp = lpNow();
    if (lp) {
      const showing = !RX.livePhotoOff(roomIdx);
      mood(showing ? "List view" : "Live Photo", "radial-gradient(circle at 40% 35%,#fff,#9fc4ff)", () => lpSwitch(p, !showing));
    }
    return moods;
  }
  // Live Photo (optional, per room: Device Setup > Live Photos). A photo of the
  // room; each light's part of it fades in with that light's level.
  //   layers  one photo per light, taken with only that light on, laid over
  //           the photo taken with every light off
  //   quick   one photo taken with the lights on: shown dark, and lit again
  //           around each fitting
  // Tap a light on the photo to switch it; the bar under the photo dims the one
  // picked (the knob too). A room without a Live Photo, and Whole Home, keep the
  // layout picked for the Lights page, and "List view" in Moods goes back to it.
  const lpFail = {}; // rooms whose photo didn't load: they show the normal layout
  const lpNow = () => (!whole && RX && RX.livePhoto && !lpFail[roomIdx] ? RX.livePhoto(roomIdx) : null);
  function lpSwitch(p, show) {
    RX.livePhotoShow(roomIdx, show);
    p.__rsLt = null;
    rsLights(p);
  }
  function rsPhoto(main, p, list, lp, W, H) {
    const box = el("div", "rs-lpbox");
    const rest = list.filter((e) => !(lp.lights[e] && lp.lights[e].pts.length));
    const big = root.classList.contains("rs2-tall"); // Residence 2 on a tall panel: everything double size
    const avail = Math.max(120, H - (big ? 136 : 84) - (rest.length ? (big ? 92 : 56) : 0));
    const sw = Math.round(Math.min(W, avail * lp.ar));
    const st = el("div", "rs-lp" + (lp.mode === "quick" ? " quick" : ""));
    st.style.width = sw + "px";
    st.style.height = Math.round(sw / lp.ar) + "px";
    const img = (cls, src) => {
      const im = document.createElement("img");
      im.className = cls;
      im.draggable = false;
      im.src = src;
      return im;
    };
    const base = img("rs-lpb", lp.base);
    const here = roomIdx;
    base.onerror = () => {
      lpFail[here] = true;
      if (roomIdx === here && !whole) {
        p.__rsLt = null;
        rsLights(p);
      }
    };
    st.appendChild(base);
    // quick: the whole photo comes up a little with the brightest light, as a room does
    const amb = lp.mode === "quick" ? st.appendChild(img("rs-lpl", lp.base)) : null;
    const at = (c, f) => c.pts.map(f).join(",");
    const layers = [];
    list.forEach((e) => {
      const c = lp.lights[e];
      if (!c) return;
      const glow = lp.mode === "quick" ? c.glow : !c.img;
      let n;
      if (glow || lp.mode === "quick") {
        if (!c.pts.length) return;
        if (glow) {
          // no photo of this light on: a soft glow in the light's own colour where it is
          n = el("div", "rs-lpl rs-lpg");
          n.style.background = at(c, (q) => "radial-gradient(ellipse 13% 19% at " + q[0] + "% " + q[1] + "%,rgba(var(--lc,255,220,160),.9) 0,rgba(var(--lc,255,220,160),.4) 35%,rgba(var(--lc,255,220,160),0) 100%)");
        } else {
          n = img("rs-lpl", lp.base);
          const m = at(c, (q) => "radial-gradient(ellipse " + c.spread + "% " + Math.round(c.spread * 1.4) + "% at " + q[0] + "% " + q[1] + "%,#000 25%,transparent 100%)");
          n.style.webkitMaskImage = m;
          n.style.maskImage = m;
        }
      } else n = img("rs-lpl rs-lpx", c.img);
      st.appendChild(n);
      layers.push({ e: e, n: n, glow: glow, amb: lp.mode === "quick" && !glow ? (c.spread > 30 ? 1 : 0.6) : 0 });
    });
    const tap = (e, i) => {
      selLight = i;
      patch(e, { on: !get(e).on });
      send("toggle", { entity: e });
      paint();
    };
    const spots = [];
    list.forEach((e, i) => {
      const c = lp.lights[e];
      if (!c) return;
      c.pts.forEach((q) => {
        const h = el("div", "rs-lph");
        h.style.left = q[0] + "%";
        h.style.top = q[1] + "%";
        h.addEventListener("click", () => tap(e, i));
        st.appendChild(h);
        spots.push({ e: e, i: i, n: h });
      });
    });
    box.appendChild(st);
    // the light picked: its name, level, a slider (dimmable) and a power button
    const barBox = el("div", "rs-lpbarbox");
    barBox.style.width = Math.max(sw, Math.min(W, 520)) + "px";
    const bar = (i) => {
      const e = list[i];
      barBox.innerHTML = "";
      if (!e) return;
      const c = rsItem("rs-lpbar", e, i, '<div class="rs-lptx"><div class="rs-ltnm"></div><div class="rs-ltpc"></div></div>' + (dimOk(e) ? '<div class="rs-ltks"><i></i><b></b></div>' : '<div class="rs-lpsp"></div>') + '<span class="rs-4cpw rs-noop">' + svg("u_power") + "</span>");
      c.__lp = paint;
      c.querySelector(".rs-4cpw").addEventListener("click", () => rsToggle(c, e, i));
      const ks = c.querySelector(".rs-ltks");
      if (ks) rsDim(c, e, i, { axis: "x", tapSets: true, zone: ks, area: () => ks });
      barBox.appendChild(c);
    };
    box.appendChild(barBox);
    // lights of this room that have no place on the photo: a tap switches them
    const pills = [];
    if (rest.length) {
      const more = el("div", "rs-lpmore");
      more.style.width = barBox.style.width;
      rest.forEach((e) => {
        const i = list.indexOf(e);
        const b = txt("div", "rs-lpp", lightLabel(e));
        b.addEventListener("click", () => tap(e, i));
        more.appendChild(b);
        pills.push({ e: e, n: b });
      });
      box.appendChild(more);
    }
    let painting = false;
    function paint() {
      if (painting) return;
      painting = true;
      let a = 0;
      layers.forEach((L) => {
        const v = lvlOf(L.e);
        L.n.style.opacity = String(Math.round(v * 100) / 100);
        if (L.amb) a = Math.max(a, v * L.amb);
        if (L.glow) {
          const t = toneOf(L.e);
          if (t) L.n.style.setProperty("--lc", t.join(","));
          else L.n.style.removeProperty("--lc");
        }
      });
      if (amb) amb.style.opacity = String(Math.round(a * 32) / 100);
      spots.forEach((s) => {
        s.n.classList.toggle("on", lvlOf(s.e) > 0);
        s.n.classList.toggle("sel", s.i === selLight);
      });
      pills.forEach((s) => s.n.classList.toggle("on", lvlOf(s.e) > 0));
      // the bar follows the light picked (a tap on the photo, or the knob's light)
      const i = list[selLight] ? selLight : 0;
      const c = barBox.firstChild;
      if (!dragging && (!c || c.__i !== i)) bar(i);
      if (barBox.firstChild) rsPaintOne(barBox.firstChild);
      painting = false;
    }
    st.__paint = paint;
    main.appendChild(box);
  }
  function rsToggle(c, e, i) {
    selLight = i;
    patch(e, { on: !get(e).on });
    send("toggle", { entity: e });
    rsPaintOne(c);
    const dm = pages.lights && pages.lights.el.querySelector(".rs-ltdm");
    if (dm) rsPaintDial(dm, ents.lights || []);
  }
  // touch on a light: a tap switches it (or, with tapSets, sets the level where
  // tapped); sliding along `axis` dims it, measured against area(); a swipe the
  // other way is left to the page so long lists still scroll
  function rsDim(c, e, i, o) {
    if (!dimOk(e)) {
      c.addEventListener("click", (ev) => {
        if (ev.target.closest && ev.target.closest(".rs-noop")) return;
        if (ev.target.closest && ev.target.closest(".rs-lthit")) return; // its own handler
        if (rsJustSel(c)) return;
        rsToggle(c, e, i);
      });
      return;
    }
    const zone = o.zone || c;
    let x0 = 0;
    let y0 = 0;
    let moved = false;
    let live = false;
    const val = (ev) => {
      const r = o.area().getBoundingClientRect();
      return clamp(o.axis === "y" ? 1 - (ev.clientY - r.top) / r.height : (ev.clientX - r.left) / r.width, 0, 1);
    };
    const set = (v, commit) => {
      patch(e, { on: v > 0.02, brightness: Math.max(0.01, v) });
      rsPaintOne(c);
      if (commit) send("dim", { entity: e, v: v > 0.02 ? v : 0 });
    };
    zone.addEventListener("pointerdown", (ev) => {
      if (ev.target.closest && ev.target.closest(".rs-lthit,.rs-noop")) return;
      selLight = i;
      x0 = ev.clientX;
      y0 = ev.clientY;
      moved = false;
      live = true;
      c.__pid = ev.pointerId;
      zone.onpointermove = (m) => {
        if (!moved) {
          const dx = Math.abs(m.clientX - x0);
          const dy = Math.abs(m.clientY - y0);
          if (dx < 6 && dy < 6) return;
          if (o.axis === "y" ? dx > dy : dy > dx) {
            zone.onpointermove = null; // the page scrolls instead
            live = false;
            return;
          }
          moved = true;
          dragging = true;
          window.__arClaimGesture = true;
          try {
            zone.setPointerCapture(c.__pid);
          } catch (x) {
            /* ignore */
          }
        }
        set(val(m), false);
      };
    });
    const end = (ev) => {
      zone.onpointermove = null;
      if (moved) {
        moved = false;
        live = false;
        dragging = false;
        window.__arClaimGesture = false;
        set(val(ev), true);
        return;
      }
      if (!live || ev.type !== "pointerup") return;
      live = false;
      if (ev.target.closest && ev.target.closest(".rs-lthit,.rs-noop")) return;
      if (rsJustSel(c)) return; // first tap: highlight only
      if (o.tapSets) set(val(ev), true);
      else rsToggle(c, e, i);
    };
    zone.addEventListener("pointerup", end);
    zone.addEventListener("pointercancel", end);
  }
  // Tap to select (Device Setup > Dashboard, or the panel's own Settings > Display):
  // the light the knob controls gets a highlight ring in every Residence layout
  function selModeNow() {
    const m = RX && RX.selectMode ? RX.selectMode() : "";
    if (m) return m;
    // Residence 2 (NSPanel Pro / HDL S57: no knob to pick a light for): one tap switches,
    // unless "dimmable" is set in the setup or the customer picks a mode in Settings
    if (root.classList.contains("rs2-on") && cfg.selectMode !== "dimmable") return "off";
    return cfg.selectMode === "off" || cfg.selectMode === "dimmable" ? cfg.selectMode : "full";
  }
  function selShows(c) {
    if (c.classList.contains("rs-ltdr")) return true; // the Dial's list is a picker
    const m = selModeNow();
    return m === "full" || (m === "dimmable" && dimOk(c.__e));
  }
  function rsMarkSel() {
    const pg = pages.lights && pages.lights.el;
    if (!pg) return;
    Array.prototype.forEach.call(pg.querySelectorAll(".rs-li"), (x) => x.classList.toggle("sel", x.__i === selLight && selShows(x)));
  }
  function rsItem(cls, e, i, html) {
    const c = el("div", cls + " rs-li" + (dimOk(e) ? "" : " sw"), html);
    c.addEventListener("pointerdown", () => {
      c.__wasSel = c.classList.contains("sel"); // was it highlighted before this touch?
      selLight = i;
      rsMarkSel();
    });
    const nm = c.querySelector(".rs-ltnm");
    if (nm) nm.textContent = lightLabel(e);
    c.__e = e;
    c.__i = i;
    c.__4c = cls === "rs-4crow";
    const hit = c.querySelector(".rs-lthit");
    if (hit) hit.addEventListener("click", () => !rsJustSel(c) && rsToggle(c, e, i));
    return c;
  }
  // Tap to select: a first tap on a light that can be highlighted only highlights
  // it (the knob then dims it); a tap on the highlighted light switches it. With
  // "Dimmable lights only", on/off lights still switch on the first tap. The
  // Dial's list is a picker and always just picks.
  function rsJustSel(c) {
    return !c.__wasSel && selShows(c) && !c.classList.contains("rs-ltdr");
  }
  function rsFader(e, i, W, H) {
    const c = rsItem("rs-ltcol", e, i, lightScene(lightIconOf(e), 170, H - 96, FLAT) + '<div class="rs-lthit"></div>' + (dimOk(e) ? '<div class="rs-ltrail"><i></i><b></b></div>' : "") + '<div class="rs-ltpc"></div><div class="rs-ltnm"></div>');
    const rail = c.querySelector(".rs-ltrail");
    if (rail) rsDim(c, e, i, { axis: "y", tapSets: true, area: () => rail });
    else rsDim(c, e, i, {});
    return c;
  }
  // grid cells: 3 across (2 on a square panel), 2 rows a screen, more scroll down
  const cellSize = (W, H, n) => {
    const cols = root.classList.contains("tall") ? 2 : 3;
    const rows = root.classList.contains("tall") ? 3 : 2;
    return [Math.floor((W - 14 * (cols - 1)) / cols) - 1, Math.floor((H - 14 * (rows - 1)) / rows), cols, n];
  };
  function rsTile(e, i, W, H, n) {
    const s = cellSize(W, H, n);
    const c = rsItem("rs-lttile", e, i, lightScene(lightIconOf(e), s[0], s[1], FLAT) + '<i class="rs-ltlvl"></i><i class="rs-ltgl"></i><div class="rs-ltnm"></div><div class="rs-ltpc"></div>');
    c.style.width = s[0] + "px";
    c.style.height = s[1] + "px";
    if (i % s[2] !== s[2] - 1) c.style.marginRight = "14px";
    c.style.marginBottom = "14px";
    rsDim(c, e, i, { axis: "y", area: () => c });
    return c;
  }
  function rsBubble(e, i, W, H, n) {
    const s = cellSize(W, H, n);
    const d = Math.max(90, Math.min(s[0] - 20, s[1] - 58));
    const b = d - 28;
    const r = d / 2 - 6;
    const c = rsItem("rs-ltbub", e, i, '<div class="rs-ltbw" style="width:' + d + "px;height:" + d + 'px"><svg class="rs-ltrg" viewBox="0 0 ' + d + " " + d + '"><circle cx="' + d / 2 + '" cy="' + d / 2 + '" r="' + r + '" fill="none" stroke="rgba(255,255,255,.12)" stroke-width="5"/><circle class="rs-ltarc" cx="' + d / 2 + '" cy="' + d / 2 + '" r="' + r + '" fill="none" stroke="#ffd79a" stroke-width="5" stroke-linecap="round" stroke-dasharray="0 999" transform="rotate(-90 ' + d / 2 + " " + d / 2 + ')"/></svg><div class="rs-ltball" style="width:' + b + "px;height:" + b + 'px">' + lightScene(lightIconOf(e), b, b, FLAT) + '<i class="rs-ltgl"></i></div></div><div class="rs-ltnm"></div><div class="rs-ltpc"></div>');
    c.__circ = 2 * Math.PI * r;
    c.style.width = s[0] + "px";
    c.style.height = s[1] + "px";
    rsDim(c, e, i, { axis: "y", area: () => c.firstChild });
    return c;
  }
  function rsKeyRow(e, i) {
    const dim = dimOk(e);
    const c = rsItem("rs-ltkey", e, i, lightScene(lightIconOf(e), 54, 62, FLAT) + '<div class="rs-ltnm"></div>' + (dim ? '<div class="rs-ltks"><i></i><b></b></div>' : '<div class="rs-ltsp"></div>') + '<div class="rs-ltpc"></div><div class="rs-ltkb rs-noop"><span class="of">OFF</span><span class="on">ON</span></div>');
    const sw = (on) => {
      selLight = i;
      if (!!get(e).on === on) return;
      const b = typeof get(e).brightness === "number" && get(e).brightness > 0.02 ? get(e).brightness : 1;
      patch(e, on ? { on: true, brightness: b } : { on: false });
      send("dim", { entity: e, v: on ? b : 0 });
      rsPaintOne(c);
    };
    c.querySelector(".of").addEventListener("click", () => sw(false));
    c.querySelector(".on").addEventListener("click", () => sw(true));
    const ks = c.querySelector(".rs-ltks");
    if (ks) rsDim(c, e, i, { axis: "x", tapSets: true, zone: ks, area: () => ks });
    return c;
  }
  function rsGCard(e, i, W, H, n) {
    const s = cellSize(W, H, n);
    const dim = dimOk(e);
    const c = rsItem("rs-ltgc", e, i, '<div class="rs-ltlw rs-lthit">' + lightScene(lightIconOf(e), Math.min(120, Math.round(s[0] * 0.42)), s[1], FLAT) + '</div><div class="rs-ltgt"><div class="rs-ltnm"></div><div class="rs-ltpc"></div>' + (dim ? '<div class="rs-ltgs"><i></i></div>' : "") + '</div><span class="rs-lttg rs-noop"></span>');
    c.style.width = s[0] + "px";
    c.style.height = s[1] + "px";
    if (i % s[2] !== s[2] - 1) c.style.marginRight = "14px";
    c.style.marginBottom = "14px";
    c.querySelector(".rs-lttg").addEventListener("click", () => rsToggle(c, e, i));
    const gs = c.querySelector(".rs-ltgs");
    if (gs) rsDim(c, e, i, { axis: "x", tapSets: true, zone: gs, area: () => gs });
    return c;
  }
  // Pills: a capsule per light that fills with the light's colour to its level;
  // slide along it to dim, tap to switch, the lamp switches too
  const twoCol = (W) => (root.classList.contains("tall") ? W - 4 : Math.floor((W - 18) / 2) - 2);
  function rsPill(e, i, W) {
    const c = rsItem("rs-ltpill", e, i, '<i class="rs-ltfill"></i><div class="rs-ltpi rs-lthit">' + lightScene(lightIconOf(e), 54, 62, FLAT) + '</div><div class="rs-ltpt"><div class="rs-ltnm"></div><div class="rs-ltpc"></div></div>');
    c.style.width = twoCol(W) + "px";
    rsDim(c, e, i, { axis: "x", area: () => c });
    return c;
  }
  // Wall plates: a glass wall plate per light, its key lit by an LED line;
  // tap the key to switch, slide up / down on it to dim
  function rsPlate(e, i, W, H, n) {
    const s = cellSize(W, H, n);
    const k = Math.max(96, Math.min(s[0] - 40, s[1] - 50));
    const c = rsItem("rs-ltplate", e, i, '<div class="rs-ltpl" style="width:' + k + "px;height:" + k + 'px"><div class="rs-ltky"><i class="rs-ltled"></i><div class="rs-ltnm"></div></div><div class="rs-ltbar"><i></i></div><b class="rs-ltsc"></b><b class="rs-ltsc b"></b></div><div class="rs-ltpc"></div>');
    c.style.width = s[0] + "px";
    c.style.height = s[1] + "px";
    if (i % s[2] !== s[2] - 1) c.style.marginRight = "14px";
    c.style.marginBottom = "14px";
    rsDim(c, e, i, { axis: "y", area: () => c.firstChild });
    return c;
  }
  // Minimal: big type, the level in thin numerals and a hairline that fills;
  // slide along the row to dim, tap to switch
  function rsMin(e, i, W) {
    const c = rsItem("rs-ltmin", e, i, '<div class="rs-ltnm"></div><div class="rs-ltpc"></div><div class="rs-ltln"><i></i>' + (dimOk(e) ? "<b></b>" : "") + "</div>");
    c.style.width = twoCol(W) + "px";
    rsDim(c, e, i, { axis: "x", area: () => c });
    return c;
  }
  // Minimal tall (Residence 2 only, NSPanel Pro / HDL S57): a full-width row per
  // light that fills to its level in the light's own colour, its dot glowing in
  // it; tap to switch, slide along the row to dim. The rows share the height, so
  // the page stays still (no scrolling) for a normal room.
  const TYPE_NAME = { lamp: "Pendant", edison: "Filament", downlight: "Downlight", bulb: "Bulb / strip" };
  function rsTall(e, i, W, H, n) {
    const c = rsItem("rs-lttall", e, i, '<i class="rs-ltfill"></i><span class="rs-lttd"></span><div class="rs-lttx"><div class="rs-ltnm"></div><div class="rs-ltsub"></div></div><div class="rs-ltpc"></div>');
    const gap = 24;
    c.style.height = Math.max(120, Math.min(190, Math.floor((H - gap * (n - 1)) / Math.max(n, 1)))) + "px";
    const s = get(e);
    const k = typeof s.kelvin === "number" && s.kelvin > 0 ? s.kelvin : TONES[RX && RX.lightTone ? RX.lightTone(e) : "warm"];
    c.querySelector(".rs-ltsub").textContent = (k ? Math.round(k / 100) * 100 + "K · " : "") + (TYPE_NAME[lightIconOf(e)] || "Light");
    rsDim(c, e, i, { axis: "x", area: () => c });
    return c;
  }
  // dial: the room's lights on the left (tap = pick, the switch = on / off);
  // the picked one gets the big dial with its lamp shining in the middle
  function rsDial(main, list, W, H) {
    const lw = Math.min(320, Math.round(W * 0.42));
    const side = el("div", "rs-ltdl");
    side.style.width = lw + "px";
    list.forEach((e, i) => {
      const r = rsItem("rs-ltdr", e, i, lightScene(lightIconOf(e), 50, 60, FLAT) + '<div class="rs-ltnm"></div><div class="rs-ltpc"></div><span class="rs-lttg"></span>');
      r.addEventListener("click", (ev) => {
        if (ev.target.closest && ev.target.closest(".rs-lttg")) return rsToggle(r, e, i);
        selLight = i;
        rsLightsPaint(main.parentNode.parentNode);
      });
      side.appendChild(r);
    });
    main.appendChild(side);
    const D = Math.max(220, Math.min(H - 20, W - lw - 130));
    const R = D / 2 - 22;
    const L = 2 * Math.PI * R * 0.75;
    const box = el("div", "rs-ltdm");
    box.innerHTML = '<div class="rs-ltring" style="width:' + D + "px;height:" + D + 'px"><svg viewBox="0 0 ' + D + " " + D + '"><circle cx="' + D / 2 + '" cy="' + D / 2 + '" r="' + R + '" fill="none" stroke="rgba(255,255,255,.1)" stroke-width="20" stroke-linecap="round" stroke-dasharray="' + L + " 9999" + '" transform="rotate(135 ' + D / 2 + " " + D / 2 + ')"/><circle class="rs-ltarc" cx="' + D / 2 + '" cy="' + D / 2 + '" r="' + R + '" fill="none" stroke="#ffcf8a" stroke-width="20" stroke-linecap="round" stroke-dasharray="0 9999" transform="rotate(135 ' + D / 2 + " " + D / 2 + ')"/><circle class="rs-ltknob" r="14" fill="#fff"/></svg><div class="rs-ltdw rs-lthit"></div><div class="rs-ltpc"></div><div class="rs-ltnm"></div></div><div class="rs-ltpm"><span class="up">+</span><span class="dn">−</span></div>';
    box.__D = D;
    box.__R = R;
    box.__L = L;
    main.appendChild(box);
    const ring = box.firstChild;
    const cur = () => list[selLight] || list[0];
    const setV = (v, commit) => {
      const e = cur();
      if (!e) return;
      patch(e, { on: v > 0.02, brightness: Math.max(0.01, v) });
      rsPaintDial(box, list);
      const row = side.children[list.indexOf(e)];
      if (row) rsPaintOne(row);
      if (commit) send("dim", { entity: e, v: v > 0.02 ? v : 0 });
    };
    const ang = (ev) => {
      const r = ring.getBoundingClientRect();
      let a = (Math.atan2(ev.clientY - (r.top + r.height / 2), ev.clientX - (r.left + r.width / 2)) * 180) / Math.PI - 135;
      while (a < 0) a += 360;
      if (a > 270) a = a > 315 ? 0 : 270;
      return a / 270;
    };
    ring.addEventListener("pointerdown", (ev) => {
      if (ev.target.closest && ev.target.closest(".rs-lthit")) return;
      const e = cur();
      if (!e || !dimOk(e)) return;
      dragging = true;
      window.__arClaimGesture = true;
      try {
        ring.setPointerCapture(ev.pointerId);
      } catch (x) {
        /* ignore */
      }
      setV(ang(ev), false);
      ring.onpointermove = (m) => setV(ang(m), false);
    });
    const end = (ev) => {
      if (!ring.onpointermove) return;
      ring.onpointermove = null;
      dragging = false;
      window.__arClaimGesture = false;
      setV(ang(ev), true);
    };
    ring.addEventListener("pointerup", end);
    ring.addEventListener("pointercancel", end);
    box.querySelector(".rs-ltdw").addEventListener("click", () => {
      const e = cur();
      if (!e) return;
      patch(e, { on: !get(e).on });
      send("toggle", { entity: e });
      rsPaintDial(box, list);
      const row = side.children[list.indexOf(e)];
      if (row) rsPaintOne(row);
    });
    const step = (d) => {
      const e = cur();
      if (!e || !dimOk(e)) return;
      setV(clamp(Math.round((lvlOf(e) + d) * 10) / 10, 0, 1), true);
    };
    box.querySelector(".up").addEventListener("click", () => step(0.1));
    box.querySelector(".dn").addEventListener("click", () => step(-0.1));
  }
  function rsPaintDial(box, list) {
    const e = list[selLight] || list[0];
    if (!e) return;
    const v = lvlOf(e);
    const on = v > 0;
    const D = box.__D;
    const R = box.__R;
    const f = on ? v : 0;
    box.classList.toggle("off", !on);
    box.querySelector(".rs-ltarc").setAttribute("stroke-dasharray", (box.__L * f).toFixed(1) + " 9999");
    const a = ((135 + 270 * f) * Math.PI) / 180;
    const k = box.querySelector(".rs-ltknob");
    k.setAttribute("cx", (D / 2 + R * Math.cos(a)).toFixed(1));
    k.setAttribute("cy", (D / 2 + R * Math.sin(a)).toFixed(1));
    k.style.display = dimOk(e) ? "" : "none";
    const w = box.querySelector(".rs-ltdw");
    if (w.__e !== e) {
      w.__e = e;
      const s = Math.round(D * 0.5);
      w.style.width = s + "px";
      w.style.height = Math.round(s * 0.98) + "px";
      w.style.marginLeft = -s / 2 + "px";
      w.innerHTML = lightScene(lightIconOf(e), s, Math.round(s * 0.98), FLAT);
    }
    paintScene(w, on, v, toneOf(e));
    box.style.setProperty("--lc", w.style.getPropertyValue("--lc"));
    box.querySelector(".rs-ltpc").textContent = on ? (dimOk(e) ? Math.round(v * 100) + "%" : "On") : "Off";
    box.querySelector(".rs-ltnm").textContent = lightLabel(e);
  }
  function rsPaintOne(c) {
    const e = c.__e;
    const v = lvlOf(e);
    const on = v > 0;
    c.classList.toggle("off", !on);
    c.classList.toggle("sel", c.__i === selLight && selShows(c));
    paintScene(c, on, v, toneOf(e));
    const pc = c.querySelector(".rs-ltpc");
    if (pc) pc.textContent = on ? (dimOk(e) ? (c.__4c ? "On · " : "") + Math.round(v * 100) + "%" : "On") : "Off";
    const h = (on ? v * 100 : 0) + "%";
    const rail = c.querySelector(".rs-ltrail");
    if (rail) {
      rail.firstChild.style.height = h;
      rail.lastChild.style.bottom = h;
    }
    const lvl = c.querySelector(".rs-ltlvl");
    if (lvl) lvl.style.height = dimOk(e) ? h : on ? "100%" : "0%";
    const arc = c.querySelector(".rs-ltarc");
    if (arc && c.__circ) arc.setAttribute("stroke-dasharray", (c.__circ * (on ? (dimOk(e) ? v : 1) : 0)).toFixed(1) + " 999");
    const ks = c.querySelector(".rs-ltks");
    if (ks) {
      ks.firstChild.style.width = h;
      ks.lastChild.style.left = h;
    }
    const gs = c.querySelector(".rs-ltgs");
    if (gs) gs.firstChild.style.width = Math.max(10, on ? v * 100 : 0) + "%";
    const full = dimOk(e) ? h : on ? "100%" : "0%";
    const fill = c.querySelector(".rs-ltfill");
    if (fill) fill.style.width = full;
    const bar = c.querySelector(".rs-ltbar");
    if (bar) bar.firstChild.style.height = full;
    const ln = c.querySelector(".rs-ltln");
    if (ln) {
      ln.firstChild.style.width = full;
      if (ln.lastChild !== ln.firstChild) ln.lastChild.style.left = full;
    }
    c.style.setProperty("--lv", on ? String(Math.max(0.15, v)) : "0");
    if (c.__lp) c.__lp(); // Live Photo: its bar moved, so the photo follows
  }
  function rsLightsPaint(p) {
    const ph = p.querySelector(".rs-lp");
    if (ph && ph.__paint) return ph.__paint();
    Array.prototype.forEach.call(p.querySelectorAll(".rs-ltcol,.rs-lttile,.rs-ltbub,.rs-ltkey,.rs-ltgc,.rs-ltdr,.rs-4crow,.rs-ltpill,.rs-ltplate,.rs-ltmin,.rs-lttall"), rsPaintOne);
    const dm = p.querySelector(".rs-ltdm");
    if (dm) rsPaintDial(dm, ents.lights || []);
  }

  // utilities: pool pump, borehole, irrigation, geyser… tap a card to switch it
  // the section the switch is in (Device Setup > Utilities) decides first; then the
  // shown name; the entity id last (it often names the relay box: switch.garage_relay_2)
  const U_SEC_ICON = { pool: "u_pump", irrigation: "u_sprinkler", geyser: "u_flame" };
  const utilGuess = (s) => {
    const n = String(s || "").toLowerCase().replace(/_/g, " ");
    if (/irrigat|sprinkl|garden|zone|lawn/.test(n)) return "u_sprinkler";
    if (/pump|pool|borehole|pond|fountain|filter/.test(n)) return "u_pump";
    if (/geyser|boiler|heat|towel|underfloor/.test(n)) return "u_flame";
    if (/gate|garage|door/.test(n)) return "u_gate";
    if (/fence/.test(n)) return "u_fence";
    if (/water|tank|valve/.test(n)) return "u_drop";
    return "";
  };
  const utilIcon = (e) => {
    const gm = cfg.utilGroups && typeof cfg.utilGroups === "object" ? cfg.utilGroups : {};
    return U_SEC_ICON[gm[e]] || utilGuess(nameOf(e)) || utilGuess(e) || "u_power";
  };
  // --- solar: live power flow --------------------------------------------------
  // Built once and then only updated in place (sensors report every few
  // seconds; rebuilding would restart the animation). Only small dots move,
  // with transform animations, at most 3 per line; they pause while the screen
  // sleeps, stop when the page is left, and don't run on the Source 7.
  let uTab = "switches";
  let solarView = null;
  const solarNum = (k) => {
    if (!SOLAR || !SOLAR[k]) return null;
    const s = get(SOLAR[k]);
    const v = parseFloat(s.value);
    if (!isFinite(v)) return null;
    const u = String(s.unit || "").toLowerCase();
    if (k === "soc") return v;
    if (k === "today") return u === "wh" ? v / 1000 : u === "mwh" ? v * 1000 : v; // kWh
    const inv = (k === "grid" && SOLAR.invertGrid) || (k === "battery" && SOLAR.invertBattery) ? -1 : 1;
    return inv * (u === "kw" ? v * 1000 : u === "mw" ? v * 1e6 : v); // W
  };
  const fmtW = (w) => (w == null ? "—" : Math.abs(w) < 1000 ? Math.round(Math.abs(w)) + " W" : (Math.abs(w) / 1000).toFixed(Math.abs(w) < 10000 ? 1 : 0) + " kW");
  // node centres on the 936 x 360 diagram
  const SN = { pv: [140, 60], home: [808, 60], grid: [140, 262], batt: [808, 262], hub: [474, 161] };
  function buildSolar() {
    const v = el("div", "sl-wrap");
    const head = el("div", "el-utabs");
    const back = el("div", "el-tab sl-back", svg("chev") + "<span>Back</span>");
    back.addEventListener("click", () => {
      uTab = "switches";
      pages.utilities.render();
    });
    head.appendChild(back);
    head.appendChild(txt("div", "sl-title", "Solar"));
    head.appendChild(el("span", "sl-live", "<i></i>Live"));
    v.appendChild(head);
    const d = el("div", "sl-diag");
    const lines = {};
    [
      ["pv", "pv"],
      ["home", "home"],
      ["grid", "grid"],
      ["batt", "batt"],
    ].forEach((k) => {
      if (k[0] === "batt" && !SOLAR.battery && !SOLAR.soc) return;
      const a = SN[k[0]];
      const b = SN.hub;
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.sqrt(dx * dx + dy * dy);
      const ln = el("div", "sl-line l-" + k[0], '<div class="sl-run"><i></i></div><div class="sl-run"><i></i></div><div class="sl-run"><i></i></div><b class="sl-arr"></b>');
      ln.style.left = a[0] + "px";
      ln.style.top = a[1] + "px";
      ln.style.width = len + "px";
      ln.style.webkitTransform = ln.style.transform = "rotate(" + Math.atan2(dy, dx) + "rad)";
      d.appendChild(ln);
      lines[k[0]] = ln;
    });
    const node = (k, icon, label) => {
      const n = el("div", "sl-node n-" + k, '<span class="sl-ic">' + svg(icon) + '</span><div class="sl-v"></div><div class="sl-l"></div>');
      n.style.left = SN[k][0] + "px";
      n.style.top = SN[k][1] + "px";
      n.querySelector(".sl-l").textContent = label;
      d.appendChild(n);
      return n;
    };
    const nodes = { pv: node("pv", "s_sun", "Solar"), home: node("home", "home", "Home"), grid: node("grid", "s_grid", "Grid") };
    if (lines.batt) {
      nodes.batt = node("batt", "s_batt", "Battery");
      nodes.batt.querySelector(".sl-ic").appendChild(el("i", "sl-fill"));
    }
    const hub = el("div", "sl-hub", svg("s_inv"));
    hub.style.left = SN.hub[0] + "px";
    hub.style.top = SN.hub[1] + "px";
    d.appendChild(hub);
    v.appendChild(d);
    const foot = el("div", "sl-foot");
    v.appendChild(foot);
    solarView = { el: v, lines, nodes, foot };
    updateSolar();
    return v;
  }
  // one line: dots flowing towards the inverter (in) or away from it (out)
  function flow(ln, w, towardsHub) {
    if (!ln) return;
    const on = w != null && Math.abs(w) >= 20;
    ln.classList.toggle("on", on);
    ln.classList.toggle("rev", on && !towardsHub);
    if (!on) return;
    // faster with more power, in 3 steps (a step change restarts the dots)
    const dur = Math.abs(w) >= 3000 ? 1.2 : Math.abs(w) >= 800 ? 2 : 3;
    if (ln.__dur === dur) return;
    ln.__dur = dur;
    const runs = ln.querySelectorAll(".sl-run");
    for (let i = 0; i < runs.length; i++) {
      runs[i].style.webkitAnimationDuration = runs[i].style.animationDuration = dur + "s";
      runs[i].style.webkitAnimationDelay = runs[i].style.animationDelay = (-dur * i) / runs.length + "s";
    }
  }
  function updateSolar() {
    const V = solarView;
    if (!V) return;
    const pv = Math.max(0, solarNum("pv") || 0);
    const grid = solarNum("grid"); // + buying
    const batt = solarNum("battery"); // + discharging
    let load = solarNum("load");
    if (load == null) load = Math.max(0, pv + (grid || 0) + (batt || 0));
    const soc = solarNum("soc");
    flow(V.lines.pv, pv, true);
    flow(V.lines.home, load, false);
    flow(V.lines.grid, grid, grid != null && grid > 0);
    flow(V.lines.batt, batt, batt != null && batt > 0);
    V.nodes.pv.classList.toggle("on", pv >= 20);
    V.nodes.pv.querySelector(".sl-v").textContent = fmtW(pv);
    V.nodes.home.querySelector(".sl-v").textContent = fmtW(load);
    const gl = grid == null ? "Grid" : Math.abs(grid) < 20 ? "Grid · idle" : grid > 0 ? "Buying from grid" : "Selling to grid";
    V.nodes.grid.querySelector(".sl-v").textContent = fmtW(grid);
    V.nodes.grid.querySelector(".sl-l").textContent = gl;
    V.nodes.grid.classList.toggle("buy", grid != null && grid >= 20);
    V.nodes.grid.classList.toggle("sell", grid != null && grid <= -20);
    if (V.lines.grid) V.lines.grid.classList.toggle("sell", grid != null && grid <= -20);
    if (V.nodes.batt) {
      V.nodes.batt.querySelector(".sl-v").textContent = soc != null ? Math.round(soc) + "%" : fmtW(batt);
      V.nodes.batt.querySelector(".sl-l").textContent = batt == null || Math.abs(batt) < 20 ? "Battery" : (batt > 0 ? "Discharging " : "Charging ") + fmtW(batt);
      const f = V.nodes.batt.querySelector(".sl-fill");
      const lv = soc != null ? Math.max(0, Math.min(100, soc)) : 0;
      f.style.webkitTransform = f.style.transform = "scaleY(" + (lv / 100).toFixed(2) + ")";
      V.nodes.batt.classList.toggle("low", soc != null && soc < 20);
    }
    const today = solarNum("today");
    // what feeds the house: the grid on one side, solar + battery on the other
    let share = null;
    if (load > 0) {
      const fromGrid = grid != null ? Math.max(0, grid) : null;
      const own = fromGrid != null ? load - fromGrid : Math.min(pv, load) + Math.max(0, batt || 0);
      share = Math.round(Math.max(0, Math.min(100, (own / load) * 100)));
    }
    V.foot.textContent = (today != null ? "Today " + today.toFixed(1) + " kWh · " : "") + (share != null ? "Solar + battery " + share + "% · Grid " + (100 - share) + "%" : "");
  }

  if (ents.utilities) {
    const up = mkPage("utilities");
    up.render = function () {
      const p = up.el;
      if (dragging && p.querySelector(".rs-uhub")) return; // a swipe of the groups carousel
      if (uTab === "solar" && SOLAR) {
        if (solarView && solarView.el.parentNode === p) return updateSolar();
        p.innerHTML = "";
        p.appendChild(buildSolar());
        return;
      }
      solarView = null;
      p.innerHTML = "";
      if (SOLAR) {
        const tabs = el("div", "el-utabs");
        [
          ["switches", "Switches"],
          ["solar", "Solar"],
        ].forEach((t) => {
          const b = txt("div", "el-tab" + (uTab === t[0] ? " on" : ""), t[1]);
          b.addEventListener("click", () => {
            uTab = t[0];
            up.render();
          });
          tabs.appendChild(b);
        });
        p.appendChild(tabs);
      }
      if (!ents.utilities.length) {
        p.appendChild(txt("div", "el-libmsg sl-none", "No switches in Utilities yet: tap Solar above."));
        return;
      }
      // Residence, Utilities design "3D slider": Pool / Irrigation / Geysers as big 3D icons first (residence.js)
      if (RX && RX.utilHub) {
        const uTap = (e) => {
          const turnOn = !get(e).on;
          patch(e, { on: turnOn, since: Date.now() / 1000 });
          send("toggle", { entity: e });
          up.render();
          toast(nameOf(e) + (turnOn ? " on" : " off"));
        };
        if (RX.utilHub(p, ents.utilities, uTap, () => up.render(), !!SOLAR)) return;
      }
      if (RX && RX.utilCards) {
        // Residence: realistic tiles (residence.js); the switching is the same
        const tile = (RX.utilView || RX.utilCards)(ents.utilities, (e) => {
          const turnOn = !get(e).on;
          patch(e, { on: turnOn, since: Date.now() / 1000 });
          send("toggle", { entity: e });
          up.render();
          toast(nameOf(e) + (turnOn ? " on" : " off"));
        });
        if (SOLAR) tile.classList.add("tabbed");
        p.appendChild(tile);
        return;
      }
      const g = el("div", "el-cards top el-utils" + (SOLAR ? " tabbed" : ""));
      ents.utilities.forEach((e) => {
        const s = get(e);
        const c = el("div", "el-glass el-util" + (s.on ? " on" : ""), '<span class="el-uic">' + svg(utilIcon(e)) + '</span><div class="el-nm"></div><div class="el-pc"></div><span class="el-usw"><i></i></span>');
        c.querySelector(".el-nm").textContent = nameOf(e);
        c.querySelector(".el-pc").textContent = s.on ? "Running" + (s.since ? " · " + ago(s.since).replace(" ago", "") : "") : "Off";
        c.addEventListener("click", () => {
          const turnOn = !get(e).on;
          patch(e, { on: turnOn, since: Date.now() / 1000 });
          send("toggle", { entity: e });
          up.render();
          toast(nameOf(e) + (turnOn ? " on" : " off"));
        });
        g.appendChild(c);
      });
      p.appendChild(g);
    };
  }

  // shades
  let selShade = 0;
  if (ents.shades) {
    const sp = mkPage("shades");
    sp.render = function () {
      if (dragging) return;
      const p = sp.el;
      p.innerHTML = "";
      const g = el("div", "el-cards top");
      ents.shades.forEach((e, i) => g.appendChild(levelCard(e, i, "cover")));
      p.appendChild(g);
    };
  }

  // a cover gets a slider when it can go to a position; open/close-only covers,
  // or all of them with "Curtains & shades as switches", get an open/close switch
  const coverSlides = (e) => e.split(".")[0] === "cover" && get(e).setpos !== false && !cfg.coverSwitch;
  function levelOf(e, kind) {
    const s = get(e);
    if (kind === "cover") return e.split(".")[0] === "cover" && typeof s.pos === "number" ? s.pos / 100 : s.on ? 1 : 0;
    if (!s.on) return 0;
    return typeof s.brightness === "number" ? s.brightness : 1;
  }

  const CONE_SVG = '<svg class="el-lcone" viewBox="0 0 220 170" aria-hidden="true"><defs><linearGradient id="elCone" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff6de" stop-opacity=".95"/><stop offset=".45" stop-color="#ffe6b8" stop-opacity=".45"/><stop offset="1" stop-color="#ffdca8" stop-opacity="0"/></linearGradient><filter id="elConeBlur" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="7"/></filter></defs><path d="M94 2H126L214 170H6Z" fill="url(#elCone)" filter="url(#elConeBlur)"/><ellipse cx="110" cy="6" rx="26" ry="7" fill="#fff8e6" opacity=".85" filter="url(#elConeBlur)"/></svg>';
  // light card icon (Device Setup > Elegant): "lamp" = pendant lamp with a light
  // cone (default), "bulb" = the round bulb that glows with the dimmer
  // "edison" = filament bulb on a cord, "downlight" = recessed ceiling light
  const LIGHT_ICON = ["bulb", "edison", "downlight"].indexOf(cfg.lightIcon) >= 0 ? cfg.lightIcon : "lamp";
  // knob: how much one click dims a light (Device Setup, Dashboard: 2.5 / 5 / 7.5 / 10 %)
  const KNOB_DIM = [2.5, 7.5, 10].indexOf(Number(cfg.knobDim)) >= 0 ? Number(cfg.knobDim) / 100 : 0.05;
  // knob: how far one click moves a curtain (Device Setup, Dashboard: 2 / 3 / 4 / 5 %).
  // Always exactly this much per click: no speed-up on a fast spin, which used
  // to turn one click into 10 or 15 %.
  const KNOB_SHADE = [2, 3, 4].indexOf(Number(cfg.knobShade)) >= 0 ? Number(cfg.knobShade) / 100 : 0.05;
  const LAMP_SVG = '<svg class="el-lamp" viewBox="0 0 46 60" aria-hidden="true"><defs><linearGradient id="elBrass" x1="0" x2="1"><stop offset="0" stop-color="#b8892e"/><stop offset=".45" stop-color="#f4d27c"/><stop offset="1" stop-color="#a87a24"/></linearGradient><linearGradient id="elShade" x1="0" x2="1"><stop offset="0" stop-color="#9da1a6"/><stop offset=".35" stop-color="#f6f6f3"/><stop offset=".6" stop-color="#dfe1e3"/><stop offset="1" stop-color="#8f9399"/></linearGradient></defs><line x1="23" y1="0" x2="23" y2="21" stroke="#e7e4dd" stroke-width="2"/><path d="M19 20h8l2 10H17z" fill="url(#elBrass)"/><rect x="19.5" y="30" width="7" height="3" rx="1" fill="#d6d8db"/><path d="M10 45c0-7 5-12 13-12s13 5 13 12l2 4H8z" fill="url(#elShade)"/><ellipse class="el-lrim" cx="23" cy="49" rx="15" ry="2.6" fill="#fff6dc"/></svg>';
  // filament bulb: cord, brass cap, clear glass; the filament runs from a dull
  // ember at 5 % to warm white at 100 %, with a halo around the glass
  const EDISON_SVG = '<svg class="el-lamp" viewBox="0 0 46 74" aria-hidden="true"><defs><radialGradient id="elHalo"><stop offset="0" stop-color="#ffe2a8" stop-opacity=".95"/><stop offset=".45" stop-color="#ffc469" stop-opacity=".35"/><stop offset="1" stop-color="#ffb347" stop-opacity="0"/></radialGradient><linearGradient id="elCap" x1="0" x2="1"><stop offset="0" stop-color="#8a6a2a"/><stop offset=".45" stop-color="#e9c977"/><stop offset="1" stop-color="#7d5f22"/></linearGradient></defs><circle class="el-halo" cx="23" cy="50" r="23" fill="url(#elHalo)" opacity="0"/><line x1="23" y1="0" x2="23" y2="15" stroke="#26231f" stroke-width="2.4"/><rect x="17" y="14" width="12" height="4" rx="1.2" fill="#2e2b27"/><path d="M18 18h10v9H18z" fill="url(#elCap)"/><path d="M18 20.5h10M18 23h10M18 25.5h10" stroke="#6b5220" stroke-width=".7"/><path class="el-glassb" d="M18.5 27C18.5 33 10 37.5 10 50c0 9.5 6 17 13 17s13-7.5 13-17c0-12.5-8.5-17-8.5-23z" fill="rgba(255,255,255,.07)" stroke="rgba(255,255,255,.38)" stroke-width=".8"/><path d="M21.5 28.5l-2.5 15M24.5 28.5l2.5 15" stroke="#9a948a" stroke-width=".6"/><path class="el-fil" d="M19 44q1 9 2 0q1 9 2 0q1 9 2 0q1 9 2 0" fill="none" stroke="#5a4636" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/><path d="M14 45c0-5 2.5-9 5-11" fill="none" stroke="#fff" stroke-opacity=".35" stroke-width="1.2" stroke-linecap="round"/></svg>';
  // downlight: a recessed ceiling light set into the card's top edge, a narrow
  // beam and a pool of light below
  const DOWN_SVG = '<svg class="el-lamp" viewBox="0 0 46 16" aria-hidden="true"><defs><linearGradient id="elTrim" x1="0" x2="1"><stop offset="0" stop-color="#8f9399"/><stop offset=".4" stop-color="#f3f3f0"/><stop offset="1" stop-color="#9da1a6"/></linearGradient></defs><ellipse cx="23" cy="5" rx="20" ry="6" fill="url(#elTrim)"/><ellipse cx="23" cy="5.5" rx="14" ry="4" fill="#2f3237"/><ellipse class="el-lens" cx="23" cy="6" rx="10" ry="2.8" fill="#fff8e6" opacity=".15"/></svg>';
  const DOWN_CONE_SVG = '<svg class="el-lcone" viewBox="0 0 220 170" aria-hidden="true"><defs><linearGradient id="elBeam" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff6de" stop-opacity=".9"/><stop offset=".6" stop-color="#ffe6b8" stop-opacity=".3"/><stop offset="1" stop-color="#ffdca8" stop-opacity=".05"/></linearGradient><radialGradient id="elPool"><stop offset="0" stop-color="#ffe9c2" stop-opacity=".55"/><stop offset="1" stop-color="#ffe0b0" stop-opacity="0"/></radialGradient><filter id="elBeamBlur" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="6"/></filter></defs><path d="M98 2H122L178 160H42Z" fill="url(#elBeam)" filter="url(#elBeamBlur)"/><ellipse cx="110" cy="158" rx="78" ry="12" fill="url(#elPool)"/></svg>';
  // a bare bulb lights the whole card softly (no beam edges)
  const WASH_SVG = '<svg class="el-lcone" viewBox="0 0 220 170" aria-hidden="true"><defs><radialGradient id="elWash" cx="50%" cy="34%" r="50%"><stop offset="0" stop-color="#ffd59a" stop-opacity=".55"/><stop offset=".5" stop-color="#ffc77e" stop-opacity=".18"/><stop offset="1" stop-color="#ffc070" stop-opacity="0"/></radialGradient></defs><rect width="220" height="170" fill="url(#elWash)"/></svg>';
  // Residence can draw each light its own way ("Match each light"); every other style uses LIGHT_ICON
  const lightIconOf = (e) => (RX ? RX.lightType(e) : LIGHT_ICON);
  const lightArt = (LI) => (LI === "edison" ? WASH_SVG + EDISON_SVG : LI === "downlight" ? DOWN_CONE_SVG + DOWN_SVG : CONE_SVG + LAMP_SVG);
  const mixHex = (a, b, t) => {
    const p = (h, i) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
    return "rgb(" + [0, 1, 2].map((i) => Math.round(p(a, i) + (p(b, i) - p(a, i)) * t)).join(",") + ")";
  };
  function levelCard(e, i, kind) {
    const s = get(e);
    const dom = e.split(".")[0];
    // shades: a cover with a position slides, the others get an open/close
    // switch; a switch in the shades list is plain on/off
    const dimmable = kind === "cover" ? coverSlides(e) : dom === "light" && s.dim !== false;
    const cvSwitch = kind === "cover" && dom === "cover" && !dimmable;
    // Device Setup > Dashboard > Tap to select: "full" (first tap selects, the
    // knob then controls it), "dimmable" (only dimmable cards select; on/off
    // ones switch at once) or "off" (no highlight: every tap switches at once)
    const selMode = selModeNow();
    const instant = selMode === "off" || (selMode === "dimmable" && !dimmable);
    const sel = !instant && (kind === "cover" ? selShade === i : selLight === i);
    const LI = kind === "cover" ? LIGHT_ICON : lightIconOf(e);
    const c = el("div", "el-glass el-card" + (levelOf(e, kind) > 0 ? " on" : "") + (sel ? " sel" : "") + (kind === "cover" ? " cover" : LI === "bulb" ? " bulb" : " lamp " + LI));
    // lights: a pendant lamp hanging from the card's top edge (its light cone and
    // shade rim glow with the brightness), or the round bulb. Shades keep their icon.
    const icon = kind === "cover" ? svg("shades") : LI === "bulb" ? '<i class="el-bglow"></i>' + svg("lights") : lightArt(LI);
    c.innerHTML = '<div class="el-row"><span class="el-bulb">' + icon + '</span><div class="el-meta"><div class="el-nm"></div><div class="el-pc"></div></div></div>' + (dimmable ? '<div class="el-slider"><div class="el-fill"></div><div class="el-line"></div></div>' : cvSwitch ? '<div class="el-cvsw"><span class="el-usw"><i></i></span></div>' : "");
    c.querySelector(".el-nm").textContent = whole && kind !== "cover" && lrName(e) ? nameOf(e) + " · " + lrName(e) : nameOf(e);
    if (RX && kind === "cover") RX.decorateCover(c, e);
    paintCard(c, e, kind);
    const toggle = () => {
      const now = levelOf(e, kind) > 0;
      if (kind === "cover") patch(e, { on: !now, pos: now ? 0 : 100 });
      else patch(e, { on: !now });
      send("toggle", { entity: e });
      paintCard(c, e, kind);
    };
    // first tap selects the card (the knob then controls it); a light that is
    // already selected switches on / off when tapped anywhere on its card
    let wasSel = false;
    c.addEventListener("pointerdown", () => {
      wasSel = c.classList.contains("sel");
      if (kind === "cover") selShade = i;
      else selLight = i;
      Array.prototype.forEach.call(c.parentNode.children, (x, n) => x.classList.toggle("sel", n === i && !instant));
    });
    c.addEventListener("click", (ev) => {
      if (instant) {
        // no selecting: a tap anywhere (but the slider) switches it straight away
        if (ev.target.closest && ev.target.closest(".el-slider")) return;
        if (kind === "cover" && dimmable) return;
        toggle();
        return;
      }
      if ((kind === "cover" && !cvSwitch) || !wasSel) return;
      if (ev.target.closest && (ev.target.closest(".el-slider") || ev.target.closest(".el-bulb"))) return;
      toggle();
    });
    c.querySelector(".el-bulb").addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggle();
    });
    const cvs = c.querySelector(".el-cvsw");
    if (cvs)
      cvs.addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggle();
      });
    const sl = c.querySelector(".el-slider");
    if (sl) {
      let startV = 0;
      const set = (ev, commit) => {
        const r = sl.getBoundingClientRect();
        const v = clamp((ev.clientX - r.left) / r.width, 0, 1);
        if (kind === "cover") patch(e, { pos: Math.round(v * 100), on: v > 0 });
        else patch(e, { on: v > 0.02, brightness: Math.max(0.01, v) });
        paintCard(c, e, kind);
        if (commit) {
          if (kind === "cover") send("position", { entity: e, v: v, dir: v > startV ? 1 : v < startV ? -1 : 0 });
          else send("dim", { entity: e, v: v > 0.02 ? v : 0 });
        }
      };
      sl.addEventListener("pointerdown", (ev) => {
        ev.stopPropagation();
        dragging = true;
        try {
          sl.setPointerCapture(ev.pointerId);
        } catch (x) {
          /* ignore */
        }
        window.__arClaimGesture = true;
        startV = levelOf(e, kind);
        set(ev, false);
        sl.onpointermove = (m) => set(m, false);
      });
      const end = (ev) => {
        if (!dragging) return;
        dragging = false;
        window.__arClaimGesture = false;
        sl.onpointermove = null;
        set(ev, true);
      };
      sl.addEventListener("pointerup", end);
      sl.addEventListener("pointercancel", end);
    }
    return c;
  }

  function paintCard(c, e, kind) {
    const v = levelOf(e, kind);
    const LI = kind === "cover" ? LIGHT_ICON : lightIconOf(e);
    c.classList.toggle("on", v > 0);
    const pc = c.querySelector(".el-pc");
    if (kind === "cover" && e.split(".")[0] === "cover") pc.textContent = v > 0 ? (coverSlides(e) ? Math.round(v * 100) + "% open" : "Open") : "Closed";
    else pc.textContent = v > 0 ? (c.querySelector(".el-slider") ? Math.round(v * 100) + "%" : "On") : "Off";
    if (kind !== "cover" && LI === "bulb") {
      // the bulb glows with the dimmer: faint at 5 %, full at 100 %
      const lv = Math.max(0, Math.min(1, v));
      const g = c.querySelector(".el-bglow");
      if (g) g.style.opacity = v > 0 ? String(0.18 + 0.82 * lv) : "0";
      const bulb = c.querySelector(".el-bulb");
      if (bulb) bulb.style.boxShadow = v > 0 && !LITE ? "0 0 " + Math.round(6 + 30 * lv) + "px rgba(242,184,102," + (0.12 + 0.5 * lv).toFixed(2) + ")" : "";
      c.classList.toggle("lo", v > 0 && v < 0.45);
    } else if (kind !== "cover") {
      // the lamp's light follows the dimmer: a faint glow at 5 %, a full cone at 100 %
      const lv = Math.max(0, Math.min(1, v));
      const cone = c.querySelector(".el-lcone");
      if (cone) cone.style.opacity = v > 0 ? (0.12 + 0.88 * lv).toFixed(2) : "0";
      const rim = c.querySelector(".el-lrim");
      if (rim) rim.style.opacity = v > 0 ? (0.45 + 0.55 * lv).toFixed(2) : "0.12";
      const lamp = c.querySelector(".el-lamp");
      if (lamp) lamp.style.filter = v > 0 && !LITE && !GSAFE ? "drop-shadow(0 4px " + Math.round(4 + 10 * lv) + "px rgba(255,236,190," + (0.25 + 0.6 * lv).toFixed(2) + "))" : "";
      if (LI === "edison") {
        // softer wash under a bare bulb; the filament itself carries the dimming
        if (cone) cone.style.opacity = v > 0 ? (0.1 + 0.9 * lv).toFixed(2) : "0";
        const halo = c.querySelector(".el-halo");
        if (halo) halo.style.opacity = v > 0 ? (0.15 + 0.85 * lv).toFixed(2) : "0";
        const fil = c.querySelector(".el-fil");
        if (fil) {
          fil.style.stroke = v > 0 ? (lv < 0.5 ? mixHex("#a8481a", "#ffb547", lv / 0.5) : mixHex("#ffb547", "#fff3d6", (lv - 0.5) / 0.5)) : "#5a4636";
          fil.style.strokeWidth = String(v > 0 ? 1.1 + 0.6 * lv : 1.1);
        }
        const gl = c.querySelector(".el-glassb");
        if (gl) gl.style.fill = v > 0 ? "rgba(255,196,120," + (0.1 + 0.3 * lv).toFixed(2) + ")" : "rgba(255,255,255,.07)";
        if (lamp) lamp.style.filter = v > 0 && !LITE && !GSAFE ? "drop-shadow(0 0 " + Math.round(3 + 9 * lv) + "px rgba(255,190,100," + (0.3 + 0.6 * lv).toFixed(2) + "))" : "";
      } else if (LI === "downlight") {
        const lens = c.querySelector(".el-lens");
        if (lens) lens.style.opacity = v > 0 ? (0.55 + 0.45 * lv).toFixed(2) : "0.15";
        if (lamp) lamp.style.filter = v > 0 && !LITE && !GSAFE ? "drop-shadow(0 2px " + Math.round(3 + 8 * lv) + "px rgba(255,236,190," + (0.3 + 0.6 * lv).toFixed(2) + "))" : "";
      }
    }
    const f = c.querySelector(".el-fill");
    if (f) {
      f.style.width = v * 100 + "%";
      c.querySelector(".el-line").style.left = Math.max(4, v * 100) + "%";
    }
    if (RX && kind === "cover") RX.paintCover(c, e, v);
  }

  // climate
  let climIdx = 0;
  // a room's Comfort list can also hold fans / heaters that are only a switch:
  // the aircons get the dial, the switches an on / off row under the modes
  const climOnly = () => (ents.climate || []).filter((x) => x.split(".")[0] === "climate");
  const climFans = () => (ents.climate || []).filter((x) => x.split(".")[0] !== "climate");
  function fanRows(box, cp, gap) {
    const FN = climFans();
    if (!FN.length) return;
    const l = txt("div", "el-lbl", "Fans");
    if (gap) l.style.marginTop = "14px";
    box.appendChild(l);
    FN.forEach((x) => {
      const on = !!get(x).on;
      const b = el("div", "el-mode", svg("fan") + "<span></span>");
      b.lastChild.textContent = nameOf(x);
      const sw = el("div", "el-sw" + (on ? " on" : ""));
      sw.style.marginLeft = "auto";
      sw.setAttribute("role", "switch");
      sw.setAttribute("aria-checked", on ? "true" : "false");
      b.appendChild(sw);
      b.addEventListener("click", () => {
        patch(x, { on: !on });
        send("toggle", { entity: x });
        cp.render();
      });
      box.appendChild(b);
    });
  }
  if (ents.climate) {
    const cp = mkPage("climate");
    cp.render = function () {
      const CL = climOnly();
      const p = cp.el;
      p.innerHTML = "";
      if (!CL.length) {
        const only = el("div", "el-climate");
        const fb = el("div", "el-glass el-modes");
        fb.style.gridColumn = "1/-1";
        fanRows(fb, cp, false);
        only.appendChild(fb);
        p.appendChild(only);
        return;
      }
      const e = CL[climIdx] || CL[0];
      const s = get(e);
      if (CL.length > 1) {
        const bar = el("div", "el-subbar");
        CL.forEach((x, i) => {
          const t = txt("div", "el-tab" + (i === climIdx ? " on" : ""), nameOf(x));
          t.addEventListener("click", () => {
            climIdx = i;
            cp.render();
          });
          bar.appendChild(t);
        });
        p.appendChild(bar);
      }
      const wrap = el("div", "el-climate" + (CL.length > 1 ? " tabs" : ""));
      const box = el("div", "el-glass el-dialbox");
      const down = el("div", "el-round", svg("minus"));
      const up = el("div", "el-round", svg("plus"));
      const dial = el("div", "el-dial", '<canvas width="560" height="560"></canvas><div class="el-read"><div class="el-set"></div><div class="el-now"></div></div>');
      box.appendChild(down);
      box.appendChild(dial);
      box.appendChild(up);
      wrap.appendChild(box);
      const modes = el("div", "el-glass el-modes");
      modes.appendChild(txt("div", "el-lbl", "Mode"));
      (s.modes && s.modes.length ? s.modes : ["off"]).forEach((m) => {
        const b = el("div", "el-mode" + (s.value === m ? " on" : ""), svg(MODE_ICON[m] || "auto") + "<span></span>");
        b.lastChild.textContent = MODE_NAME[m] || cap(m);
        b.addEventListener("click", () => {
          patch(e, { value: m, on: m !== "off" });
          send("hvac", { entity: e, mode: m });
          cp.render();
        });
        modes.appendChild(b);
      });
      fanRows(modes, cp, true);
      wrap.appendChild(modes);
      p.appendChild(wrap);
      drawDial(dial, s);
      const step = typeof s.step === "number" ? s.step : 0.5;
      down.addEventListener("click", () => climBy(e, -step));
      up.addEventListener("click", () => climBy(e, step));
    };
  }
  function climBy(e, d) {
    const s = get(e);
    if (typeof s.temp !== "number") return;
    const t = clamp(Math.round((s.temp + d) * 10) / 10, typeof s.min === "number" ? s.min : 7, typeof s.max === "number" ? s.max : 35);
    patch(e, { temp: t });
    send("temp", { entity: e, v: t });
    pages.climate.render();
  }
  function drawDial(dial, s) {
    const cv = dial.querySelector("canvas");
    const x = cv.getContext("2d");
    const C = 280, R = 236, a0 = Math.PI * 0.75, a1 = Math.PI * 2.25;
    const mn = typeof s.min === "number" ? s.min : 16;
    const mx = typeof s.max === "number" ? s.max : 30;
    const t = typeof s.temp === "number" ? s.temp : null;
    x.clearRect(0, 0, 560, 560);
    x.lineCap = "round";
    x.lineWidth = 24;
    x.strokeStyle = "rgba(255,255,255,.10)";
    x.beginPath();
    x.arc(C, C, R, a0, a1);
    x.stroke();
    if (t != null) {
      const a = a0 + (a1 - a0) * clamp((t - mn) / (mx - mn || 1), 0, 1);
      x.strokeStyle = s.value === "heat" ? "#f0a050" : s.value === "off" ? "rgba(255,255,255,.28)" : "#7cc4e8";
      x.beginPath();
      x.arc(C, C, R, a0, a);
      x.stroke();
      x.fillStyle = "#fff";
      x.beginPath();
      x.arc(C + Math.cos(a) * R, C + Math.sin(a) * R, 17, 0, Math.PI * 2);
      x.fill();
    }
    for (let i = 0; i <= 28; i++) {
      const q = a0 + ((a1 - a0) * i) / 28, big = i % 4 === 0;
      x.lineWidth = big ? 4 : 2;
      x.strokeStyle = "rgba(255,255,255," + (big ? 0.35 : 0.18) + ")";
      x.beginPath();
      x.moveTo(C + Math.cos(q) * (R - 32), C + Math.sin(q) * (R - 32));
      x.lineTo(C + Math.cos(q) * (R - (big ? 50 : 42)), C + Math.sin(q) * (R - (big ? 50 : 42)));
      x.stroke();
    }
    dial.querySelector(".el-set").innerHTML = t == null ? "—" : fmtT(t) + "<sup>°</sup>";
    dial.querySelector(".el-now").textContent = (typeof s.cur === "number" ? "Room " + fmtT(s.cur) + "°" : "") + (s.action ? " · " + cap(s.action) : "");
  }

  // music: Music Assistant (speakers, playlists, radio, grouping) ---------------
  let maTarget = null;
  let libTab = "fav";
  let libOpen = null; // {item, tracks, err}: an open playlist / album
  function playItem(pl, it, tr) {
    const q = maQueue(pl);
    const args = { queue_id: q, media: it.uri };
    if (tr) args.start_item = tr.uri;
    ma.cmd("player_queues/play_media", args)
      .catch(() => (tr ? ma.cmd("player_queues/play_media", { queue_id: q, media: tr.uri }) : Promise.reject(new Error("failed"))))
      .then(
        () => toast("Playing " + (tr ? tr.name : it.name) + " on " + maName(pl)),
        (e) => toast("Music Assistant: " + (e && e.message ? e.message : "couldn't play that")),
      );
  }
  function loadTracks(o) {
    const it = o.item;
    const args = { item_id: String(it.item_id), provider_instance_id_or_domain: it.provider || "library" };
    let q;
    if (it.media_type === "artist")
      // an artist's best-known songs; older Music Assistant only has artist_tracks
      q = ma
        .cmd("music/artists/top_tracks", Object.assign({ limit: 50 }, args))
        .catch(() => ma.cmd("music/artists/artist_tracks", args))
        .then((r) => (Array.isArray(r) ? r : (r && r.items) || []).slice(0, 100));
    else q = ma.cmd(it.media_type === "album" ? "music/albums/album_tracks" : "music/playlists/playlist_tracks", it.media_type === "album" ? args : Object.assign({ limit: 300 }, args));
    q.then(
      (r) => {
        o.tracks = Array.isArray(r) ? r : (r && r.items) || [];
        if (libOpen === o && current === "music") pages.music.render();
      },
      (e) => {
        o.err = (e && e.message) || "couldn't load the songs";
        if (libOpen === o && current === "music") pages.music.render();
      },
    );
  }
  // play a list of songs from song i (artist songs, search results)
  function playTracks(pl, list, i) {
    const uris = list.slice(i, i + 50).map((t) => t.uri).filter(Boolean);
    if (!uris.length) return;
    ma.cmd("player_queues/play_media", { queue_id: maQueue(pl), media: uris }).then(
      () => toast("Playing " + (list[i].name || "song") + " on " + maName(pl)),
      (e) => toast("Music Assistant: " + (e && e.message ? e.message : "couldn't play that")),
    );
  }
  function openItem(it) {
    libOpen = { item: it, tracks: null, err: null };
    loadTracks(libOpen);
    pages.music.render();
  }

  // --- search (Spotify through Music Assistant), with the panel's own keyboard
  const srch = { q: "", res: null, busy: false, err: null, kb: true, num: false, n: 0 };
  function doSearch() {
    const q = srch.q.trim();
    if (!q) return;
    srch.kb = false;
    srch.busy = true;
    srch.err = null;
    srch.res = null;
    const n = ++srch.n;
    const base = { search_query: q, media_types: ["track", "artist", "album", "playlist"], limit: 12 };
    const empty = (r) => !r || !["tracks", "artists", "albums", "playlists"].some((k) => r[k] && r[k].length);
    // Spotify first; if this Music Assistant has no "providers" option or no
    // Spotify, search everything it has instead
    ma.cmd("music/search", Object.assign({ providers: ["spotify"] }, base))
      .then((r) => (empty(r) ? ma.cmd("music/search", base) : r), () => ma.cmd("music/search", base))
      .then(
        (r) => {
          if (n !== srch.n) return;
          srch.busy = false;
          srch.res = r || {};
          if (current === "music") pages.music.render();
        },
        (e) => {
          if (n !== srch.n) return;
          srch.busy = false;
          srch.err = (e && e.message) || "search failed";
          if (current === "music") pages.music.render();
        },
      );
    pages.music.render();
  }
  function keyboard(st, goFn) {
    st = st || srch;
    goFn = goFn || doSearch;
    const kb = el("div", "el-kb");
    const rows = st.num
      ? ["1234567890", "-/:;()&@\"'", ".,?!#%+="]
      : ["qwertyuiop", "asdfghjkl", "zxcvbnm"];
    const press = (fn) => (ev) => {
      // pointerdown, not click: Music Assistant updates re-draw the page often
      ev.preventDefault();
      fn();
      pages.music.render();
    };
    rows.forEach((r, ri) => {
      const row = el("div", "el-kbr");
      if (ri === 2) {
        const sh = txt("div", "el-key wide", st.num ? "ABC" : "123");
        sh.addEventListener("pointerdown", press(() => (st.num = !st.num)));
        row.appendChild(sh);
      }
      r.split("").forEach((ch) => {
        const k = txt("div", "el-key", ch);
        k.addEventListener("pointerdown", press(() => (st.q += ch)));
        row.appendChild(k);
      });
      if (ri === 2) {
        const bs = el("div", "el-key wide", svg("backsp"));
        bs.addEventListener("pointerdown", press(() => (st.q = st.q.slice(0, -1))));
        row.appendChild(bs);
      }
      kb.appendChild(row);
    });
    const last = el("div", "el-kbr");
    const spc = txt("div", "el-key space", "space");
    spc.addEventListener("pointerdown", press(() => (st.q += " ")));
    last.appendChild(spc);
    const go = el("div", "el-key go", svg("search") + "<span>Search</span>");
    go.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      goFn();
    });
    last.appendChild(go);
    kb.appendChild(last);
    return kb;
  }
  function searchPanel(pl, media) {
    const box = el("div", "el-glass el-srch");
    const bar = el("div", "el-sbar" + (srch.kb ? " on" : ""), svg("search") + '<div class="el-sq"></div>');
    const sq = bar.querySelector(".el-sq");
    if (srch.q) sq.textContent = srch.q;
    else sq.appendChild(txt("span", "el-sph", "Search Spotify: songs, artists, albums"));
    if (srch.kb) sq.appendChild(el("i", "el-caret"));
    bar.addEventListener("pointerdown", (ev) => {
      if (ev.target.closest && ev.target.closest(".el-sx")) return;
      srch.kb = true;
      pages.music.render();
    });
    if (srch.q) {
      const x = txt("div", "el-sx", "×");
      x.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        srch.q = "";
        srch.res = null;
        srch.kb = true;
        pages.music.render();
      });
      bar.appendChild(x);
    }
    box.appendChild(bar);
    if (srch.kb) {
      box.appendChild(keyboard());
      return box;
    }
    const out = el("div", "el-sres");
    const msg = (t) => out.appendChild(txt("div", "el-libmsg", t));
    if (srch.busy) msg("Searching…");
    else if (srch.err) msg("Music Assistant: " + srch.err);
    else if (srch.res) {
      const r = srch.res;
      const head = (t) => out.appendChild(txt("div", "el-sh", t));
      const tracks = r.tracks || [];
      if (tracks.length) {
        head("Songs");
        tracks.forEach((tr, i) => {
          const playing = picked(tr.uri) || (media && ((media.uri && media.uri === tr.uri) || (media.title && media.title === tr.name)));
          const row = el("div", "el-trkr" + (playing ? " on" : ""));
          const a = el("div", "el-sart");
          const iu = imgOf(tr) || (tr.album && imgOf(tr.album));
          if (iu) a.appendChild(artImg(iu));
          row.appendChild(a);
          const tt = el("div", "el-trkm");
          tt.appendChild(txt("b", "", tr.name || "Song"));
          tt.appendChild(txt("small", "", (tr.artists || []).map((x) => x && x.name).filter(Boolean).join(", ") + (tr.album && tr.album.name ? " · " + tr.album.name : "")));
          row.appendChild(tt);
          row.appendChild(txt("span", "el-trkd", mmss(tr.duration)));
          row.addEventListener("click", () => {
            pickRow(row, out, tr.uri);
            playTracks(pl, tracks, i);
          });
          out.appendChild(row);
        });
      }
      const tiles = (label, list, kind) => {
        if (!list || !list.length) return;
        head(label);
        const g = el("div", "el-sgrid");
        list.forEach((it) => {
          const b = el("div", "el-li" + (kind === "Artist" ? " artist" : ""));
          const a = el("div", "el-lia");
          const iu = imgOf(it);
          if (iu) a.appendChild(artImg(iu));
          b.appendChild(a);
          const t = el("div", "el-lit");
          t.appendChild(txt("div", "el-lin", it.name));
          const by = (it.artists || []).map((x) => x && x.name).filter(Boolean)[0];
          t.appendChild(txt("div", "el-lis", kind + (by && kind !== "Artist" ? " · " + by : "")));
          b.appendChild(t);
          b.addEventListener("click", () => openItem(it));
          g.appendChild(b);
        });
        out.appendChild(g);
      };
      tiles("Artists", r.artists, "Artist");
      tiles("Albums", r.albums, "Album");
      tiles("Playlists", r.playlists, "Playlist");
      if (!out.children.length) msg("Nothing found for “" + srch.q.trim() + "”.");
    }
    box.appendChild(out);
    return box;
  }

  const mmss = (s) => (s > 0 ? Math.floor(s / 60) + ":" + ("0" + Math.floor(s % 60)).slice(-2) : "");
  function trackList(pl, media) {
    const o = libOpen;
    const box = el("div", "el-glass el-trk");
    const head = el("div", "el-trkh");
    const back = el("div", "el-trkb", svg("chev"));
    back.addEventListener("click", () => {
      libOpen = null;
      pages.music.render();
    });
    head.appendChild(back);
    const ti = el("div", "el-trkt");
    ti.appendChild(txt("b", "", o.item.name));
    const kind = o.item.media_type === "album" ? "Album" : o.item.media_type === "artist" ? "Artist" : "Playlist";
    ti.appendChild(txt("small", "", o.tracks ? kind + " · " + o.tracks.length + (o.tracks.length === 1 ? " song" : " songs") : kind));
    head.appendChild(ti);
    const all = el("div", "el-gbtn el-playall", svg("play") + "<span>Play all</span>");
    all.addEventListener("click", () => playItem(pl, o.item, null));
    head.appendChild(all);
    box.appendChild(head);
    if (o.err) box.appendChild(txt("div", "el-libmsg", "Music Assistant: " + o.err));
    else if (!o.tracks) box.appendChild(txt("div", "el-libmsg", "Loading songs…"));
    else if (!o.tracks.length) box.appendChild(txt("div", "el-libmsg", "No songs in this " + (o.item.media_type === "album" ? "album" : "playlist") + "."));
    else
      o.tracks.forEach((tr, i) => {
        const playing = picked(tr.uri) || (media && ((media.uri && media.uri === tr.uri) || (media.title && media.title === tr.name)));
        const r = el("div", "el-trkr" + (playing ? " on" : ""));
        r.appendChild(txt("span", "el-trkn", playing ? "▶" : String(i + 1)));
        const tt = el("div", "el-trkm");
        tt.appendChild(txt("b", "", tr.name || "Track"));
        const ar = (tr.artists || []).map((a) => a && a.name).filter(Boolean).join(", ");
        tt.appendChild(txt("small", "", ar));
        r.appendChild(tt);
        r.appendChild(txt("span", "el-trkd", mmss(tr.duration)));
        r.addEventListener("click", () => {
          pickRow(r, box, tr.uri);
          const n = r.querySelector(".el-trkn");
          const was = box.querySelectorAll(".el-trkn");
          for (let k = 0; k < was.length; k++) if (was[k].textContent === "▶") was[k].textContent = String(k + 1);
          if (n) n.textContent = "▶";
          if (o.item.media_type === "artist") playTracks(pl, o.tracks, i);
          else playItem(pl, o.item, tr);
        });
        box.appendChild(r);
      });
    return box;
  }
  const libCache = {};
  // the song just tapped lights up at once and stays lit until the player
  // reports it (Spotify / Music Assistant take a few seconds)
  let spPick = { uri: "", t: 0 };
  const picked = (uri) => !!uri && spPick.uri === uri && Date.now() - spPick.t < 10000;
  // What the user last asked to play, kept long enough to survive a speaker
  // wake (spWake can take ~11s before spDirect runs, far longer than the 10s
  // highlight above). Used as the fallback target when nothing is "playing"
  // yet because no Spotify device was active when the song was tapped.
  let spWant = { uri: "", t: 0 };
  const SP_WANT_TTL = 300000; // 5 min
  function pickRow(row, box, uri) {
    spPick = { uri: uri || "", t: Date.now() };
    const was = box.querySelectorAll(".el-trkr.on");
    for (let k = 0; k < was.length; k++) was[k].classList.remove("on");
    row.classList.add("on");
  }
  let libBusy = false;
  const maName = (pl) => (pl && (pl.display_name || pl.name)) || "Speaker";
  const maState = (pl) => (pl && (pl.playback_state || pl.state)) || "idle";
  function maTargetPlayer() {
    const all = ma.list();
    if (!all.length) return null;
    if (!maTarget || !ma.players[maTarget]) {
      const playing = all.filter((x) => maState(x) === "playing" && !x.synced_to)[0];
      maTarget = (playing || all[0]).player_id;
    }
    return ma.players[maTarget];
  }
  function maCmd(cmd, args, okMsg) {
    return ma.cmd(cmd, args).then(
      () => okMsg && toast(okMsg),
      (e) => toast("Music Assistant: " + (e && e.message ? e.message : "failed")),
    );
  }
  // Grouping. Music Assistant only syncs speakers that can play together (same
  // kind, e.g. AirPlay with AirPlay); any other speaker in a group request is
  // skipped with nothing but a line in MA's log. So the panel only offers
  // speakers MA lists in the leader's can_group_with, and checks afterwards
  // that the change really happened.
  const inGroupOf = (pl, x) => (pl.group_members || []).indexOf(x.player_id) >= 0 || x.synced_to === pl.player_id;
  function canLead(pl) {
    const f = pl.supported_features;
    return !Array.isArray(f) || f.indexOf("set_members") >= 0 || f.indexOf("sync") >= 0;
  }
  function canJoin(pl, x) {
    if (!canLead(pl)) return false;
    const c = pl.can_group_with;
    return !Array.isArray(c) || c.indexOf(x.player_id) >= 0 || inGroupOf(pl, x);
  }
  function verifyJoin(leaderId, pids, join) {
    setTimeout(() => {
      const L = ma.players[leaderId];
      if (!L) return;
      const bad = pids.filter((id) => ma.players[id] && inGroupOf(L, ma.players[id]) !== join);
      if (bad.length)
        toast("Music Assistant didn't " + (join ? "add " : "remove ") + bad.map((id) => maName(ma.players[id])).join(", ") + " — see the Music Assistant log");
    }, 5000);
  }
  function maJoinMany(target, pids, join) {
    if (!pids.length) return;
    const args = join ? { target_player: target, player_ids_to_add: pids } : { target_player: target, player_ids_to_remove: pids };
    ma.cmd("players/cmd/set_members", args)
      .catch(() =>
        // older Music Assistant
        join
          ? ma.cmd("players/cmd/group_many", { target_player: target, child_player_ids: pids })
          : Promise.all(pids.map((pid) => ma.cmd("players/cmd/ungroup", { player_id: pid }))),
      )
      .then(
        () => {
          verifyJoin(target, pids, join);
          // a speaker joining the zone starts at the zone's volume
          const L = ma.players[target];
          if (join && L && typeof L.volume_level === "number") matchVolume(pids, L.volume_level);
        },
        (e) => toast("Couldn't change the group: " + (e && e.message ? e.message : "not supported")),
      );
  }
  // Zone volume: every speaker in the zone at the same level (not MA's
  // relative group_volume, which keeps their differences)
  function matchVolume(ids, v) {
    ids.forEach((id) => ma.cmd("players/cmd/volume_set", { player_id: id, volume_level: v }).catch(() => {}));
  }
  function zoneIds(pl) {
    return [pl.player_id].concat(ma.list().filter((x) => x.player_id !== pl.player_id && inGroupOf(pl, x)).map((x) => x.player_id));
  }
  function maJoin(target, pid, join) {
    maJoinMany(target, [pid], join);
  }
  // the queue a speaker plays from: its own, or its leader's when it is grouped
  const maQueue = (pl) => pl.synced_to || pl.player_id;
  function groupSize(pl) {
    return 1 + ma.list().filter((x) => x.player_id !== pl.player_id && inGroupOf(pl, x)).length;
  }

  // Group tab: put other speakers in this speaker's zone, each keeps its own volume
  function groupPanel(pl) {
    const box = el("div", "el-glass el-grp");
    const others = ma.list().filter((x) => x.player_id !== pl.player_id);
    const inG = others.filter((x) => inGroupOf(pl, x));
    const head = el("div", "el-grph");
    const t = el("div", "el-grpt");
    t.innerHTML = "<span>Zone</span><b></b><small></small>";
    t.querySelector("b").textContent = maName(pl);
    t.querySelector("small").textContent = inG.length ? " + " + inG.length + (inG.length === 1 ? " speaker" : " speakers") : " · on its own";
    head.appendChild(t);
    const all = txt("div", "el-gbtn" + (canLead(pl) ? "" : " off"), "Group all");
    all.addEventListener("click", () => {
      if (!canLead(pl)) return toast(maName(pl) + " can't lead a group in Music Assistant");
      const add = others.filter((x) => !inGroupOf(pl, x) && canJoin(pl, x)).map((x) => x.player_id);
      if (!add.length) return toast(others.some((x) => !canJoin(pl, x)) ? "No other speaker can sync with " + maName(pl) : "Every speaker is already in this zone");
      maJoinMany(pl.player_id, add, true);
      toast("All speakers join " + maName(pl));
    });
    const none = txt("div", "el-gbtn" + (inG.length ? "" : " off"), "Ungroup");
    none.addEventListener("click", () => {
      if (!inG.length) return;
      maJoinMany(pl.player_id, inG.map((x) => x.player_id), false);
      toast(maName(pl) + " plays on its own");
    });
    head.appendChild(all);
    head.appendChild(none);
    box.appendChild(head);
    if (!others.length) box.appendChild(txt("div", "el-libmsg", "Only one speaker in Music Assistant."));
    others.forEach((x) => {
      const on = inGroupOf(pl, x);
      const ok = canJoin(pl, x);
      const r = el("div", "el-grpr" + (on ? " in" : "") + (ok ? "" : " na"), svg("speaker") + '<div class="el-grpn"><span></span><small></small></div>');
      r.querySelector("span").textContent = maName(x);
      const lead = x.synced_to && ma.players[x.synced_to];
      const xm = x.current_media || {};
      r.querySelector("small").textContent = on
        ? "In this zone"
        : !ok
          ? "Can't sync with " + maName(pl)
          : lead
          ? "In " + maName(lead) + "'s zone"
          : maState(x) === "playing"
            ? "Playing" + (xm.title ? " · " + xm.title : "")
            : "Not playing";
      if (on) {
        // its own volume inside the zone
        const gv = el("div", "el-gvol", '<div class="el-fill"></div>');
        const pc = txt("div", "el-gvp", "");
        const hk = "M" + x.player_id;
        const hx = holds[hk];
        const lv = (hx && Date.now() < hx.until ? hx.v : typeof x.volume_level === "number" ? x.volume_level : 0) / 100;
        gv.firstChild.style.width = lv * 100 + "%";
        pc.textContent = Math.round(lv * 100) + "%";
        const setG = (ev, commit) => {
          const b = gv.getBoundingClientRect();
          const v = clamp((ev.clientX - b.left) / b.width, 0, 1);
          gv.firstChild.style.width = v * 100 + "%";
          pc.textContent = Math.round(v * 100) + "%";
          if (commit) {
            hold(hk, Math.round(v * 100));
            maCmd("players/cmd/volume_set", { player_id: x.player_id, volume_level: Math.round(v * 100) });
          }
        };
        gv.addEventListener("pointerdown", (ev) => {
          ev.stopPropagation();
          dragging = true;
          window.__arClaimGesture = true;
          try {
            gv.setPointerCapture(ev.pointerId);
          } catch (e) {
            /* ignore */
          }
          setG(ev, false);
          gv.onpointermove = (m) => setG(m, false);
        });
        const endG = (ev) => {
          if (!dragging) return;
          dragging = false;
          window.__arClaimGesture = false;
          gv.onpointermove = null;
          setG(ev, true);
        };
        gv.addEventListener("pointerup", endG);
        gv.addEventListener("pointercancel", endG);
        gv.addEventListener("click", (ev) => ev.stopPropagation());
        r.appendChild(gv);
        r.appendChild(pc);
      } else r.appendChild(el("div", "el-gsp"));
      const sw = el("div", "el-sw" + (on ? " on" : ""));
      sw.setAttribute("role", "switch");
      sw.setAttribute("aria-checked", on ? "true" : "false");
      r.appendChild(sw);
      // tap the row (anywhere but the volume) to add or remove the speaker
      r.addEventListener("click", () => {
        if (!ok) return toast(maName(x) + " can't play in sync with " + maName(pl) + " (a different kind of speaker)");
        maJoin(pl.player_id, x.player_id, !on);
        toast(on ? maName(x) + " leaves the zone" : maName(x) + " joins " + maName(pl));
      });
      box.appendChild(r);
    });
    return box;
  }

  function libLoad(tab) {
    if (libCache[tab] || libBusy) return;
    libBusy = true;
    const q =
      tab === "fav"
        ? Promise.all([
            ma.cmd("music/playlists/library_items", { favorite: true, limit: 60 }).catch(() => []),
            ma.cmd("music/radios/library_items", { favorite: true, limit: 60 }).catch(() => []),
            ma.cmd("music/albums/library_items", { favorite: true, limit: 60 }).catch(() => []),
          ]).then((r) => (r[0] || []).concat(r[1] || [], r[2] || []))
        : tab === "artists"
          ? ma
              .cmd("music/artists/library_items", { limit: 400 })
              .catch(() => [])
              .then((r) => (Array.isArray(r) ? r : (r && r.items) || []).slice().sort((x, y) => String(x.name).localeCompare(String(y.name))))
          : ma.cmd(tab === "radio" ? "music/radios/library_items" : "music/playlists/library_items", { limit: 120 }).catch(() => []);
    q.then((items) => {
      libCache[tab] = items || [];
      libBusy = false;
      if (current === "music") pages.music.render();
    });
  }
  // Artwork is kept between redraws: a redraw re-uses the picture instead of
  // loading and decoding it again (the Source 10 struggled with that).
  const artCache = {};
  const artOrder = [];
  let artGen = 0; // bumped once per music redraw
  function artImg(url, slot) {
    const k = (slot || "") + "|" + url;
    let im = artCache[k];
    if (im && im._gen !== artGen) {
      im._gen = artGen;
      return im; // the same picture, moved into the new page
    }
    // new, or the same URL a second time in this redraw: a fresh element
    const fresh = el("img");
    fresh.decoding = "async";
    fresh._gen = artGen;
    fresh.onerror = () => {
      fresh.remove();
      if (artCache[k] === fresh) delete artCache[k];
    };
    fresh.src = url;
    if (!im) {
      artCache[k] = fresh;
      artOrder.push(k);
      if (artOrder.length > 120) delete artCache[artOrder.shift()];
    }
    return fresh;
  }
  function imgOf(it) {
    let u = null;
    if (it.image) u = it.image.path || it.image;
    else if (it.metadata && it.metadata.images && it.metadata.images[0]) u = it.metadata.images[0].path;
    return typeof u === "string" ? ma.imageUrl(u) : null;
  }
  function renderMA(p) {
    artGen++;
    p.innerHTML = "";
    if (ma.status !== "ready") {
      p.appendChild(txt("div", "el-empty", ma.status === "error" ? "Music Assistant: " + (ma.error || "can't connect") : "Connecting to Music Assistant…"));
      return;
    }
    const pl = maTargetPlayer();
    if (!pl) {
      p.appendChild(txt("div", "el-empty", "No speakers found in Music Assistant."));
      return;
    }
    const media = pl.current_media || {};
    const st = maState(pl);
    const wrap = el("div", "el-mam");
    // now playing
    const np = el("div", "el-glass el-np");
    const sw0 = spSwitch();
    if (sw0) np.appendChild(sw0);
    const art = el("div", "el-art");
    const au = ma.imageUrl(media.image_url);
    if (au) art.appendChild(artImg(au, "np"));
    np.appendChild(art);
    np.appendChild(txt("div", "el-tt", media.title || (st === "idle" ? "Pick something to play" : maName(pl))));
    np.appendChild(txt("div", "el-ar", [media.artist, media.album].filter(Boolean).join(" · ") || "on " + maName(pl)));
    const ctl = el("div", "el-ctl");
    const prev = el("div", "el-round", svg("prev"));
    const play = el("div", "el-round el-play", svg(st === "playing" ? "pause" : "play"));
    const next = el("div", "el-round", svg("next"));
    prev.addEventListener("click", () => maCmd("players/cmd/previous", { player_id: pl.player_id }));
    next.addEventListener("click", () => maCmd("players/cmd/next", { player_id: pl.player_id }));
    play.addEventListener("click", () => maCmd(st === "playing" ? "players/cmd/pause" : "players/cmd/play", { player_id: pl.player_id }));
    ctl.appendChild(prev);
    ctl.appendChild(play);
    ctl.appendChild(next);
    np.appendChild(ctl);
    wrap.appendChild(np);
    // right: volume, speakers, library
    const right = el("div", "el-mright");
    const gsz = groupSize(pl);
    const vol = el("div", "el-glass el-vol" + (gsz > 1 ? " grp" : ""), svg("vol") + (gsz > 1 ? '<span class="el-voll">Zone · ' + gsz + "</span>" : "") + '<div class="el-slider"><div class="el-fill"></div></div><span class="el-volpc"></span>');
    const hv = holds["M" + pl.player_id];
    const vlev = (hv && Date.now() < hv.until ? hv.v : typeof pl.volume_level === "number" ? pl.volume_level : 0) / 100;
    vol.querySelector(".el-fill").style.width = vlev * 100 + "%";
    vol.querySelector(".el-volpc").textContent = Math.round(vlev * 100) + "%";
    const sl = vol.querySelector(".el-slider");
    const setV = (ev, commit) => {
      const r = sl.getBoundingClientRect();
      const v = clamp((ev.clientX - r.left) / r.width, 0, 1);
      vol.querySelector(".el-fill").style.width = v * 100 + "%";
      vol.querySelector(".el-volpc").textContent = Math.round(v * 100) + "%";
      if (commit) {
        if (gsz > 1) matchVolume(zoneIds(pl), Math.round(v * 100));
        else maCmd("players/cmd/volume_set", { player_id: pl.player_id, volume_level: Math.round(v * 100) });
      }
    };
    sl.addEventListener("pointerdown", (ev) => {
      ev.stopPropagation();
      dragging = true;
      window.__arClaimGesture = true;
      try {
        sl.setPointerCapture(ev.pointerId);
      } catch (x) {
        /* ignore */
      }
      setV(ev, false);
      sl.onpointermove = (m) => setV(m, false);
    });
    const endV = (ev) => {
      if (!dragging) return;
      dragging = false;
      window.__arClaimGesture = false;
      sl.onpointermove = null;
      setV(ev, true);
    };
    sl.addEventListener("pointerup", endV);
    sl.addEventListener("pointercancel", endV);
    volButtons(vol, (v) => {
      vol.querySelector(".el-fill").style.width = v * 100 + "%";
      vol.querySelector(".el-volpc").textContent = Math.round(v * 100) + "%";
      holds["M" + pl.player_id] = { v: Math.round(v * 100), until: Date.now() + 4000 };
      if (gsz > 1) matchVolume(zoneIds(pl), Math.round(v * 100));
      else maCmd("players/cmd/volume_set", { player_id: pl.player_id, volume_level: Math.round(v * 100) });
    });
    right.appendChild(vol);
    // speakers: tap = play here, + = add to this group
    const members = pl.group_members || [];
    const row = el("div", "el-spkrow");
    ma.list()
      .filter((x) => !x.synced_to || x.synced_to === pl.player_id || x.player_id === pl.player_id)
      .forEach((x) => {
        const isT = x.player_id === pl.player_id;
        const inG = !isT && (members.indexOf(x.player_id) >= 0 || x.synced_to === pl.player_id);
        const c = el("div", "el-spkc" + (isT ? " on" : inG ? " grp" : ""), svg("speaker") + '<div class="el-spkt"><span></span><small></small></div>');
        c.querySelector("span").textContent = maName(x);
        c.querySelector("small").textContent = isT ? "Playing on" : inG ? "Joined" : maState(x) === "playing" ? "Playing" : "Tap to switch";
        c.addEventListener("click", () => {
          if (isT) return;
          maTarget = x.player_id;
          pages.music.render();
        });
        if (!isT && (inG || canJoin(pl, x))) {
          const j = txt("div", "el-join" + (inG ? " in" : ""), inG ? "✓" : "+");
          j.addEventListener("click", (ev) => {
            ev.stopPropagation();
            maJoin(pl.player_id, x.player_id, !inG);
            toast(inG ? maName(x) + " removed" : maName(x) + " joins " + maName(pl));
          });
          c.appendChild(j);
        }
        row.appendChild(c);
      });
    // the Group tab has its own speaker list, so the chips make room for it
    if (libTab !== "group" && libTab !== "search") right.appendChild(row);
    // library
    const tabs = el("div", "el-libtabs");
    [
      ["fav", "Favourites"],
      ["playlists", "Playlists"],
      ["artists", "Artists"],
      ["radio", "Radio"],
      ["search", "Search"],
      ["group", "Group"],
    ].forEach((t) => {
      const b = txt("div", "el-tab" + (libTab === t[0] ? " on" : ""), t[1]);
      b.addEventListener("click", () => {
        libTab = t[0];
        libOpen = null;
        pages.music.render();
      });
      tabs.appendChild(b);
    });
    right.appendChild(tabs);
    if (libTab === "group") {
      right.appendChild(groupPanel(pl));
      wrap.appendChild(right);
      p.appendChild(wrap);
      return;
    }
    if (libOpen) {
      right.appendChild(trackList(pl, media));
      wrap.appendChild(right);
      p.appendChild(wrap);
      return;
    }
    if (libTab === "search") {
      right.appendChild(searchPanel(pl, media));
      wrap.appendChild(right);
      p.appendChild(wrap);
      return;
    }
    const lib = el("div", "el-glass el-lib");
    const items = libCache[libTab];
    if (!items) {
      lib.appendChild(txt("div", "el-libmsg", "Loading…"));
      libLoad(libTab);
    } else if (!items.length) lib.appendChild(txt("div", "el-libmsg", libTab === "fav" ? "No favourites yet — star playlists or stations in Music Assistant." : "Nothing here in Music Assistant yet."));
    else
      items.forEach((it) => {
        const b = el("div", "el-li");
        const a = el("div", "el-lia");
        const iu = imgOf(it);
        if (iu) a.appendChild(artImg(iu));
        b.appendChild(a);
        const t = el("div", "el-lit");
        t.appendChild(txt("div", "el-lin", it.name));
        t.appendChild(txt("div", "el-lis", it.media_type === "radio" ? "Radio" : it.media_type === "album" ? "Album" : it.media_type === "artist" ? "Artist" : "Playlist"));
        if (it.media_type === "artist") b.classList.add("artist");
        b.appendChild(t);
        b.addEventListener("click", () => {
          // playlists, albums and artists open to their songs; radio just plays
          if (it.media_type === "playlist" || it.media_type === "album" || it.media_type === "artist") openItem(it);
          else playItem(pl, it, null);
        });
        lib.appendChild(b);
      });
    right.appendChild(lib);
    wrap.appendChild(right);
    p.appendChild(wrap);
  }

  // --- Spotify (through Home Assistant's Spotify integration) ---------------------
  // A second music source next to Music Assistant: Spotify's own speakers
  // (Spotify Connect), playlists, liked songs and search, straight from Spotify.
  function spSwitch() {
    // Music Assistant / Spotify, shown when both are set up
    if (!(maOn && spOn)) return null;
    const sw = el("div", "el-src");
    [
      ["ma", "Music Assistant"],
      ["sp", "Spotify"],
    ].forEach((o) => {
      const b = txt("div", "el-srcb" + (musicSrc === o[0] ? " on" : ""), o[1]);
      b.addEventListener("click", () => {
        if (musicSrc === o[0]) return;
        musicSrc = o[0];
        if (musicSrc === "sp") sp.start();
        else sp.stop();
        pages.music.render();
      });
      sw.appendChild(b);
    });
    return sw;
  }
  const SPOTIFY_APP = "com.spotify.music";
  function openSpotifyApp() {
    if (!native.launchApp(SPOTIFY_APP)) toast(native.appInstalled(SPOTIFY_APP) ? "Couldn't open the Spotify app" : "The Spotify app isn't installed on this panel yet");
  }
  const spImg = (it) => {
    const im = (it && (it.images || (it.album && it.album.images))) || [];
    const pick = im.filter((x) => x && x.url).sort((a, b) => (a.width || 0) - (b.width || 0));
    return (pick.filter((x) => (x.width || 0) >= 160)[0] || pick[pick.length - 1] || {}).url || null;
  };
  const spArtists = (t) => ((t && t.artists) || []).map((a) => a && a.name).filter(Boolean).join(", ");
  function spErr(e, what) {
    const r = e && e.reason;
    if (r === "NO_ACTIVE_DEVICE" || (e && e.status === 404)) return toast("Pick a speaker first (tap one above)");
    if (r === "PREMIUM_REQUIRED") return toast("Spotify needs Premium to play from here");
    toast("Spotify: " + ((e && e.message) || what || "failed"));
  }
  // a Device Setup speaker <-> its Spotify Connect device (same name, roughly)
  const spNorm = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  // Generic words that must NOT be the thing two names are matched on — every
  // brand uses them, so "WiiM Stereo" and "Sonos Stereo" would wrongly match.
  const SP_STOP = { the: 1, speaker: 1, speakers: 1, stereo: 1, amp: 1, amplifier: 1, room: 1, audio: 1, player: 1, sound: 1, soundbar: 1, hifi: 1, home: 1, mini: 1, max: 1, pro: 1, plus: 1, ultra: 1 };
  const spTokens = (str) =>
    String(str || "").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3 && !SP_STOP[t]);
  function spDevFor(x) {
    const n = spNorm(nameOf(x));
    const fn = spNorm((get(x) || {}).name);
    if (!n && !fn) return null;
    // A distinctive word shared between the panel speaker and the Spotify
    // Connect device is enough — so a label like "420 Wim" still finds the
    // WiiM's own "420 WiiM Stereo" via the shared "420", without depending on
    // the full names lining up exactly.
    const pt = spTokens([nameOf(x), (get(x) || {}).name].join(" "));
    return (
      sp.devices.filter((d) => {
        const dn = spNorm(d.name);
        if (!dn) return false;
        if (dn === n || dn === fn) return true;
        if (dn.length > 3 && ((n && (n.indexOf(dn) >= 0 || dn.indexOf(n) >= 0)) || (fn && (fn.indexOf(dn) >= 0 || dn.indexOf(fn) >= 0)))) return true;
        const dt = spTokens(d.name);
        return pt.some((t) => dn.indexOf(t) >= 0) || dt.some((t) => (n && n.indexOf(t) >= 0) || (fn && fn.indexOf(t) >= 0));
      })[0] || null
    );
  }
  let spWaking = null;
  function spWake(x) {
    if (spWaking) return;
    spWaking = x;
    send("spwake", { entity: x, name: nameOf(x) });
    pages.music.render();
    let n = 0;
    const tick = () => {
      if (spWaking !== x) return;
      const d = spDevFor(x);
      if (d) {
        spWaking = null;
        // back in Spotify Connect: play what was asked for there, else move what plays
        const want = spWant.uri && Date.now() - spWant.t < SP_WANT_TTL ? spWant.uri : "";
        const body = !want ? null : /^spotify:track:/.test(want) ? { uris: [want] } : { context_uri: want };
        (body ? sp.play(body, d.id) : sp.transfer(d.id)).then(() => toast("Spotify now plays on " + d.name), (e) => spErr(e));
        return pages.music.render();
      }
      if (++n > 8) return spDirect(x); // ~18 s: SpotifyPlus can take a while to log a speaker back in
      sp.refresh().catch(() => {}).then(() => setTimeout(tick, 2000));
    };
    setTimeout(tick, 1500);
  }
  // still not in Spotify Connect: HA plays the same playlist / song on the
  // speaker through its own integration (Sonos: Spotify link; Google: Spotcast)
  function spDirect(x) {
    const p = sp.player || {};
    // Prefer what is actually playing; otherwise fall back to what the user last
    // asked to play (nothing is "playing" when no Spotify device was active when
    // they tapped the song). This is what breaks the "pick a song first" loop.
    const uri =
      (p.context && p.context.uri) ||
      (p.item && p.item.uri) ||
      (spWant.uri && Date.now() - spWant.t < SP_WANT_TTL ? spWant.uri : "");
    if (!uri) {
      spWaking = null;
      toast("Pick a playlist or song first, then tap " + nameOf(x) + " again");
      return pages.music.render();
    }
    // only Sonos (Spotify link) and Google with Spotcast can be started this way
    const fam = get(x).fam;
    if (fam !== "sonos" && fam !== "cast") {
      spWaking = null;
      toast(nameOf(x) + " is asleep in Spotify. Add SpotifyPlus in Home Assistant so the panel can wake it, or pick it once in the Spotify app");
      return pages.music.render();
    }
    const before = get(x).value + "|" + (get(x).title || "");
    send("spplay", { entity: x, uri: uri });
    if (p.is_playing) sp.cmd("PUT", "/me/player/pause").catch(() => {});
    setTimeout(() => {
      spWaking = null;
      if (get(x).value === "playing" && get(x).value + "|" + (get(x).title || "") !== before) toast("Playing on " + nameOf(x) + " (through the speaker, not Spotify Connect)");
      else toast(nameOf(x) + " couldn't start Spotify. Google speakers need Spotcast in HA; Sonos needs Spotify added in the Sonos app; others: pick it once in the Spotify app");
      pages.music.render();
    }, 7000);
  }
  let spTab = "playlists";
  let spOpen = null; // {kind, item, tracks, albums, err}
  const spLib = {};
  const spSrch = { q: "", res: null, busy: false, err: null, kb: true, num: false, n: 0 };
  function spLoad(tab) {
    if (spLib[tab] || spLib[tab + "_busy"]) return;
    spLib[tab + "_busy"] = true;
    const q = tab === "liked" ? sp.api("GET", "/me/tracks?limit=50").then((r) => ((r && r.items) || []).map((x) => x.track).filter(Boolean)) : sp.api("GET", "/me/playlists?limit=50").then((r) => ((r && r.items) || []).filter(Boolean));
    q.then(
      (items) => {
        spLib[tab] = items;
        spLib[tab + "_busy"] = false;
        if (current === "music") pages.music.render();
      },
      (e) => {
        spLib[tab] = [];
        spLib[tab + "_err"] = (e && e.message) || "couldn't load";
        spLib[tab + "_busy"] = false;
        if (current === "music") pages.music.render();
      },
    );
  }
  function spOpenItem(kind, item) {
    const o = (spOpen = { kind: kind, item: item, tracks: null, albums: null, err: null });
    const done = () => {
      if (spOpen === o && current === "music") pages.music.render();
    };
    let q;
    if (kind === "playlist")
      q = sp.api("GET", "/playlists/" + item.id + "/items?limit=100").then((r) => (o.tracks = ((r && r.items) || []).map((x) => x && (x.item || x.track)).filter((t) => t && t.uri)));
    else if (kind === "album")
      q = sp.api("GET", "/albums/" + item.id + "/tracks?limit=50").then((r) => (o.tracks = ((r && r.items) || []).map((t) => Object.assign({ album: { images: item.images } }, t))));
    else q = sp.api("GET", "/artists/" + item.id + "/albums?include_groups=album,single&limit=20").then((r) => (o.albums = (r && r.items) || []));
    q.then(done, (e) => {
      o.err =
        kind === "playlist" && e && e.status === 403
          ? "Spotify only lists the songs of playlists you own. Play all still plays it."
          : "Spotify: " + ((e && e.message) || "couldn't load");
      done();
    });
    pages.music.render();
  }
  function spPlay(body) {
    // Remember the target before we try — so that if there is no active Spotify
    // device (NO_ACTIVE_DEVICE), tapping a speaker next can still play this.
    const want = body && (body.context_uri || (body.uris && body.uris[0]));
    if (want) spWant = { uri: want, t: Date.now() };
    sp.play(body).catch((e) => spErr(e, "couldn't play that"));
  }
  function spTrackRows(box, list, onTap, playingUri) {
    const item = (sp.player || {}).item || {};
    const linked = item.linked_from && item.linked_from.uri; // Spotify may play a relinked copy
    const isOn = (tr) =>
      !!tr.uri && ((playingUri && playingUri === tr.uri) || linked === tr.uri || picked(tr.uri));
    list.forEach((tr, i) => {
      const row = el("div", "el-trkr" + (isOn(tr) ? " on" : ""));
      const a = el("div", "el-sart");
      const iu = spImg(tr);
      if (iu) a.appendChild(artImg(iu));
      row.appendChild(a);
      const tt = el("div", "el-trkm");
      tt.appendChild(txt("b", "", tr.name || "Song"));
      tt.appendChild(txt("small", "", spArtists(tr) + (tr.album && tr.album.name ? " · " + tr.album.name : "")));
      row.appendChild(tt);
      row.appendChild(txt("span", "el-trkd", mmss((tr.duration_ms || 0) / 1000)));
      row.addEventListener("click", () => {
        pickRow(row, box, tr.uri);
        onTap(tr, i);
      });
      box.appendChild(row);
    });
  }
  function spTiles(parent, list, kind) {
    const g = el("div", "el-sgrid");
    list.forEach((it) => {
      if (!it) return;
      const b = el("div", "el-li" + (kind === "artist" ? " artist" : ""));
      const a = el("div", "el-lia");
      const iu = spImg(it);
      if (iu) a.appendChild(artImg(iu));
      b.appendChild(a);
      const t = el("div", "el-lit");
      t.appendChild(txt("div", "el-lin", it.name));
      const by = kind === "playlist" ? (it.owner && it.owner.display_name) || "" : kind === "album" ? spArtists(it) : "";
      t.appendChild(txt("div", "el-lis", (kind === "artist" ? "Artist" : kind === "album" ? "Album" : "Playlist") + (by ? " · " + by : "")));
      b.appendChild(t);
      b.addEventListener("click", () => spOpenItem(kind, it));
      g.appendChild(b);
    });
    parent.appendChild(g);
  }
  function spOpenView(playingUri) {
    const o = spOpen;
    const box = el("div", "el-glass el-trk");
    const head = el("div", "el-trkh");
    const back = el("div", "el-trkb", svg("chev"));
    back.addEventListener("click", () => {
      spOpen = null;
      pages.music.render();
    });
    head.appendChild(back);
    const ti = el("div", "el-trkt");
    ti.appendChild(txt("b", "", o.item.name));
    const kind = o.kind === "album" ? "Album" : o.kind === "artist" ? "Artist" : "Playlist";
    ti.appendChild(txt("small", "", o.tracks ? kind + " · " + o.tracks.length + (o.tracks.length === 1 ? " song" : " songs") : kind));
    head.appendChild(ti);
    const all = el("div", "el-gbtn el-playall", svg("play") + "<span>Play all</span>");
    all.addEventListener("click", () => spPlay({ context_uri: o.item.uri }));
    head.appendChild(all);
    box.appendChild(head);
    if (o.err) box.appendChild(txt("div", "el-libmsg", o.err));
    else if (o.kind === "artist") {
      if (!o.albums) box.appendChild(txt("div", "el-libmsg", "Loading…"));
      else if (!o.albums.length) box.appendChild(txt("div", "el-libmsg", "No albums found."));
      else {
        box.appendChild(txt("div", "el-sh", "Albums & singles"));
        spTiles(box, o.albums, "album");
      }
    } else if (!o.tracks) box.appendChild(txt("div", "el-libmsg", "Loading songs…"));
    else if (!o.tracks.length) box.appendChild(txt("div", "el-libmsg", "No songs."));
    else spTrackRows(box, o.tracks, (tr) => spPlay({ context_uri: o.item.uri, offset: { uri: tr.uri } }), playingUri);
    return box;
  }
  function spDoSearch() {
    const q = spSrch.q.trim();
    if (!q) return;
    spSrch.kb = false;
    spSrch.busy = true;
    spSrch.err = null;
    spSrch.res = null;
    const n = ++spSrch.n;
    // Spotify allows at most 10 results per kind for apps like this one
    sp.api("GET", "/search?type=track,artist,album,playlist&limit=10&q=" + encodeURIComponent(q)).then(
      (r) => {
        if (n !== spSrch.n) return;
        spSrch.busy = false;
        spSrch.res = r || {};
        if (current === "music") pages.music.render();
      },
      (e) => {
        if (n !== spSrch.n) return;
        spSrch.busy = false;
        spSrch.err = (e && e.message) || "search failed";
        if (current === "music") pages.music.render();
      },
    );
    pages.music.render();
  }
  function spSearchPanel(playingUri) {
    const st = spSrch;
    const box = el("div", "el-glass el-srch");
    const bar = el("div", "el-sbar" + (st.kb ? " on" : ""), svg("search") + '<div class="el-sq"></div>');
    const sq = bar.querySelector(".el-sq");
    if (st.q) sq.textContent = st.q;
    else sq.appendChild(txt("span", "el-sph", "Search Spotify: songs, artists, albums"));
    if (st.kb) sq.appendChild(el("i", "el-caret"));
    bar.addEventListener("pointerdown", (ev) => {
      if (ev.target.closest && ev.target.closest(".el-sx")) return;
      st.kb = true;
      pages.music.render();
    });
    if (st.q) {
      const x = txt("div", "el-sx", "×");
      x.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        st.q = "";
        st.res = null;
        st.kb = true;
        pages.music.render();
      });
      bar.appendChild(x);
    }
    box.appendChild(bar);
    if (st.kb) {
      box.appendChild(keyboard(st, spDoSearch));
      return box;
    }
    const out = el("div", "el-sres");
    const msg = (t) => out.appendChild(txt("div", "el-libmsg", t));
    if (st.busy) msg("Searching Spotify…");
    else if (st.err) msg("Spotify: " + st.err);
    else if (st.res) {
      const r = st.res;
      const items = (k) => ((r[k] && r[k].items) || []).filter(Boolean);
      const tracks = items("tracks");
      if (tracks.length) {
        out.appendChild(txt("div", "el-sh", "Songs"));
        spTrackRows(out, tracks, (tr, i) => spPlay({ uris: tracks.slice(i).map((t) => t.uri) }), playingUri);
      }
      [
        ["artists", "Artists", "artist"],
        ["albums", "Albums", "album"],
        ["playlists", "Playlists", "playlist"],
      ].forEach((k) => {
        const l = items(k[0]);
        if (!l.length) return;
        out.appendChild(txt("div", "el-sh", k[1]));
        spTiles(out, l, k[2]);
      });
      if (!out.children.length) msg("Nothing found for “" + st.q.trim() + "”.");
    }
    box.appendChild(out);
    return box;
  }
  function renderSP(p) {
    artGen++;
    p.innerHTML = "";
    sp.start();
    const pl = sp.player || {};
    const item = pl.item || null;
    const dev = sp.activeDevice();
    const playingUri = item && item.uri;
    const wrap = el("div", "el-mam");
    // now playing
    const np = el("div", "el-glass el-np");
    const sw = spSwitch();
    if (sw) np.appendChild(sw);
    const art = el("div", "el-art");
    const au = spImg(item);
    if (au) art.appendChild(artImg(au, "np"));
    np.appendChild(art);
    np.appendChild(txt("div", "el-tt", item ? item.name : sp.error ? "Spotify isn't connected" : "Pick something to play"));
    np.appendChild(txt("div", "el-ar", item ? spArtists(item) : sp.error ? sp.error : dev ? "on " + dev.name : "Spotify"));
    const ctl = el("div", "el-ctl");
    const prev = el("div", "el-round", svg("prev"));
    const play = el("div", "el-round el-play", svg(pl.is_playing ? "pause" : "play"));
    const next = el("div", "el-round", svg("next"));
    prev.addEventListener("click", () => sp.cmd("POST", "/me/player/previous").catch((e) => spErr(e)));
    next.addEventListener("click", () => sp.cmd("POST", "/me/player/next").catch((e) => spErr(e)));
    play.addEventListener("click", () => {
      pl.is_playing = !pl.is_playing;
      pages.music.render();
      sp.cmd("PUT", pl.is_playing ? "/me/player/play" : "/me/player/pause").catch((e) => spErr(e));
    });
    ctl.appendChild(prev);
    ctl.appendChild(play);
    ctl.appendChild(next);
    np.appendChild(ctl);
    wrap.appendChild(np);
    const right = el("div", "el-mright");
    // volume of the speaker Spotify is playing on
    const hv = holds["SPV"];
    const vl = (hv && Date.now() < hv.until ? hv.v : dev && typeof dev.volume_percent === "number" ? dev.volume_percent : 0) / 100;
    const vol = el("div", "el-glass el-vol", svg("vol") + '<div class="el-slider"><div class="el-fill"></div></div><span class="el-volpc"></span>');
    vol.querySelector(".el-fill").style.width = vl * 100 + "%";
    vol.querySelector(".el-volpc").textContent = Math.round(vl * 100) + "%";
    const sl = vol.querySelector(".el-slider");
    const setV = (ev, commit) => {
      const r = sl.getBoundingClientRect();
      const v = clamp((ev.clientX - r.left) / r.width, 0, 1);
      vol.querySelector(".el-fill").style.width = v * 100 + "%";
      vol.querySelector(".el-volpc").textContent = Math.round(v * 100) + "%";
      if (commit) {
        hold("SPV", Math.round(v * 100));
        sp.volume(Math.round(v * 100)).catch((e) => spErr(e));
      }
    };
    volButtons(vol, (v) => {
      vol.querySelector(".el-fill").style.width = v * 100 + "%";
      vol.querySelector(".el-volpc").textContent = Math.round(v * 100) + "%";
      hold("SPV", Math.round(v * 100));
      sp.volume(Math.round(v * 100)).catch((e) => spErr(e));
    });
    sl.addEventListener("pointerdown", (ev) => {
      ev.stopPropagation();
      dragging = true;
      window.__arClaimGesture = true;
      try {
        sl.setPointerCapture(ev.pointerId);
      } catch (x) {
        /* ignore */
      }
      setV(ev, false);
      sl.onpointermove = (m) => setV(m, false);
    });
    const endV = (ev) => {
      if (!dragging) return;
      dragging = false;
      window.__arClaimGesture = false;
      sl.onpointermove = null;
      setV(ev, true);
    };
    sl.addEventListener("pointerup", endV);
    sl.addEventListener("pointercancel", endV);
    right.appendChild(vol);
    // Spotify Connect speakers: tap to play there
    if (spTab !== "search") {
      const row = el("div", "el-spkrow");
      if (!sp.devices.length)
        row.appendChild(txt("div", "el-spkc", sp.error ? "Spotify: " + sp.error : "No Spotify speakers awake: open Spotify on one, or use the Spotify app"));
      sp.devices.forEach((d) => {
        const c = el("div", "el-spkc" + (d.is_active ? " on" : ""), svg("speaker") + '<div class="el-spkt"><span></span><small></small></div>');
        c.querySelector("span").textContent = d.name;
        c.querySelector("small").textContent = d.is_active ? (pl.is_playing ? "Playing on" : "Selected") : "Tap to play here";
        c.addEventListener("click", () => {
          if (d.is_active) return;
          sp.devices.forEach((x) => (x.is_active = x.id === d.id));
          pages.music.render();
          sp.transfer(d.id).then(() => toast("Spotify now plays on " + d.name), (e) => spErr(e));
        });
        row.appendChild(c);
      });
      // the speakers from Device Setup that Spotify doesn't list (asleep):
      // tap = HA wakes it into Spotify, then play there once Spotify sees it
      (ents.music || []).forEach((x) => {
        if (spDevFor(x)) return;
        const c = el("div", "el-spkc" + (spWaking === x ? " on" : ""), svg("speaker") + '<div class="el-spkt"><span></span><small></small></div>');
        c.querySelector("span").textContent = nameOf(x);
        c.querySelector("small").textContent = spWaking === x ? "Waking…" : "Tap to play here";
        c.addEventListener("click", () => spWake(x));
        row.appendChild(c);
      });
      if (row.children.length > 1 && !sp.devices.length && !sp.error) row.removeChild(row.firstChild);
      right.appendChild(row);
    }
    const tabs = el("div", "el-libtabs");
    [
      ["playlists", "Playlists"],
      ["liked", "Liked songs"],
      ["search", "Search"],
      ["group", "Group"],
    ].forEach((t) => {
      const b = txt("div", "el-tab" + (spTab === t[0] ? " on" : ""), t[1]);
      b.addEventListener("click", () => {
        spTab = t[0];
        spOpen = null;
        pages.music.render();
      });
      tabs.appendChild(b);
    });
    const appb = el("div", "el-tab el-appb", svg("play") + "<span>Spotify app</span>");
    appb.addEventListener("click", openSpotifyApp);
    tabs.appendChild(appb);
    right.appendChild(tabs);
    if (spOpen) right.appendChild(spOpenView(playingUri));
    else if (spTab === "search") right.appendChild(spSearchPanel(playingUri));
    else if (spTab === "group") right.appendChild(spGroupPanel());
    else {
      const items = spLib[spTab];
      if (spTab === "liked") {
        const box = el("div", "el-glass el-trk");
        if (!items) {
          box.appendChild(txt("div", "el-libmsg", "Loading…"));
          spLoad(spTab);
        } else if (!items.length) box.appendChild(txt("div", "el-libmsg", spLib.liked_err ? "Spotify: " + spLib.liked_err : "No liked songs yet."));
        else spTrackRows(box, items, (tr, i) => spPlay({ uris: items.slice(i, i + 50).map((t) => t.uri) }), playingUri);
        right.appendChild(box);
      } else {
        const lib = el("div", "el-glass el-lib");
        if (!items) {
          lib.appendChild(txt("div", "el-libmsg", "Loading…"));
          spLoad(spTab);
        } else if (!items.length) lib.appendChild(txt("div", "el-libmsg", spLib.playlists_err ? "Spotify: " + spLib.playlists_err : "No playlists in this Spotify account."));
        else
          items.forEach((it) => {
            const b = el("div", "el-li");
            const a = el("div", "el-lia");
            const iu = spImg(it);
            if (iu) a.appendChild(artImg(iu));
            b.appendChild(a);
            const t = el("div", "el-lit");
            t.appendChild(txt("div", "el-lin", it.name));
            t.appendChild(txt("div", "el-lis", "Playlist" + (it.owner && it.owner.display_name ? " · " + it.owner.display_name : "")));
            b.appendChild(t);
            b.addEventListener("click", () => spOpenItem("playlist", it));
            lib.appendChild(b);
          });
        right.appendChild(lib);
      }
    }
    wrap.appendChild(right);
    p.appendChild(wrap);
  }

  // --- Spotify: play on several speakers at once ---------------------------------
  // Spotify plays to ONE speaker. The others join it through the speakers' own
  // multi-room (Sonos with Sonos, LinkPlay/Arylic with LinkPlay) via Home
  // Assistant's media_player.join. Google speakers group in the Google Home app.
  const FAM = { sonos: "Sonos", linkplay: "LinkPlay", cast: "Google", bluesound: "Bluesound", heos: "HEOS", yamaha_musiccast: "MusicCast", squeezebox: "Squeezebox" };
  const normName = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  function spMainEntity() {
    const d = sp.activeDevice();
    if (!d) return null;
    const n = normName(d.name);
    const all = union.music || [];
    return all.filter((e) => normName(nameOf(e)) === n)[0] || all.filter((e) => n && (normName(nameOf(e)).indexOf(n) >= 0 || n.indexOf(normName(nameOf(e))) >= 0))[0] || null;
  }
  function spGroupPanel() {
    const box = el("div", "el-glass el-sg");
    const d = sp.activeDevice();
    const lead = spMainEntity();
    const all = (union.music || []).filter((e) => e !== lead);
    if (!d) {
      box.appendChild(txt("div", "el-libmsg", "Pick a speaker above first: Spotify plays there, the others join it."));
      return box;
    }
    const L = lead ? get(lead) : null;
    const head = el("div", "el-sgh", '<b></b><span></span>');
    head.querySelector("b").textContent = "Playing on " + d.name;
    head.querySelector("span").textContent = L && L.grp ? "Tick speakers to play along in sync" : lead ? (L.fam === "cast" ? "A Google speaker: make a speaker group in the Google Home app, it shows up as a speaker above" : "This speaker can't group with others") : "Not a speaker Home Assistant can group";
    box.appendChild(head);
    if (!all.length) box.appendChild(txt("div", "el-libmsg", "Add your speakers to the rooms (Speaker) in Device Setup to group them here."));
    const members = (L && L.members) || [];
    all.forEach((e) => {
      const s = get(e);
      const inGroup = members.indexOf(e) >= 0;
      const can = !!(L && L.grp && s.grp && s.fam && s.fam === L.fam);
      const why = !lead || !L.grp ? "" : !s.grp ? (s.fam === "cast" ? "Google speaker: group it in Google Home" : "Can't group") : s.fam !== L.fam ? "Different brand (" + (FAM[s.fam] || s.fam || "?") + "): can't sync with " + (FAM[L.fam] || L.fam) : "";
      const row = el("div", "el-sgr" + (inGroup ? " on" : "") + (can ? "" : " off"), '<i class="el-sgb"></i><div class="el-sgt"><span></span><small></small></div>');
      row.querySelector("span").textContent = nameOf(e);
      row.querySelector("small").textContent = can ? (inGroup ? "Playing along" : FAM[s.fam] || "") : why;
      if (can)
        row.addEventListener("click", () => {
          const next = inGroup ? members.filter((x) => x !== e) : members.concat([e]);
          patch(lead, { members: next });
          if (inGroup) {
            patch(e, { members: [] });
            send("unjoin", { entity: e });
            toast(nameOf(e) + " left the group");
          } else {
            send("join", { entity: lead, members: [e] });
            toast(nameOf(e) + " joins " + nameOf(lead));
          }
          pages.music.render();
        });
      box.appendChild(row);
    });
    if (members.length) {
      const all2 = txt("div", "el-act el-sgx", "Stop grouping");
      all2.addEventListener("click", () => {
        members.forEach((m) => {
          patch(m, { members: [] });
          send("unjoin", { entity: m });
        });
        patch(lead, { members: [] });
        toast("Only " + d.name + " plays now");
        pages.music.render();
      });
      box.appendChild(all2);
    }
    return box;
  }

  if (spOn) {
    // Spotify polls every 4 s while its screen is open: redraw only on a change
    let spSig = "";
    sp.onChange = () => {
      if (current !== "music" || !useSP() || dragging || turning()) return;
      if (spTab === "search" && spSrch.kb && !spOpen) return; // typing
      const pl = sp.player || {};
      const it = pl.item || {};
      const sig = [sp.error, pl.is_playing, it.uri, (pl.device || {}).id, (pl.device || {}).volume_percent, sp.devices.map((d) => d.id + d.is_active + d.volume_percent).join(",")].join("|");
      if (sig === spSig) return;
      spSig = sig;
      pages.music.render();
    };
  }
  if (maOn) {
    // Music Assistant sends a burst of player updates when speakers group (every
    // member, every sync step, play-position ticks). Redrawing on each one froze
    // the Source 10 until the app restarted, so updates are batched (one redraw
    // per 400 ms at most) and only redraw when something on screen changed.
    let maTimer = null;
    let maSig = "";
    const maSignature = () =>
      ma.status +
      "|" +
      ma
        .list()
        .map((x) => {
          const m = x.current_media || {};
          return [x.player_id, maName(x), maState(x), x.volume_level, x.synced_to || "", (x.group_members || []).join(","), (x.can_group_with || []).length, m.title || "", m.artist || "", m.uri || "", m.image_url || ""].join("~");
        })
        .join("^");
    const flush = () => {
      maTimer = null;
      if (dragging || turning() || (current === "music" && libTab === "search" && srch.kb && !libOpen)) {
        maTimer = setTimeout(flush, 400); // busy: try again shortly
        return;
      }
      const sig = maSignature();
      if (sig === maSig) return;
      maSig = sig;
      if (current === "music" && !useSP()) pages.music.render();
      else if (current === "home") pages.home.render();
    };
    ma.onChange = () => {
      if (!maTimer) maTimer = setTimeout(flush, 400);
    };
  }

  // music: HA media players (when Music Assistant isn't set up) -----------------
  let mIdx = 0;
  if (ents.music) {
    const mp = mkPage("music");
    mp.render = function () {
      if (dragging) return;
      if (useSP()) return renderSP(mp.el);
      if (maOn) return renderMA(mp.el);
      const e = ents.music[mIdx] || ents.music[0];
      const s = get(e);
      const p = mp.el;
      p.innerHTML = "";
      const wrap = el("div", "el-music");
      const np = el("div", "el-glass el-np");
      const art = el("div", "el-art");
      if (s.pic) {
        const img = el("img");
        img.src = s.pic;
        img.onerror = () => img.remove();
        art.appendChild(img);
      }
      np.appendChild(art);
      np.appendChild(txt("div", "el-tt", s.title || (s.on ? "Nothing playing" : "Off")));
      np.appendChild(txt("div", "el-ar", [s.artist, s.app || s.source].filter(Boolean).join(" · ") || nameOf(e)));
      const ctl = el("div", "el-ctl");
      const prev = el("div", "el-round", svg("prev"));
      const play = el("div", "el-round el-play", svg(s.value === "playing" ? "pause" : "play"));
      const next = el("div", "el-round", svg("next"));
      prev.addEventListener("click", () => send("media", { entity: e, cmd: "previous" }));
      next.addEventListener("click", () => send("media", { entity: e, cmd: "next" }));
      play.addEventListener("click", () => {
        patch(e, { value: s.value === "playing" ? "paused" : "playing" });
        send("media", { entity: e, cmd: "play_pause" });
        mp.render();
      });
      ctl.appendChild(prev);
      ctl.appendChild(play);
      ctl.appendChild(next);
      np.appendChild(ctl);
      wrap.appendChild(np);
      const side = el("div", "el-side");
      const vol = el("div", "el-glass el-vol", svg("vol") + '<div class="el-slider"><div class="el-fill"></div></div><span class="el-volpc"></span>');
      paintVol(vol, s);
      const sl = vol.querySelector(".el-slider");
      const set = (ev, commit) => {
        const r = sl.getBoundingClientRect();
        const v = clamp((ev.clientX - r.left) / r.width, 0, 1);
        patch(e, { vol: v });
        paintVol(vol, get(e));
        if (commit) send("volume", { entity: e, v: v });
      };
      sl.addEventListener("pointerdown", (ev) => {
        ev.stopPropagation();
        dragging = true;
        window.__arClaimGesture = true;
        try {
          sl.setPointerCapture(ev.pointerId);
        } catch (x) {
          /* ignore */
        }
        set(ev, false);
        sl.onpointermove = (m) => set(m, false);
      });
      const end = (ev) => {
        if (!dragging) return;
        dragging = false;
        window.__arClaimGesture = false;
        sl.onpointermove = null;
        set(ev, true);
      };
      sl.addEventListener("pointerup", end);
      sl.addEventListener("pointercancel", end);
      volButtons(vol, (v) => {
        patch(e, { vol: v });
        paintVol(vol, get(e));
        send("volume", { entity: e, v: v });
      });
      side.appendChild(vol);
      const spk = el("div", "el-glass el-spk");
      ents.music.forEach((x, i) => {
        const ss = get(x);
        const b = el("div", "el-spkb" + (i === mIdx ? " on" : ""), svg("speaker") + "<div><span></span><small></small></div>");
        b.querySelector("span").textContent = nameOf(x);
        b.querySelector("small").textContent = ss.value === "playing" ? "Playing" + (ss.title ? " · " + ss.title : "") : cap(ss.value || "");
        b.addEventListener("click", () => {
          mIdx = i;
          mp.render();
        });
        spk.appendChild(b);
      });
      side.appendChild(spk);
      wrap.appendChild(side);
      p.appendChild(wrap);
    };
  }
  function paintVol(vol, s) {
    const v = typeof s.vol === "number" ? s.vol : 0;
    vol.querySelector(".el-fill").style.width = v * 100 + "%";
    vol.querySelector(".el-volpc").textContent = Math.round(v * 100) + "%";
  }

  // cameras: live HLS video from HA when it can, MJPEG snapshots otherwise ----
  const camStops = [];
  const camPlaying = {}; // entity -> url being played
  const camAsked = {};
  const camFailed = {};
  let camBig = null; // the camera tapped up to full size
  if (ents.cameras) {
    const cmp = mkPage("cameras");
    cmp.render = function () {
      stopCams(true); // keep RTSP players running: placeRtsp moves / trims them
      const p = cmp.el;
      const all = ents.cameras.slice(0, CAM_MAX);
      if (camBig && all.indexOf(camBig) < 0) camBig = null;
      if (!CAM_LIVE_GRID && !camBig && all.length > 1) {
        // back to the snapshot grid (a double tap on the big camera): take the
        // native live video down, or it stays drawn over the grid
        native.rtspHideAll();
        return camSnapGrid(p, all);
      }
      const shown = camBig ? [camBig] : all;
      const n = shown.length;
      const g = el("div", "el-cams c" + (n === 1 ? 1 : n === 2 ? 2 : 4) + (camBig && !CAM_LIVE_GRID && all.length > 1 ? " big" : ""));
      // one camera open from the snapshot grid: ‹ › go to the camera before / after
      const step = (d) => stepCam(d);
      if (camBig && !CAM_LIVE_GRID && all.length > 1) {
        const pv = el("div", "el-camnav", svg("chev"));
        pv.addEventListener("click", () => step(-1));
        g.appendChild(pv);
      }
      shown.forEach((e) => {
        const c = el("div", "el-cam");
        // tap a camera for full size; there, a double tap goes back to all of
        // them and a swipe goes to the next / previous camera
        c.addEventListener("click", () => {
          if (all.length < 2) return;
          if (!camBig) {
            camBig = e;
            return cmp.render();
          }
          const now = Date.now();
          if (now - (c.__tap || 0) < 450) {
            camBig = null;
            return cmp.render();
          }
          c.__tap = now;
        });
        if (camBig && all.length > 1) {
          let sx = null;
          let sy = 0;
          c.addEventListener("touchstart", (ev) => {
            const t = ev.touches && ev.touches[0];
            sx = t ? t.clientX : null;
            sy = t ? t.clientY : 0;
          });
          c.addEventListener("touchend", (ev) => {
            const t = ev.changedTouches && ev.changedTouches[0];
            if (sx == null || !t) return;
            const dx = t.clientX - sx;
            const dy = t.clientY - sy;
            sx = null;
            if (Math.abs(dx) > 60 && Math.abs(dx) > 1.5 * Math.abs(dy)) stepCam(dx < 0 ? 1 : -1);
          });
        }
        if (isRtsp(e)) {
          // the Android app lays the live video over this tile (placeRtsp)
          c.setAttribute("data-rtsp", e);
          c.appendChild(txt("div", "el-camoff", native.isNative ? "Connecting…" : "RTSP camera: plays on the panel"));
          c.appendChild(txt("span", "el-live", "RTSP"));
          c.appendChild(txt("span", "el-cl", nameOf(e)));
          g.appendChild(c);
          return;
        }
        const s = get(e);
        let img = null;
        const mjpeg = () => {
          if (img) return;
          if (!s.stream) {
            c.appendChild(txt("div", "el-camoff", "No stream"));
            return;
          }
          img = el("img");
          img.src = s.stream;
          img.onerror = () => {
            if (!img) return;
            img.remove();
            img = null;
            if (!c.querySelector("video.playing")) c.appendChild(txt("div", "el-camoff", "Camera offline"));
          };
          c.insertBefore(img, c.firstChild);
        };
        // the snapshot stream shows straight away; live video fades in over it
        // only once it really has a picture, and stays hidden if it never does
        mjpeg();
        const live = txt("span", "el-live snap", "SNAPSHOT");
        if (s.hls && !camFailed[s.hls]) {
          const v = el("video");
          c.appendChild(v);
          camPlaying[e] = s.hls;
          // only show the video once it really decodes pictures (a few frames in):
          // until then the snapshot stays, so there's never a green / empty gap
          let shownV = false;
          const reveal = () => {
            if (shownV || !v.parentNode) return;
            shownV = true;
            v.classList.add("playing");
            live.textContent = "LIVE";
            live.classList.remove("snap");
            if (img) {
              img.onerror = null;
              img.src = ""; // stop the MJPEG stream behind the video
              img.remove();
              img = null;
            }
            const off = c.querySelector(".el-camoff");
            if (off) off.remove();
          };
          v.addEventListener("playing", () => {
            const t0 = Date.now();
            const check = () => {
              if (shownV || !v.parentNode) return;
              const frames = typeof v.webkitDecodedFrameCount === "number" ? v.webkitDecodedFrameCount : 99;
              if ((frames >= 6 && v.currentTime >= 0.4) || Date.now() - t0 > 5000) return reveal();
              setTimeout(check, 120);
            };
            check();
          });
          camStops.push(
            playHls(v, s.hls, () => {
              camFailed[s.hls] = true;
              v.remove();
              live.textContent = "SNAPSHOT";
              live.classList.add("snap");
              mjpeg();
            }),
          );
        } else {
          camPlaying[e] = null;
          // ask HA for the live stream; it arrives as an update with "hls"
          if (!camAsked[e]) {
            camAsked[e] = true;
            send("camera_stream", { entity: e });
          }
        }
        c.appendChild(live);
        c.appendChild(txt("span", "el-cl", nameOf(e)));
        g.appendChild(c);
      });
      if (camBig && !CAM_LIVE_GRID && all.length > 1) {
        const nx = el("div", "el-camnav r", svg("chev"));
        nx.addEventListener("click", () => step(1));
        g.appendChild(nx);
      }
      p.appendChild(g);
      placeRtsp();
    };
  }
  // the still picture of a camera: HA cameras from their camera proxy, RTSP ones
  // from Home Assistant's snapshot service (cam_snap.py)
  function camStill(e) {
    if (isRtsp(e)) return SNAP ? SNAP.url + Number(e.slice(5)) + "?k=" + encodeURIComponent(SNAP.k || "") : null;
    const s = get(e);
    return s.stream ? s.stream.replace("/camera_proxy_stream/", "/camera_proxy/") : null;
  }
  const withT = (u) => u + (u.indexOf("?") < 0 ? "?" : "&") + "t=" + Date.now();
  function camSnapGrid(p, all) {
    const n = all.length;
    const g = el("div", "el-cams snaps " + (n === 2 ? "c2" : n <= 4 ? "c4" : n <= 6 ? "c6" : "c8"));
    const imgs = [];
    all.forEach((e) => {
      const u = camStill(e);
      const c = el("div", "el-cam" + (u ? "" : " noimg"));
      c.addEventListener("click", () => {
        camBig = e;
        pages.cameras.render();
      });
      if (u) {
        const img = el("img", "el-snapimg");
        img.alt = "";
        img.onerror = () => c.classList.add("noimg");
        img.onload = () => c.classList.remove("noimg");
        img.src = withT(u);
        c.appendChild(img);
        imgs.push([img, u]);
      }
      c.appendChild(txt("div", "el-camoff", u ? "Camera not answering: tap for live" : "Tap for live"));
      c.appendChild(txt("span", "el-live snap", "Tap for live"));
      c.appendChild(txt("span", "el-cl", nameOf(e)));
      g.appendChild(c);
    });
    p.appendChild(g);
    // fresh pictures every few seconds while the page is open and the screen is on;
    // the next one loads off screen and swaps in, so nothing flickers
    const t = setInterval(() => {
      if (current !== "cameras" || (window.__arHidden && window.__arHidden())) return;
      imgs.forEach((x) => {
        const img = x[0];
        if (img.__busy) return;
        img.__busy = true;
        const nx = new Image();
        nx.onload = () => {
          img.__busy = false;
          img.src = nx.src;
          img.parentNode && img.parentNode.classList.remove("noimg");
        };
        nx.onerror = () => {
          img.__busy = false;
        };
        nx.src = withT(x[1]);
      });
    }, 4000);
    camStops.push(() => {
      clearInterval(t);
      imgs.forEach((x) => (x[0].src = ""));
    });
  }
  // Lay the RTSP players over their tiles (screen pixels), once the page has its layout.
  function placeRtsp() {
    if (!native.isNative || !pages.cameras) return;
    (window.requestAnimationFrame || ((f) => setTimeout(f, 16)))(() => {
      // a dashboard rebuilt after a settings push must not touch the new one's videos
      if (current !== "cameras" || covered || !root.isConnected) return;
      if (paBusy) return; // the page is still moving: placed when the animation ends
      const dpr = window.devicePixelRatio || 1;
      const ids = [];
      Array.prototype.forEach.call(pages.cameras.el.querySelectorAll("[data-rtsp]"), (t) => {
        const e = t.getAttribute("data-rtsp");
        const r = t.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) return;
        ids.push(e);
        native.rtspShow(e, rtspCam(e).url, nameOf(e), Math.round(r.left * dpr), Math.round(r.top * dpr), Math.round(r.width * dpr), Math.round(r.height * dpr));
      });
      native.rtspRetain(ids);
    });
  }
  // one camera open full size: the one before / after it
  function stepCam(d) {
    const all = (ents.cameras || []).slice(0, CAM_MAX);
    const i = all.indexOf(camBig);
    if (i < 0 || all.length < 2) return;
    camBig = all[(i + d + all.length) % all.length];
    pages.cameras.render();
  }
  // something covers the cameras page (screensaver, settings, room picker):
  // native video sits on top of the page, so take it down until it's back
  let covered = false;
  function cover(on) {
    if (!root.isConnected) return;
    // the Residence settings window stays on top until it is closed (a wake-up or
    // a message arriving meanwhile must not bring the video back over it)
    if (!on && RX && RX.settingsOpen && RX.settingsOpen()) return;
    covered = !!on;
    if (covered) native.rtspHideAll();
    else if (current === "cameras" && pages.cameras) pages.cameras.render();
  }
  window.__arCover = (on) => {
    if (root.isConnected) cover(on);
  };
  // taps and swipes on the native video (the Android app sends them)
  let rtspTapAt = 0;
  native.on("rtsp", (d) => {
    if (!root.isConnected || !d || current !== "cameras") return;
    if ((ents.cameras || []).slice(0, CAM_MAX).length < 2) return;
    if (d.event === "swipe") {
      if (camBig) stepCam(d.dir === "prev" ? -1 : 1);
      return;
    }
    if (d.event === "dbltap") {
      camBig = camBig ? null : d.id;
      return pages.cameras.render();
    }
    if (d.event !== "tap") return;
    if (!camBig) {
      camBig = d.id;
      return pages.cameras.render();
    }
    // an app without double-tap detection sends two taps: treat them as one double tap
    const now = Date.now();
    if (now - rtspTapAt < 450) {
      rtspTapAt = 0;
      camBig = null;
      return pages.cameras.render();
    }
    rtspTapAt = now;
  });
  native.on("resume", () => {
    if (root.isConnected && current === "cameras" && !covered && pages.cameras) pages.cameras.render();
  });
  function stopCams(keepRtsp) {
    while (camStops.length) camStops.pop()();
    if (!keepRtsp) native.rtspHideAll();
    if (!pages.cameras) return;
    Array.prototype.forEach.call(pages.cameras.el.querySelectorAll("img"), (i) => (i.src = ""));
    pages.cameras.el.innerHTML = "";
  }
  function camsChanged() {
    if (!CAM_LIVE_GRID && !camBig && (ents.cameras || []).length > 1) return false; // the snapshot grid has no live streams
    // only the camera(s) on screen: with one camera open full size the others
    // aren't playing, and counting them re-built the page (and restarted the
    // stream: green flashes) on every Home Assistant update
    const all = (ents.cameras || []).slice(0, CAM_MAX);
    const shown = camBig && all.indexOf(camBig) >= 0 ? [camBig] : all;
    return shown.some((e) => {
      if (isRtsp(e)) return false;
      const h = get(e).hls;
      return (h && !camFailed[h] ? h : null) !== (camPlaying[e] || null);
    });
  }

  // security
  let pin = null;
  if (ents.security) {
    const ap = mkPage("security");
    ap.render = function () {
      const e = ents.security[0];
      const s = get(e);
      const p = ap.el;
      p.innerHTML = "";
      const wrap = el("div", "el-sec");
      const armed = s.on;
      const st = el("div", "el-glass el-armstate" + (armed ? " armed" : ""), '<div class="el-shield">' + svg(armed ? "lock" : "security") + '</div><h3></h3><p></p>');
      st.querySelector("h3").textContent = alarmName(s.value);
      st.querySelector("p").textContent = nameOf(e);
      wrap.appendChild(st);
      const btns = el("div", "el-armbtns");
      [
        ["away", "Away", "Everyone's out", "lock"],
        ["home", "Home", "Perimeter only", "house"],
        ["night", "Night", "Sleeping", "moon"],
        ["disarm", "Disarm", "Switch off", "unlock"],
      ].forEach((m) => {
        const on = (m[0] === "disarm" && s.value === "disarmed") || s.value === "armed_" + m[0];
        const b = el("div", "el-glass el-armb" + (on ? " on" : ""), svg(m[3]) + "<b></b><span></span>");
        b.querySelector("b").textContent = m[1];
        b.querySelector("span").textContent = m[2];
        b.addEventListener("click", () => {
          if (s.code) openPin(e, m[0], m[1]);
          else send("arm", { entity: e, mode: m[0] });
        });
        btns.appendChild(b);
      });
      wrap.appendChild(btns);
      p.appendChild(wrap);
      if (pin) p.appendChild(pin);
    };
  }
  function openPin(e, mode, label) {
    let code = "";
    pin = el("div", "el-pin");
    const box = el("div", "el-glass el-pinbox");
    const t = txt("div", "el-pint", label + ": enter code");
    const dots = el("div", "el-pindots");
    box.appendChild(t);
    box.appendChild(dots);
    const pad = el("div", "el-pad");
    "1 2 3 4 5 6 7 8 9 ✕ 0 ✓".split(" ").forEach((k) => {
      const b = txt("div", "el-key" + (k === "✓" ? " ok" : ""), k);
      b.addEventListener("click", () => {
        if (k === "✕") {
          pin = null;
          pages.security.render();
          return;
        }
        if (k === "✓") {
          send("arm", { entity: e, mode: mode, code: code });
          pin = null;
          pages.security.render();
          return;
        }
        if (code.length < 10) code += k;
        dots.textContent = "•".repeat(code.length);
      });
      pad.appendChild(b);
    });
    box.appendChild(pad);
    pin.appendChild(box);
    pages.security.render();
  }

  root.appendChild(dock);

  // --- navigation + chrome --------------------------------------------------------
  let current = "home";
  let shownPage = "home";

  // --- page animation (Residence, Settings > Display > Page animation) ---------------
  // Lite on purpose: only the arriving page moves, as one layer, for 0.26 s (transform +
  // opacity, no blur). The page that leaves goes at once, nothing inside the page moves on
  // its own, and the animation starts on the frame after the page has been drawn.
  let paT = 0;
  let paRun = 0; // bumped on every page change, so a late frame can tell it is stale
  let paBusy = false; // live RTSP video waits for this (it is placed by screen position)
  const PA_MODES = ["iris", "depth", "glide", "rise"];
  const nextFrame = window.requestAnimationFrame ? (f) => window.requestAnimationFrame(f) : (f) => setTimeout(f, 16);
  function paClear() {
    clearTimeout(paT);
    Array.prototype.forEach.call(root.querySelectorAll(".pa-in,.pa-pre,.pa-out"), (n) => {
      n.classList.remove("pa-in", "pa-pre", "pa-out");
      n.style.webkitTransformOrigin = n.style.transformOrigin = "";
    });
    PA_MODES.forEach((m) => root.classList.remove("pa-" + m));
    root.classList.remove("pa-back", "pa-one");
  }
  function paDone() {
    paClear();
    if (paBusy) {
      paBusy = false;
      if (current === "cameras") placeRtsp();
    }
  }
  // The arriving page is invisible (pa-pre) until its first frame. After the panel has
  // sat idle, Rockchip panels (TDX, Source 10) take up to a second for that frame: the GPU
  // has clocked down and Chrome has dropped its cached tiles and decoded pictures. That
  // was the "frozen" tap: nothing on screen, and a second tap landed on the invisible page.
  // So: never keep a page hidden longer than PA_WAIT, and skip the animation when the
  // first frame is that late - the page just appears, as before page animations.
  const PA_WAIT = 200;
  let paWaitT = 0;
  function paPrepare(mode, to) {
    paRun++;
    clearTimeout(paWaitT);
    paClear();
    paBusy = false;
    if (PA_MODES.indexOf(mode) >= 0) pages[to].el.classList.add("pa-pre");
  }
  function animPage(mode, from, to, t0) {
    const pin = pages[to].el;
    if (PA_MODES.indexOf(mode) < 0) return paDone();
    const now = () => (window.performance ? performance.now() : Date.now());
    if (t0 == null) t0 = now();
    // building the page already took too long: no animation on top of that
    if (now() - t0 > PA_WAIT) return paDone();
    const back = to === "home";
    // both pages move: the one you leave (pa-out) and the one that arrives (pa-in)
    const pout = pages[from] ? pages[from].el : null;
    const page = back ? pout : pin; // the page that opens / closes over home
    if (mode === "iris" && page) {
      // the page grows out of the home button it belongs to, and shrinks back into it
      const btn = pages.home && pages.home.el.querySelector(".rs-k-" + (back ? from : to));
      const ring = btn && btn.querySelector(".rs-ring");
      if (ring && page.offsetWidth) {
        const r = ring.getBoundingClientRect();
        const pr = page.getBoundingClientRect();
        const sc = pr.width / page.offsetWidth || 1;
        if (r.width) page.style.webkitTransformOrigin = page.style.transformOrigin = Math.round((r.left + r.width / 2 - pr.left) / sc) + "px " + Math.round((r.top + r.height / 2 - pr.top) / sc) + "px";
      }
    }
    paBusy = true;
    const run = paRun;
    // the frame hasn't come in time (GPU waking up): show the page now, no animation
    paWaitT = setTimeout(() => {
      if (run === paRun) paDone();
    }, Math.max(0, PA_WAIT - (now() - t0)));
    nextFrame(() => {
      if (run !== paRun) return; // another page was opened meanwhile
      clearTimeout(paWaitT);
      if (now() - t0 > PA_WAIT) return paDone();
      // RK3566 (TDX, Source 10): only one page moves (the one opening or closing), so
      // the GPU draws one full-screen layer per frame, not two
      if (GSAFE) root.classList.add("pa-one");
      root.classList.add("pa-" + mode);
      if (back) root.classList.add("pa-back");
      if (pout && pout !== pin) pout.classList.add("pa-out");
      pin.classList.remove("pa-pre");
      pin.classList.add("pa-in");
      paT = setTimeout(paDone, 560);
    });
  }

  function go(k) {
    if (RX && RX.intercept(k)) return;
    const goT0 = window.performance ? performance.now() : Date.now();
    if (!pages[k] || (k !== "home" && !curCats().some((c) => c.key === k))) k = "home";
    if (current === "cameras" && k !== "cameras") {
      stopCams();
      for (const k2 in camAsked) delete camAsked[k2];
      camBig = null; // next visit opens on all the cameras (snapshots), not the last one
    }
    if (current === "utilities" && k !== "utilities" && solarView) {
      solarView.el.parentNode && solarView.el.parentNode.removeChild(solarView.el);
      solarView = null;
      uTab = "switches";
    }
    current = k;
    pin = null;
    if (k === "music" && maOn) ma.start();
    if (sp) {
      if (k === "music" && useSP()) sp.start();
      else sp.stop();
    }
    const prevPage = shownPage;
    shownPage = k;
    const paMode = prevPage !== k && pages[prevPage] && !LITE && RX && RX.pageAnim ? RX.pageAnim() : "standard";
    paPrepare(paMode, k);
    Object.keys(pages).forEach((n) => pages[n].el.classList.toggle("show", n === k));
    root.classList.toggle("at-home", k === "home");
    Array.prototype.forEach.call(dock.children, (b) => b.classList.toggle("on", b.getAttribute("data-go") === k));
    title.textContent = k === "home" ? "Home" : RX ? RX.title(k) : (CATS.filter((c) => c.key === k)[0] || {}).title;
    pages[k].render();
    animPage(paMode, prevPage, k, goT0);
    speedPaint(goT0, (ms) => {
      SPD.page = { name: title.textContent, ms, at: Date.now() };
      if (window.console) console.log("[speed] " + title.textContent + " page " + ms + " ms");
    });
  }

  function chrome() {
    // the top bar is not part of the page: its reads don't count for the page
    const rk = readKeys;
    readKeys = null;
    try {
      chromeNow();
    } finally {
      readKeys = rk;
    }
  }
  function setText(n, v) {
    if (n && n.textContent !== v) n.textContent = v;
  }
  function chromeNow() {
    root.classList.toggle("asleep", !!(ctx.awake && !ctx.awake()));
    // the top bar is touched on every HA update: only write what really changed
    const d = new Date();
    setText(clock, pad(d.getHours()) + ":" + pad(d.getMinutes()));
    const w = get("weather");
    const wx = w && typeof w.temperature === "number" ? Math.round(w.temperature) + "°" : "";
    if (wxChip.__v !== wx) {
      wxChip.__v = wx;
      wxChip.innerHTML = wx ? svg("sun") + "<span>" + wx + "</span>" : "";
    }
    // the alarm chip only when an alarm is set up (it used to say "Unknown" without one)
    const sec = ents.security && ents.security.length ? alarmName(get(ents.security[0]).value) : null;
    if (secChip.__v !== sec) {
      secChip.__v = sec;
      if (sec === null) secChip.innerHTML = "";
      else {
        secChip.innerHTML = svg("security") + "<span></span>";
        secChip.lastChild.textContent = sec;
      }
    }
    const anyOn = (ents.lights || []).some((e) => get(e).on);
    room.classList.toggle("dim", !!ents.lights && !anyOn);
    if (RX) RX.chrome();
  }

  function fit() {
    const f = window.__arFit || {};
    const stageH = f.stageH || 288;
    const H = Math.round((stageH * W) / 480);
    root.style.height = H + "px";
    root.classList.toggle("tall", H > 760);
  }

  // --- rooms -------------------------------------------------------------------------
  function applyRoom(i, wh) {
    whole = !!wh;
    if (!whole) roomIdx = clamp(i, 0, ROOMS.length - 1);
    const r = ROOMS[roomIdx];
    ROOM_KEYS.forEach((k) => {
      if (k !== "scenes") ents[k] = whole ? union[k] : r[k];
    });
    scenes = (whole ? union.scenes : r.scenes).slice(0, 4);
    selLight = 0;
    selShade = 0;
    climIdx = 0;
    mIdx = 0;
    const name = whole ? WHOLE : RX ? rmName(roomIdx) : r.name;
    const many = ROOMS.length > 1 || wholeOn;
    sub.textContent = (name || "Home") + (many ? " ▾" : "");
    sub.style.display = name || many ? "" : "none";
    sub.classList.toggle("pick", many);
    buildDock();
    if (RX) RX.onRoom();
  }
  const sheet = el("div", "el-sheet");
  root.appendChild(sheet);
  function roomLine(r) {
    const n = r.lights.filter((e) => get(e).on).length;
    const bits = [n ? n + (n === 1 ? " light on" : " lights on") : r.lights.length ? "Lights off" : ""];
    const c = r.climate[0] && get(r.climate[0]);
    if (c && c.value && c.value !== "off" && typeof c.temp === "number") bits.push(fmtT(c.temp) + "°");
    const m = r.music.map(get).filter((x) => x.value === "playing")[0];
    if (m) bits.push("♪ " + (m.title || "Playing"));
    return bits.filter(Boolean).join(" · ") || "—";
  }
  function openRooms() {
    sheet.innerHTML = "";
    const dim = el("div", "el-sheetdim");
    dim.addEventListener("click", closeRooms);
    sheet.appendChild(dim);
    const pn = el("div", "el-sheetpanel");
    pn.appendChild(txt("div", "el-lbl", "Rooms"));
    const g = el("div", "el-roomgrid");
    roomOrder().forEach((i) => {
      const r = ROOMS[i];
      const lit = r.lights.some((e) => get(e).on);
      const c = el("div", "el-rc" + (lit ? " lit" : "") + (!whole && i === roomIdx ? " cur" : ""), '<span class="el-ri">' + svg(r.icon) + "</span><div><b></b><small></small></div>");
      c.querySelector("b").textContent = rmName(i);
      c.querySelector("small").textContent = roomLine(r);
      c.addEventListener("click", () => pickRoom(i, false));
      g.appendChild(c);
    });
    if (wholeOn) {
      const all = union.lights.filter((e) => get(e).on).length;
      const c = el("div", "el-rc house" + (all ? " lit" : "") + (whole ? " cur" : ""), '<span class="el-ri">' + svg("house") + "</span><div><b>" + WHOLE + "</b><small></small></div>");
      c.querySelector("small").textContent = all ? all + " lights on across " + ROOMS.filter((r) => r.lights.some((e) => get(e).on)).length + " rooms" : "Everything is off";
      c.addEventListener("click", () => pickRoom(0, true));
      g.appendChild(c);
    }
    pn.appendChild(g);
    sheet.appendChild(pn);
    sheet.classList.add("open");
    cover(true);
  }
  function closeRooms() {
    sheet.classList.remove("open");
    cover(false);
  }
  function pickRoom(i, wh) {
    applyRoom(i, wh);
    closeRooms();
    go(current);
    toast(whole ? WHOLE : rmName(roomIdx));
  }

  // --- knob session: local value wins while turning ----------------------------
  const holds = {};
  const KNOB_HOLD_MS = 1500;
  let kLastDir = 0;
  let kLastAt = 0;
  let kStreak = 0; // fast detents in a row (the speed boost only after a sustained spin)
  let kGlideT = null;
  function hold(k, v) {
    if (v === undefined) return holds[k] ? holds[k].v : undefined;
    holds[k] = { v: v, until: Date.now() + KNOB_HOLD_MS };
    return v;
  }
  function held(k, fallback) {
    const h = holds[k];
    return h && Date.now() < h.until ? h.v : fallback();
  }
  function turning() {
    for (const k in holds) if (Date.now() < holds[k].until) return true;
    return false;
  }
  const sendQ = {};
  function throttle(k, fn) {
    const q = sendQ[k] || (sendQ[k] = { busy: false, next: null });
    if (q.busy) {
      q.next = fn;
      return;
    }
    q.busy = true;
    fn();
    setTimeout(function flush() {
      if (q.next) {
        const f = q.next;
        q.next = null;
        f();
        setTimeout(flush, 250);
      } else q.busy = false;
    }, 250);
  }
  // redraw from the panel's own value, at most once per frame
  let rafPending = false;
  function repaint(k) {
    if (rafPending) return;
    rafPending = true;
    (window.requestAnimationFrame || ((f) => setTimeout(f, 16)))(() => {
      rafPending = false;
      if (current === k) pages[k].render();
    });
  }

  // Residence: its own home screen, bottom bar and pages on top of this engine
  if (RS) {
    RX = mountResidence({
      root: root,
      roomEl: room,
      cfg: cfg,
      rcfg: ctx.device && ctx.device().residence,
      get: get,
      send: send,
      patch: patch,
      nameOf: nameOf,
      rawNameOf: rawNameOf,
      toast: toast,
      go: go,
      current: () => current,
      rooms: () => ROOMS,
      roomIdx: () => roomIdx,
      whole: () => whole,
      ents: () => ents,
      union: union,
      scenes: () => scenes,
      clientScenes: clientScenes,
      runScene: runScene,
      mkPage: mkPage,
      pages: pages,
      maOn: maOn,
      ma: ma,
      spOn: spOn,
      sp: sp,
      hasSolar: !!SOLAR,
      paintCard: paintCard,
      levelOf: levelOf,
      coverSlides: coverSlides,
      setDragging: (b) => (dragging = !!b),
      rsEvent: (action, value) => ctx.event("rs", action, { value: value }),
      ctx: ctx,
      wholeOn: wholeOn,
      setRoom: (i, wh) => {
        applyRoom(i, !!wh && wholeOn);
        go("home");
      },
    });
    // the customer's default room (Residence settings) wins over the installer's start room
    const st = RX.startRoom();
    if (st) {
      roomIdx = clamp(st.i, 0, ROOMS.length - 1);
      rsStartWhole = !!st.wh && wholeOn;
    }
  }

  // Re-rendering a page rebuilds it, which would throw a scrolled list (lots
  // of lights in Whole House, rooms, speakers) back to the top on every HA
  // update: keep each list's scroll position across renders.
  const SCROLLERS = ".el-cards,.el-modes,.el-spk,.el-sheetpanel,.el-grp,.el-lib,.el-trk,.el-sres";
  Object.keys(pages).forEach((k) => {
    const pg = pages[k];
    const render = pg.render;
    pg.render = function () {
      const before = Array.prototype.map.call(pg.el.querySelectorAll(SCROLLERS), (x) => x.scrollTop);
      pg.__keys = readKeys = new Set();
      let r;
      try {
        r = render.apply(this, arguments);
      } finally {
        // later reads (a sheet opening, a delayed paint) count for the page on screen
        readKeys = (pages[current] && pages[current].__keys) || null;
      }
      if (before.some((t) => t > 0)) {
        Array.prototype.forEach.call(pg.el.querySelectorAll(SCROLLERS), (x, i) => {
          if (before[i]) x.scrollTop = before[i];
        });
      }
      return r;
    };
  });

  let tick = null;
  let updTimer = null;
  let hasPending = false;
  const pendKeys = new Set();
  // A redraw rebuilds the page's buttons, so it never lands under a finger: while a
  // finger is down, or just after a tap (its click comes after the finger lifts),
  // redraws wait. A tap that lands as a redraw starts would otherwise wait for it, or
  // be lost when its button is swapped for a new one.
  let fingerDown = false, fingerDownAt = 0, fingerUpAt = 0;
  document.addEventListener("pointerdown", () => { fingerDown = true; fingerDownAt = Date.now(); }, true);
  const fingerUp = () => { fingerDown = false; fingerUpAt = Date.now(); };
  document.addEventListener("pointerup", fingerUp, true);
  document.addEventListener("pointercancel", fingerUp, true);
  const tapBusy = () => (fingerDown && Date.now() - fingerDownAt < 3000) || Date.now() - fingerUpAt < 350;
  fit();
  applyRoom(roomIdx, rsStartWhole);
  go("home");
  chrome();

  return {
    el: page,
    keys: keys,
    update(key) {
      if (spdCmd && key === spdCmd.key) {
        SPD.light = { name: spdCmd.name, ms: Date.now() - spdCmd.t0, at: Date.now() };
        if (window.console) console.log("[speed] " + spdCmd.name + " confirmed by Home Assistant after " + SPD.light.ms + " ms");
        spdCmd = null;
      }
      chrome();
      if (turning()) return;
      if (!LITE && !S57) {
        // Source 10 / NSPanel: redraw before the next frame, once for a burst
        // of updates, and only when the page on screen shows what changed
        pendKeys.add(key);
        if (!hasPending) {
          hasPending = true;
          requestAnimationFrame(function run() {
            if (tapBusy()) return void setTimeout(run, 120);
            hasPending = false;
            const ks = Array.from(pendKeys);
            pendKeys.clear();
            if (turning()) return;
            const seen = pages[current] && pages[current].__keys;
            if (seen && !ks.some((k) => seen.has(k))) return;
            redrawNow();
          });
        }
        return;
      }
      // Source 7 (slow chip): a busy house sends bursts of updates, so redraw once per batch
      pendKeys.add(key);
      if (updTimer) return;
      updTimer = setTimeout(function run() {
        if (tapBusy()) {
          updTimer = setTimeout(run, 120);
          return;
        }
        updTimer = null;
        const ks = Array.from(pendKeys);
        pendKeys.clear();
        if (turning() || dragging) return;
        const seen = pages[current] && pages[current].__keys;
        if (seen && !ks.some((k) => seen.has(k))) return;
        if (current === "cameras") {
          // never restart running video for an unrelated update
          if (camsChanged()) pages.cameras.render();
        } else if (current === "music" && (maOn || spOn)) {
          // the Music Assistant page reads Music Assistant, not HA states:
          // a light or sensor changing elsewhere must not redraw it
        } else pages[current].render();
      }, 300);
      function redrawNow() {
        if (current === "cameras") {
          if (camsChanged()) pages.cameras.render();
        } else if (current === "music" && (maOn || spOn)) {
          /* the music page reads Music Assistant / Spotify, not HA states */
        } else pages[current].render();
      }
    },
    onShow() {
      fit();
      if (maOn) ma.start();
      clearInterval(tick);
      tick = setInterval(() => {
        if (window.__arHidden && window.__arHidden()) return; // under the screensaver: nobody sees it
        chrome();
        if (current === "home" && !tapBusy()) pages.home.render();
      }, 20000);
      // what was queued meanwhile (e.g. all the changes while asleep) is in the
      // render below: don't redraw the page again just after it (on waking, that
      // second redraw landed just as the first tap did)
      pendKeys.clear();
      clearTimeout(updTimer);
      updTimer = null;
      go(current);
    },
    onHide() {
      clearInterval(tick);
      if (sp) sp.stop();
      stopCams();
    },
    // hardware knob: while it's turning, the panel's own value is the truth
    // (updates coming back from HA / Music Assistant mid-spin are ignored so
    // the level can't jump back), commands go out at most every 250 ms, and a
    // brisk spin takes bigger steps (lights only; curtains move a fixed step).
    knob(dir) {
      const now = Date.now();
      // smooth knob (4.8.4): slow = half a step, normal = one step, and a gentle
      // 2x only once the knob has been spun fast for a few detents in a row
      // (was 3x / 2x from the first quick detent)
      // slow turn (detents 150 ms+ apart, or the first detent): half a step, for fine control
      kStreak = dir === kLastDir && now - kLastAt < 110 ? kStreak + 1 : 0;
      const fast = kStreak >= 3 ? 2 : dir === kLastDir && now - kLastAt < 150 ? 1 : 0.5;
      kLastDir = dir;
      kLastAt = now;
      // while turning, levels glide between detents instead of jumping
      root.classList.add("knobbing");
      clearTimeout(kGlideT);
      kGlideT = setTimeout(() => root.classList.remove("knobbing"), 450);
      if (current === "lights" && ents.lights) {
        const e = ents.lights[selLight];
        if (!e) return false;
        if (!(e.split(".")[0] === "light" && get(e).dim !== false)) {
          // switch / on-off light: right = on, left = off, first click either way
          const on = dir > 0;
          if (!!get(e).on !== on) {
            patch(e, { on: on });
            throttle("L" + e, () => send("dim", { entity: e, v: on ? 1 : 0 }));
          }
          repaint("lights");
          return true;
        }
        const cur = held("L" + e, () => levelOf(e, "light"));
        const v = clamp(Math.round((cur + dir * KNOB_DIM * fast) * 1000) / 1000, 0, 1);
        hold("L" + e, v);
        patch(e, { on: v > 0, brightness: Math.max(0.01, v) });
        throttle("L" + e, () => send("dim", { entity: e, v: hold("L" + e) }));
        repaint("lights");
        return true;
      }
      if (current === "shades" && ents.shades) {
        const e = ents.shades[selShade];
        if (!e) return false;
        if (e.split(".")[0] !== "cover" || !coverSlides(e)) {
          // a switch (or a curtain shown as a switch): right = on / open, left = off / close
          const open = dir > 0;
          if (!!get(e).on !== open) {
            const isCover = e.split(".")[0] === "cover";
            patch(e, isCover ? { on: open, pos: open ? 100 : 0 } : { on: open });
            throttle("S" + e, () => (isCover ? send("position", { entity: e, v: open ? 1 : 0, dir: dir }) : send("toggle", { entity: e })));
          }
          repaint("shades");
          return true;
        }
        const cur = held("S" + e, () => levelOf(e, "cover"));
        const v = clamp(Math.round((cur + dir * KNOB_SHADE) * 100) / 100, 0, 1);
        hold("S" + e, v);
        patch(e, { pos: Math.round(v * 100), on: v > 0 });
        throttle("S" + e, () => send("position", { entity: e, v: hold("S" + e), dir: dir }));
        repaint("shades");
        return true;
      }
      if (current === "music" && useSP()) {
        const d = sp.activeDevice();
        if (!d) return false;
        const cur = held("SPV", () => (typeof d.volume_percent === "number" ? d.volume_percent : 0));
        const v = clamp(Math.round(cur + dir * 2 * fast), 0, 100);
        hold("SPV", v);
        throttle("SPV", () => sp.volume(hold("SPV")).catch(() => {}));
        repaint("music");
        return true;
      }
      if (current === "music" && maOn && ma.status === "ready") {
        const pl = maTargetPlayer();
        if (!pl) return false;
        const id = pl.player_id;
        const cur = held("M" + id, () => (typeof pl.volume_level === "number" ? pl.volume_level : 0));
        const v = clamp(Math.round(cur + dir * 2 * fast), 0, 100);
        hold("M" + id, v);
        // grouped: the whole zone follows, every speaker at the same level
        throttle("M" + id, () => {
          const lv = hold("M" + id);
          if (groupSize(pl) > 1) matchVolume(zoneIds(pl), lv);
          else ma.cmd("players/cmd/volume_set", { player_id: id, volume_level: lv }).catch(() => {});
        });
        repaint("music");
        return true;
      }
      if (current === "music" && ents.music && ents.music.length) {
        const e = ents.music[mIdx];
        const cur = held("V" + e, () => (typeof get(e).vol === "number" ? get(e).vol : 0));
        const v = clamp(Math.round((cur + dir * 0.02 * fast) * 100) / 100, 0, 1);
        hold("V" + e, v);
        patch(e, { vol: v });
        throttle("V" + e, () => send("volume", { entity: e, v: hold("V" + e) }));
        repaint("music");
        return true;
      }
      if (current === "climate" && ents.climate) {
        const e = climOnly()[climIdx] || climOnly()[0];
        if (!e) return true;
        const s0 = get(e);
        if (typeof s0.temp !== "number") return true;
        const step = typeof s0.step === "number" ? s0.step : 0.5;
        const cur = held("C" + e, () => s0.temp);
        const t = clamp(Math.round((cur + dir * step) * 10) / 10, typeof s0.min === "number" ? s0.min : 7, typeof s0.max === "number" ? s0.max : 35);
        hold("C" + e, t);
        patch(e, { temp: t });
        throttle("C" + e, () => send("temp", { entity: e, v: hold("C" + e) }));
        repaint("climate");
        return true;
      }
      return false;
    },
    knobPress() {
      if (current === "lights" && ents.lights && ents.lights[selLight]) {
        const e = ents.lights[selLight];
        patch(e, { on: !get(e).on });
        send("toggle", { entity: e });
        pages.lights.render();
        return true;
      }
      if (current === "music" && useSP()) {
        const pl = sp.player || {};
        sp.cmd("PUT", pl.is_playing ? "/me/player/pause" : "/me/player/play").catch(() => {});
        return true;
      }
      if (current === "music" && maOn && ma.status === "ready") {
        const pl = maTargetPlayer();
        if (pl) ma.cmd(maState(pl) === "playing" ? "players/cmd/pause" : "players/cmd/play", { player_id: pl.player_id }).catch(() => {});
        return true;
      }
      if (current === "music" && ents.music && ents.music.length) {
        send("media", { entity: ents.music[mIdx], cmd: "play_pause" });
        return true;
      }
      if (current !== "home") {
        go("home");
        return true;
      }
      return false;
    },
  };
}

function pad(n) {
  return (n < 10 ? "0" : "") + n;
}
function cap(s) {
  s = String(s || "").replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function fmtT(t) {
  return Math.round(t * 10) % 10 ? (Math.round(t * 10) / 10).toFixed(1) : String(Math.round(t));
}
function alarmName(v) {
  const m = { disarmed: "Disarmed", armed_away: "Armed Away", armed_home: "Armed Home", armed_night: "Armed Night", armed_vacation: "Armed Vacation", arming: "Arming…", pending: "Entry delay", triggered: "ALARM", unavailable: "Unavailable" };
  return m[v] || cap(v || "Unknown");
}
