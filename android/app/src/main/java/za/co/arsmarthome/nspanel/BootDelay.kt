package za.co.arsmarthome.nspanel

import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.provider.Settings

/**
 * After the panel reboots (a power cut, a restart), wait [SECONDS] on a plain
 * "Starting…" countdown before the panel UI starts, so Android, Wi-Fi and the
 * network have settled first.
 *
 * Only once per boot: an app update, a restart of the app or a reinstall opens
 * the panel straight away, as before. The HDL S57 is left out: it has its own
 * wait ([S57Gate]).
 *
 * "Once per boot": Android 7+ counts its boots (Settings.Global.BOOT_COUNT), so
 * the app remembers the last boot it counted down on. Android 5 / 6 have no
 * boot count: there it counts down when the app starts within the first
 * [EARLY_MS] after Android started.
 */
object BootDelay {
    const val SECONDS = 10
    private const val PREFS = "bootdelay"
    private const val EARLY_MS = 5 * 60_000L

    @Volatile
    private var done = false

    /** Count down before starting the panel UI? Marks this boot as counted. */
    fun needed(c: Context): Boolean {
        if (done) return false
        done = true // once per app process, whatever the answer
        if (S57Gate.isS57(c)) return false
        val prefs = c.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val boot = bootCount(c)
        if (boot != null) {
            val last = prefs.getInt("lastBoot", -1)
            if (last == boot) return false
            prefs.edit().putInt("lastBoot", boot).commit()
            // First start of this app version that has the countdown (just
            // updated): only count down if Android really did just start.
            if (last == -1) return SystemClock.elapsedRealtime() < EARLY_MS
            return true
        }
        return SystemClock.elapsedRealtime() < EARLY_MS
    }

    private fun bootCount(c: Context): Int? {
        if (Build.VERSION.SDK_INT < 24) return null
        return try {
            Settings.Global.getInt(c.contentResolver, Settings.Global.BOOT_COUNT)
        } catch (e: Exception) {
            null
        }
    }
}
