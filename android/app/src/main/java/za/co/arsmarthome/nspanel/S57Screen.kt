package za.co.arsmarthome.nspanel

import android.content.Context
import android.content.pm.PackageManager
import android.database.ContentObserver
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.Log

/**
 * HDL S57 only: the screen never goes to sleep while the AR app has the panel.
 *
 * With WallApp off ("Use AR app (HDL off)"), Android's own sleep timer was
 * still set. When it ran out Android put the panel to sleep: the screen went
 * blank, the lights on the back stayed on, and a tap could not wake it (only a
 * power / wake key does, and the S57 has none), so only a reboot brought it
 * back. In Chrome mode the app also never held the screen on, because Chrome,
 * not this app, is in front.
 *
 * Here, every time the app starts or comes back (boot included):
 *  * Android's sleep timer is set to 30 minutes (not "never": that set HDL's
 *    screen service spinning, see TIMEOUT_MS), and set back whenever anything
 *    changes it (HDL's boot scripts restore settings at boot);
 *  * a screen wake lock is held, so Android keeps the screen on whichever
 *    engine draws the panel (Chrome or the WebView).
 * The panel page still does its own dimming / "screen off" (brightness 0 and a
 * black layer, which a tap wakes): that is not Android's sleep.
 *
 * Only while WallApp is switched off (taken over). With WallApp on, HDL is in
 * charge and nothing here runs. Every other panel: nothing here runs.
 * Writing the setting needs WRITE_SETTINGS, which HA's S57 takeover / update
 * allows (appops); the wake lock works without it.
 */
object S57Screen {
    private const val TAG = "ARS57Screen"
    private const val WALLAPP = "com.example.wallapp"
    /** Android's sleep timer on the S57: 30 minutes, never the maximum.
     *  HDL's own screen service (in system_server) works from this value, and
     *  with Int.MAX_VALUE ("never") its timer thread spun non-stop: a whole
     *  core at full speed day and night, the chip hot, and the panel froze.
     *  30 minutes keeps that service idle; the wake lock below is what keeps
     *  the screen on, so Android still never puts it to sleep. */
    const val TIMEOUT_MS = 1800000

    private var obs: ContentObserver? = null
    private var wake: PowerManager.WakeLock? = null

    /** An S57 with HDL's WallApp switched off: the AR app has the panel. */
    fun active(c: Context): Boolean {
        if (!S57Gate.isS57(c)) return false
        return try {
            val s = c.packageManager.getApplicationEnabledSetting(WALLAPP)
            s == PackageManager.COMPONENT_ENABLED_STATE_DISABLED ||
                s == PackageManager.COMPONENT_ENABLED_STATE_DISABLED_USER
        } catch (e: Exception) {
            false
        }
    }

    /** Start / resume: hold the screen on (S57 taken over only). */
    private var reported = false

    fun hold(c: Context) {
        val app = c.applicationContext
        if (!active(app)) {
            if (S57Gate.isS57(app) && !reported) {
                reported = true
                Log.w(TAG, "S57 screen: not held, HDL's WallApp is switched on (run \"Use AR app (HDL off)\"): Android's screen_off_timeout can put it to sleep")
            }
            release(app) // WallApp was switched back on: HDL is in charge again
            return
        }
        holdWake(app)
        if (!canWrite(app)) {
            Log.w(TAG, "S57 screen: held on, but can't change screen_off_timeout (WRITE_SETTINGS not allowed: run HA's S57 takeover / update again)")
            return
        }
        enforce(app)
        if (!reported) {
            reported = true
            val t = try { Settings.System.getInt(app.contentResolver, Settings.System.SCREEN_OFF_TIMEOUT, 0) } catch (e: Exception) { -1 }
            Log.i(TAG, "S57 screen: held on, screen_off_timeout=$t (should be $TIMEOUT_MS)")
        }
        if (obs != null) return
        val o = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                if (active(app)) enforce(app)
            }
        }
        try {
            app.contentResolver.registerContentObserver(Settings.System.getUriFor(Settings.System.SCREEN_OFF_TIMEOUT), false, o)
            obs = o
        } catch (e: Exception) {
            Log.w(TAG, "sleep timer observer", e)
        }
    }

    private fun canWrite(c: Context): Boolean =
        Build.VERSION.SDK_INT < 23 || Settings.System.canWrite(c)

    private fun enforce(c: Context) {
        try {
            val cr = c.contentResolver
            val now = Settings.System.getInt(cr, Settings.System.SCREEN_OFF_TIMEOUT, 0)
            if (now != TIMEOUT_MS) {
                Settings.System.putInt(cr, Settings.System.SCREEN_OFF_TIMEOUT, TIMEOUT_MS)
                Log.i(TAG, "Android sleep timer was ${now / 1000} s: set to ${TIMEOUT_MS / 60000} min (screen held on by the wake lock)")
            }
        } catch (e: Exception) {
            Log.w(TAG, "sleep timer", e)
        }
    }

    @Suppress("DEPRECATION")
    private fun holdWake(c: Context) {
        try {
            val w = wake ?: (c.getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ON_AFTER_RELEASE, "ar:s57screen")
                .apply { setReferenceCounted(false) }
                .also { wake = it }
            if (!w.isHeld) {
                w.acquire()
                Log.i(TAG, "screen held on")
            }
        } catch (e: Exception) {
            Log.w(TAG, "wake lock", e)
        }
    }

    private fun release(c: Context) {
        obs?.let {
            try {
                c.contentResolver.unregisterContentObserver(it)
            } catch (e: Exception) {
            }
        }
        obs = null
        try {
            wake?.let { if (it.isHeld) it.release() }
        } catch (e: Exception) {
        }
    }
}
