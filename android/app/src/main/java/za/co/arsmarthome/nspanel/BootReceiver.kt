package za.co.arsmarthome.nspanel

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Start the panel UI when the device boots, and again after an app update. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action == Intent.ACTION_BOOT_COMPLETED || action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            AkuOff.run(context)
            BootTweaks.run()
            S57Screen.hold(context) // HDL S57 taken over: sleep timer off from boot on
            val i = Intent(context, MainActivity::class.java)
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            context.startActivity(i)
        }
    }
}
