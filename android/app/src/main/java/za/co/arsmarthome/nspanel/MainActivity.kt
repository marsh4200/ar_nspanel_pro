package za.co.arsmarthome.nspanel

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.graphics.Color
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.InputDevice
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.widget.FrameLayout

/**
 * Full-screen kiosk hosting the panel UI in a [PanelEngine]: Android's
 * WebView (standard build) or Chrome via a local bridge (legacy build, Android 5).
 *
 * The UI is the web app the integration ships (www/app). It boots from the copy
 * bundled in this APK (works with HA down), or from Home Assistant when a UI URL
 * is set in the panel's setup screen — then a UI update needs no APK update.
 * Everything hardware-related (backlight, sensors, screenshots, licence) is
 * exposed to it through [NativeBridge] as `window.ARNative`.
 */
@androidx.media3.common.util.UnstableApi
class MainActivity : Activity(), SensorEventListener {

    lateinit var engine: PanelEngine
        private set
    private lateinit var blackout: View
    private lateinit var bridge: NativeBridge
    private val main = Handler(Looper.getMainLooper())
    private var sensors: SensorManager? = null
    private var lastLightAt = 0L
    private var lastLux = -1f
    private var returnButton: View? = null
    /** RTSP cameras laid over the page (Elegant cameras page). */
    lateinit var rtsp: RtspCams

