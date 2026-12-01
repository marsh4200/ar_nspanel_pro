package za.co.arsmarthome.nspanel

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log

/**
 * HDL S57 only: a tap always brings the screen back, even when the panel page
 * can't.
 *
 * When the panel's screen is "off" (screensaver Off, night screen-off, or HA's
 * screen off), the app holds the backlight at its lowest with a black layer on
 * top, and it is the panel page that wakes on a tap and turns the brightness
 * up. If the page is stuck (its browser engine hung or crashed on the S57's
 * weak graphics chip), nothing turned it back up: a black, "dead" screen with
 * the panel still on, until a reboot.
 *
 * Here, natively: a tap while the page has the screen off starts a 3 s check.
 * If the page hasn't turned the screen back on by then, the app brings back the
 * last brightness itself and reloads the panel page (which starts awake). Each
 * rescue is logged ("ARS57Wake … backlight rescued"), which Home Assistant's
 * Boot check shows under "screen / brightness".
 *
 * Also on the S57, "off" holds the backlight at 1 % (under the black layer)
 * instead of 0: on some panels 0 switches the backlight off in a way it doesn't
 * always come back from. It looks the same: black.
 *
 * Every other panel: nothing here runs.
 */
object S57Wake {
    private const val TAG = "ARS57Wake"
    private const val CHECK_MS = 3000L
    /** "Off" on the S57: lowest backlight, never 0. */
    const val OFF_LEVEL = 0.01f

    private val main = Handler(Looper.getMainLooper())
    private var s57: Boolean? = null

    /** Brightness the page asked for last (0 = screen off), and the last level it was on at. */
    private var pageLevel = 1f
    private var lastOn = 1f
    private var askedAt = 0L // the page set a brightness at (uptime)
    private var tapAt = 0L
    private var checking = false
    private var rescues = 0

    fun active(a: MainActivity): Boolean = s57 ?: S57Gate.isS57(a).also { s57 = it }

    /** The page set the brightness (MainActivity.applyBrightness). */
    fun applied(level: Float) {
        pageLevel = level
        if (level > 0.05f) lastOn = level
        askedAt = SystemClock.uptimeMillis()
    }

    /** Backlight value to use for [level] on this panel. */
    fun windowLevel(a: MainActivity, level: Float): Float =
        if (level <= 0f) (if (active(a)) OFF_LEVEL else 0.0f) else level.coerceIn(0.01f, 1f)

    /** Finger down anywhere (MainActivity.dispatchTouchEvent). */
    fun touched(a: MainActivity) {
        if (!active(a) || pageLevel > 0f || checking) return
        checking = true
        tapAt = SystemClock.uptimeMillis()
        main.postDelayed({ check(a) }, CHECK_MS)
    }

    private fun check(a: MainActivity) {
        checking = false
        if (a.isFinishing) return
        // the page answered the tap (turned the screen on, or set anything since)
        if (pageLevel > 0f || askedAt > tapAt) return
        rescues++
        Log.w(TAG, "screen stayed off 3 s after a tap: backlight rescued to $lastOn, panel page reloaded (rescue $rescues)")
        a.applyBrightness(lastOn)
        val reloadAt = SystemClock.uptimeMillis()
        try {
            a.loadUi()
        } catch (e: Exception) {
            Log.w(TAG, "reload", e)
        }
        // the reloaded page sets its brightness as it starts; if it doesn't
        // within 15 s the browser engine itself is stuck: start the app's screen afresh
        main.postDelayed({
            if (!a.isFinishing && askedAt <= reloadAt) {
                Log.w(TAG, "panel page didn't start after the reload: restarting the panel screen (backlight stays on)")
                a.recreate()
            }
        }, 15000L)
    }
}