    /**
     * While another app (Spotify) is open, float a small "Panel" button over it:
     * the Source 10 has no navigation bar, so this is the way back. Needs the
     * overlay permission the installer grants (appops SYSTEM_ALERT_WINDOW).
     */
    fun showReturnButton() {
        if (returnButton != null) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !android.provider.Settings.canDrawOverlays(this)) return
        val wm = applicationContext.getSystemService(Context.WINDOW_SERVICE) as WindowManager
        val d = resources.displayMetrics.density
        val btn = android.widget.TextView(applicationContext).apply {
            text = "\u2039  Panel"
            setTextColor(Color.parseColor("#2a1a06"))
            textSize = 16f
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            setPadding((18 * d).toInt(), (10 * d).toInt(), (20 * d).toInt(), (10 * d).toInt())
            background = android.graphics.drawable.GradientDrawable().apply {
                cornerRadius = 999f
                setColor(Color.parseColor("#f2b866"))
            }
            elevation = 8 * d
            setOnClickListener {
                startActivity(
                    android.content.Intent(applicationContext, MainActivity::class.java).addFlags(
                        android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_REORDER_TO_FRONT,
                    ),
                )
            }
        }
        @Suppress("DEPRECATION")
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            WindowManager.LayoutParams.TYPE_PHONE
        }
        val lp = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
            android.graphics.PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = android.view.Gravity.BOTTOM or android.view.Gravity.START
            x = (16 * d).toInt()
            y = (16 * d).toInt()
        }
        try {
            wm.addView(btn, lp)
            returnButton = btn
        } catch (e: Exception) {
            returnButton = null
        }
    }

    private fun hideReturnButton() {
        val b = returnButton ?: return
        returnButton = null
        try {
            (applicationContext.getSystemService(Context.WINDOW_SERVICE) as WindowManager).removeView(b)
        } catch (e: Exception) {
            // already gone
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "AddJavascriptInterface")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(
            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or
                WindowManager.LayoutParams.FLAG_FULLSCREEN or
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON,
        )

        // Crashed during the last start (no ADB to read why)? Show the report instead.
        StartupGuard.install(this)
        val failed = StartupGuard.previousFailure(this)
        if (failed != null) {
            StartupGuard.show(this, failed)
            return
        }
        S57Screen.hold(this) // HDL S57 taken over: Android never puts the screen to sleep
        // HDL S57: let the panel finish installing / optimising before the
        // browser engine starts (it froze the screen when started in the middle)
        if (S57Gate.needed(this)) {
            waitForS57()
            return
        }
        // Every other panel, after a reboot: a 10 s "Starting…" countdown first
        if (BootDelay.needed(this)) {
            bootCountdown()
            return
        }
        startPanel()
    }

    /**
     * After a reboot (every panel but the S57): "Welcome to your smart home",
     * a 10 → 0 countdown with a thin amber line filling up, and "AR Smart Home
     * Automation" at the bottom. Black, quiet, then the panel UI. Plain Android
     * views, sized from the screen so it looks the same on every panel.
     */
    private fun bootCountdown() {
        val dm = resources.displayMetrics
        // the design is drawn on a 320 px square: scale it to this screen
        val u = Math.min(dm.widthPixels, dm.heightPixels) / 320f
        fun px(v: Float) = (v * u).toInt()
        val unitPx = android.util.TypedValue.COMPLEX_UNIT_PX
        val light = android.graphics.Typeface.create("sans-serif-light", android.graphics.Typeface.NORMAL)
        val thin = android.graphics.Typeface.create("sans-serif-thin", android.graphics.Typeface.NORMAL)
        val cream = Color.parseColor("#f0ece4")
        val amber = Color.parseColor("#f2b866")
        val wrap = FrameLayout.LayoutParams.WRAP_CONTENT

        val root = FrameLayout(this)
        root.setBackgroundColor(Color.BLACK)

        val welcome = android.widget.TextView(this).apply {
            text = "Welcome to your\nsmart home"
            setTextColor(cream)
            setTextSize(unitPx, 24 * u)
            typeface = light
            gravity = android.view.Gravity.CENTER
            setLineSpacing(0f, 1.15f)
        }
        root.addView(welcome, FrameLayout.LayoutParams(wrap, wrap, android.view.Gravity.TOP or android.view.Gravity.CENTER_HORIZONTAL).apply { topMargin = px(34f) })

        val middle = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            gravity = android.view.Gravity.CENTER_HORIZONTAL
        }
        val label = android.widget.TextView(this).apply {
            text = "STARTING IN"
            setTextColor(Color.parseColor("#8a8a8a"))
            setTextSize(unitPx, 11 * u)
            letterSpacing = 0.32f
        }
        val number = android.widget.TextView(this).apply {
            setTextColor(cream)
            setTextSize(unitPx, 76 * u)
            typeface = thin
            gravity = android.view.Gravity.CENTER
            includeFontPadding = false
        }
        val track = FrameLayout(this).apply { setBackgroundColor(Color.parseColor("#222222")) }
        val fill = View(this).apply {
            setBackgroundColor(amber)
            pivotX = 0f
            scaleX = 0f
        }
        track.addView(fill, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        middle.addView(label, android.widget.LinearLayout.LayoutParams(wrap, wrap))
        middle.addView(number, android.widget.LinearLayout.LayoutParams(wrap, wrap).apply { topMargin = px(12f); bottomMargin = px(16f) })
        middle.addView(track, android.widget.LinearLayout.LayoutParams(px(120f), Math.max(1, px(2f))))
        root.addView(middle, FrameLayout.LayoutParams(wrap, wrap, android.view.Gravity.CENTER).apply { topMargin = px(44f) })

        val brand = android.widget.TextView(this).apply {
            text = "AR SMART HOME AUTOMATION"
            setTextColor(amber)
            setTextSize(unitPx, 11 * u)
            letterSpacing = 0.18f
        }
        root.addView(brand, FrameLayout.LayoutParams(wrap, wrap, android.view.Gravity.BOTTOM or android.view.Gravity.CENTER_HORIZONTAL).apply { bottomMargin = px(22f) })

        setContentView(root)
        immersive()
        // Shelly 2.6+ "AR on top": keep this screen in front of Shelly's own from
        // the start (no-op on every other panel, and when that mode is off)
        ShellyWatch.start(this)

        val total = BootDelay.SECONDS * 1000L
        fill.animate().scaleX(1f).setDuration(total).setInterpolator(android.view.animation.LinearInterpolator()).start()
        val startAt = android.os.SystemClock.uptimeMillis()
        val tick = object : Runnable {
            override fun run() {
                if (isFinishing || (Build.VERSION.SDK_INT >= 17 && isDestroyed)) return
                val left = total - (android.os.SystemClock.uptimeMillis() - startAt)
                if (left > 0) {
                    number.text = ((left + 999) / 1000).toString() // 10 … 1
                    main.postAtTime(this, startAt + total - ((left - 1) / 1000) * 1000)
                    return
                }
                number.text = "0"
                fill.scaleX = 1f
                // let the 0 show a moment, then the panel UI
                main.postDelayed({
                    if (isFinishing || (Build.VERSION.SDK_INT >= 17 && isDestroyed)) return@postDelayed
                    startPanel()
                    if (panelResumed) resumePanel() // onResume already ran (and skipped the panel) while counting
                }, 400)
            }
        }
        tick.run()
    }

    /** Plain "Starting…" screen (no browser) until [S57Gate] says the S57 is quiet. */
    private fun waitForS57() {
        val d = resources.displayMetrics.density
        val msg = android.widget.TextView(this).apply {
            text = "Starting…"
            setTextColor(Color.parseColor("#d0d0d0"))
            textSize = 16f
            gravity = android.view.Gravity.CENTER
            setPadding((24 * d).toInt(), 0, (24 * d).toInt(), 0)
        }
        val waitRoot = FrameLayout(this)
        waitRoot.setBackgroundColor(Color.BLACK)
        waitRoot.addView(msg, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        setContentView(waitRoot)
        Thread {
            S57Gate.waitQuiet(this) { line -> main.post { msg.text = "Starting…\n\n$line" } }
            main.post {
                if (isFinishing || (Build.VERSION.SDK_INT >= 17 && isDestroyed)) return@post
                startPanel()
                if (panelResumed) resumePanel() // onResume already ran (and skipped the panel) while waiting
            }
        }.apply { name = "ar-s57-gate" }.start()
    }

    private fun startPanel() {
        StartupGuard.stage(this, "creating the ${Engines.BUILD} browser engine")
        bridge = NativeBridge(this)
        engine = Engines.create(this, bridge)
        StartupGuard.stage(this, "engine created; network and services")
        // LAN cable first: with a cable in, everything goes over it, not Wi-Fi
        LanFirst.start(this, { brokerHost() }) { via -> emit("network", "{\"via\":\"$via\"}") }
        Wifi.hold(this) // Wi-Fi radio out of power-save: no late answers that look like a drop
        grantMic()
        AkuOff.run(this) // Akubela taken over: stop its own services again
        BootTweaks.run() // "Optimise panel": stop what the boot files start again

        blackout = View(this)
        blackout.setBackgroundColor(Color.BLACK)
        blackout.visibility = View.GONE
        blackout.isClickable = false // touches fall through to the WebView (that is how it wakes)

        val root = FrameLayout(this)
        root.setBackgroundColor(Color.BLACK)
        root.addView(engine.view, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        root.addView(blackout, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        setContentView(root)
        rtsp = RtspCams(this, root, blackout)
        immersive()
        StartupGuard.stage(this, "loading the panel UI")
        loadUi()

        sensors = getSystemService(Context.SENSOR_SERVICE) as SensorManager?
        AdbHelper.keepOn(this) // no-op until HA's installer granted WRITE_SECURE_SETTINGS
        Updater.markInstalledIfUpdated(this) // "installing" before a restart = it worked
    }

    fun loadUi() {
        val url = bridge.uiUrl()
        if (url.isNullOrBlank()) {
            engine.load(BUNDLED_UI)
            return
        }
        // http UI: run a copy on the panel so the intercom may use the mic
        Thread {
            val go = UiCache.resolve(this, url)
            main.post { engine.load(go) }
        }.start()
    }

    /** The "Load UI from" address in the panel settings, or null (read only). */
    fun uiUrlSetting(): String? = try {
        val s = getSharedPreferences("panel", Context.MODE_PRIVATE).getString("settings", "{}") ?: "{}"
        ((MiniJson.parse(s) as? Map<*, *>)?.get("uiUrl") as? String)?.trim()?.takeIf { it.isNotEmpty() }
    } catch (e: Exception) {
        null
    }

    /** The MQTT broker's host and port from the panel settings (ws://host:port). */
    private fun brokerHost(): Pair<String, Int>? = try {
        val b = (MiniJson.parse(bridge.getSettings()) as? Map<*, *>)?.get("brokerUrl") as? String
        if (b.isNullOrBlank()) null else {
            val u = java.net.URI(b.trim())
            val port = if (u.port > 0) u.port else if (u.scheme.equals("wss", true)) 443 else 80
            if (u.host.isNullOrBlank()) null else Pair(u.host, port)
        }
    } catch (e: Exception) {
        null
    }

    private var panelResumed = false

    override fun onResume() {
        super.onResume()
        panelResumed = true
        resumePanel()
    }

    private fun resumePanel() {
        if (!::engine.isInitialized) return // start-up report / S57 "Starting…" on screen
        current = this
        hideReturnButton()
        immersive()
        Kiosk.lock(this) // only when HA made the app device owner
        Shelly.holdScreen(this) // Shelly taken over: no Android auto-brightness / sleep timer
        S57Screen.hold(this) // HDL S57 taken over: no Android sleep timer, screen held on
        ShellyRelay.start(this) // Shelly: built-in relay after a power cut, wall switch (when on)
        BacklightGuard.start(this) // Shelly: put the backlight back when something else dims it
        ShellyWatch.start(this) // Shelly 2.6+: keep the panel in front of Shelly's screen
        emit("resume", "{}")
        engine.onResume()
        sensors?.let { sm ->
            sm.getDefaultSensor(Sensor.TYPE_LIGHT)?.let { sm.registerListener(this, it, SensorManager.SENSOR_DELAY_NORMAL) }
            if (proximityOk) sm.getDefaultSensor(Sensor.TYPE_PROXIMITY)?.let { sm.registerListener(this, it, SensorManager.SENSOR_DELAY_NORMAL) }
        }
    }

    /** HDL Source 10 (RK3566): while the proximity sensor is on, its driver writes
     *  ~30 kernel log lines a second, and the kernel's log reader then crashes
     *  the whole panel (kernel panic, reboot). So it stays off there. */
    private val proximityOk: Boolean
        get() = !(Build.MODEL ?: "").contains("RK3566", ignoreCase = true)
    override fun onStop() {
        BacklightGuard.stop()
        // nothing plays behind another app or a switched-off screen; the page
        // asks for its cameras again when it comes back ("resume")
        if (::rtsp.isInitialized) rtsp.hideAll()
        super.onStop()
    }

    override fun onPause() {
        // A wall panel has nothing else to show; keep the sensors running even
        // if something briefly covers the activity (a system dialog).
        panelResumed = false
        super.onPause()
    }

    override fun onDestroy() {
        if (current === this) current = null
        hideReturnButton()
        sensors?.unregisterListener(this)
        LanFirst.stop(this)
        Wifi.release()
        if (::engine.isInitialized) engine.destroy()
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) immersive()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        // Kiosk: back does nothing.
    }

    @Suppress("DEPRECATION")
    private fun immersive() {
        if (Build.VERSION.SDK_INT >= 30) {
            window.insetsController?.let {
                it.hide(WindowInsets.Type.statusBars() or WindowInsets.Type.navigationBars())
                it.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            }
        } else {
            window.decorView.systemUiVisibility = (
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
                    View.SYSTEM_UI_FLAG_FULLSCREEN or
                    View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                    View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                    View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                )
        }
    }

    // --- hardware knob / keys ------------------------------------------------------

    /**
     * Physical keys (e.g. the HDL Source 10 knob) go to the page as "key"
     * events instead of the system, so the panel can turn them into Home
     * Assistant events — no Key Mapper needed. Soft-keyboard keys (setup
     * screen typing) and the system keys pass through untouched.
     */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.deviceId == KeyCharacterMap.VIRTUAL_KEYBOARD || isSystemKey(event.keyCode)) {
            return super.dispatchKeyEvent(event)
        }
        val action = when (event.action) {
            KeyEvent.ACTION_DOWN -> "down"
            KeyEvent.ACTION_UP -> "up"
            else -> return true
        }
        emit(
            "key",
            "{\"code\":${event.keyCode},\"name\":${MiniJson.quote(KeyEvent.keyCodeToString(event.keyCode))}," +
                "\"action\":\"$action\",\"repeat\":${event.repeatCount}}",
        )
        return true
    }

    private fun isSystemKey(code: Int): Boolean = when (code) {
        KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_HOME, KeyEvent.KEYCODE_POWER,
        KeyEvent.KEYCODE_APP_SWITCH, KeyEvent.KEYCODE_WAKEUP, KeyEvent.KEYCODE_SLEEP -> true
        else -> false
    }

    // --- Shelly Wall Display: keep holding the top-left corner 10 s = rescue screen --------
    // (3 s opens the panel's setup screen, which has the same button.)
    // Native, so it works even when the panel page is blank or broken.

    private val shellyHold = Runnable { Shelly.showRescue(this) }
    private var shellyHolding = false

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        if (ev.actionMasked == MotionEvent.ACTION_DOWN) {
            BacklightGuard.touched(this)
            S57Wake.touched(this) // S57: a tap brings the screen back even if the page can't
        }
        if (Shelly.isShelly(this)) {
            val corner = Shelly.CORNER_DP * resources.displayMetrics.density
            val inCorner = ev.pointerCount == 1 && ev.x <= corner && ev.y <= corner
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> if (inCorner) {
                    shellyHolding = true
                    main.postDelayed(shellyHold, Shelly.HOLD_MS)
                }
                MotionEvent.ACTION_MOVE -> if (shellyHolding && !inCorner) {
                    shellyHolding = false
                    main.removeCallbacks(shellyHold)
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> if (shellyHolding) {
                    shellyHolding = false
                    main.removeCallbacks(shellyHold)
                }
            }
        }
        return super.dispatchTouchEvent(ev)
    }

    /** Rotary encoders (and scroll wheels) report turns as scroll motion. */
    override fun dispatchGenericMotionEvent(ev: MotionEvent): Boolean {
        if (ev.action == MotionEvent.ACTION_SCROLL && !ev.isFromSource(InputDevice.SOURCE_TOUCHSCREEN)) {
            var v = if (Build.VERSION.SDK_INT >= 26) ev.getAxisValue(MotionEvent.AXIS_SCROLL) else 0f
            if (v == 0f) v = ev.getAxisValue(MotionEvent.AXIS_VSCROLL)
            if (v == 0f) v = ev.getAxisValue(MotionEvent.AXIS_HSCROLL)
            if (v != 0f) {
                emit("scroll", "{\"value\":$v}")
                return true
            }
        }
        return super.dispatchGenericMotionEvent(ev)
    }

    // --- called by the bridge (on the UI thread) ------------------------------

    /** 0..1; 0 = backlight off (plus a black view so nothing leaks through). */
    fun applyBrightness(level: Float) {
        if (!::blackout.isInitialized) return // S57 still on its "Starting…" screen
        if (::engine.isInitialized && engine.applyBrightness(level)) return // UI shown by another app (Chrome)
        S57Wake.applied(level)
        val lp = window.attributes
        lp.screenBrightness = S57Wake.windowLevel(this, level) // S57: "off" = 1 % under the black layer, never 0
        window.attributes = lp
        blackout.visibility = if (level <= 0f) View.VISIBLE else View.GONE
        BacklightGuard.applied(this, level) // Shelly: keep it there (something else writes the backlight)
    }

    fun keepOn(on: Boolean) {
        if (::engine.isInitialized && engine.keepScreenOn(on)) return
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    /** Device owner (kiosk): grant itself the microphone, so a call never asks. */
    private fun grantMic() {
        if (!Kiosk.isOwner(this) || Build.VERSION.SDK_INT < 23) return // older Android: granted at install
        try {
            val d = getSystemService(Context.DEVICE_POLICY_SERVICE) as android.app.admin.DevicePolicyManager
            d.setPermissionGrantState(
                android.content.ComponentName(this, KioskAdmin::class.java), packageName,
                android.Manifest.permission.RECORD_AUDIO, android.app.admin.DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED,
            )
        } catch (e: Exception) {
            android.util.Log.w("ARPanel", "mic grant failed", e)
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (::engine.isInitialized) engine.onPermissionsResult(requestCode, grantResults)
    }

    fun hasSensor(type: Int): Boolean =
        (type != Sensor.TYPE_PROXIMITY || proximityOk) && sensors?.getDefaultSensor(type) != null

    /** Deliver an event to the page: window.__arNative.emit(type, json). */
    fun emit(type: String, json: String) {
        if (::engine.isInitialized) engine.emit(type, json)
    }

    fun eval(js: String) {
        if (::engine.isInitialized) engine.eval(js)
    }

    // --- sensors ------------------------------------------------------------------

    override fun onSensorChanged(event: SensorEvent) {
        when (event.sensor.type) {
            Sensor.TYPE_LIGHT -> {
                val lux = event.values[0]
                val now = System.currentTimeMillis()
                // throttle: the UI only needs trends (auto-brightness + a sensor)
                if (now - lastLightAt < 1000 && Math.abs(lux - lastLux) < 5) return
                lastLightAt = now
                lastLux = lux
                emit("light", "{\"lux\":$lux}")
            }
            Sensor.TYPE_PROXIMITY -> {
                emit("proximity", "{\"value\":${event.values[0]},\"max\":${event.sensor.maximumRange}}")
            }
        }
    }

    override fun onAccuracyChanged(sensor: Sensor, accuracy: Int) {}

    companion object {
        /** The running panel screen, for the kiosk lock/unlock broadcast. */
        @Volatile
        var current: MainActivity? = null

        const val BUNDLED_UI = "file:///android_asset/app/index.html"
    }
}
