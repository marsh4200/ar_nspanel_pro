package za.co.arsmarthome.nspanel

import android.os.Build

/**
 * Recognised panel hardware.
 *
 * ADDITIVE ONLY. This object exists so a consumer tablet pressed into service
 * as a panel can be *recognised* and given tablet-friendly defaults. It must
 * never change behaviour on the purpose-built panels (Sonoff NSPanel Pro, the
 * Akubela/Akuvox PHX1, the HDL Source 7 / Source 10): every property here is
 * false / null on those, so the existing code paths run exactly as before.
 *
 * The vendor-specific layers (AkuOff, BootTweaks) gate themselves on root
 * (`/system/xbin/su`), which a stock Samsung tablet does not have, so they are
 * already automatic no-ops here — nothing in those files is touched.
 */
object Device {

    /**
     * Samsung Galaxy Tab A7 Lite — `SM-T220` (Wi-Fi) and `SM-T225` (LTE).
     * Both report manufacturer "samsung". Matched on the model prefix so a
     * regional variant suffix (e.g. `SM-T220N`) still counts.
     */
    val isGalaxyTabA7Lite: Boolean by lazy {
        (Build.MANUFACTURER ?: "").equals("samsung", ignoreCase = true) &&
            Regex("^SM-T22[05]").containsMatchIn(Build.MODEL ?: "")
    }

    /**
     * Shelly Wall Display: every model is "SAWD-…" (X2i = SAWD-5A1XX10EU0,
     * X1i, XL, U1, D1, …). The X2i is Android 11 on a Rockchip RK3326,
     * 1440x720. Only the Shelly rescue (Shelly.kt) looks at this.
     */
    val isShellyWallDisplay: Boolean by lazy {
        (Build.MODEL ?: "").uppercase().startsWith("SAWD-") ||
            (Build.MANUFACTURER ?: "").contains("shelly", ignoreCase = true)
    }

    /**
     * Shelly Wall Display XL: SAWD-3A1XE10EU2 (EU; other regions differ only in
     * the suffix). 10.1" 1280x752, Rockchip RK3566 (Mali-G52), 2 GB, Android 11,
     * one 5 A relay, SW input, and 4 push buttons on the front (by default
     * volume up / volume down / relay on / relay off in Shelly's own app).
     * Matched on "SAWD-3A" so a regional suffix still counts.
     */
    val isShellyWallDisplayXL: Boolean by lazy {
        isShellyWallDisplay && (Build.MODEL ?: "").uppercase().startsWith("SAWD-3A")
    }

    /**
     * Which Shelly Wall Display this is, for the panel UI and Home Assistant:
     * "xl", "x2i", or "other" (X1i, U1, …). Null on every non-Shelly panel.
     */
    val shellyModel: String?
        get() = when {
            !isShellyWallDisplay -> null
            isShellyWallDisplayXL -> "xl"
            (Build.MODEL ?: "").uppercase().startsWith("SAWD-5A") -> "x2i"
            else -> "other"
        }

    /**
     * A general-purpose Android tablet acting as a panel, as opposed to a
     * wall-panel appliance. Today that is only the Tab A7 Lite; add future
     * tablets here so the rest of the app needs no new branches.
     */
    val isTabletPanel: Boolean
        get() = isGalaxyTabA7Lite

    /**
     * Short hardware tag reported to Home Assistant in `sys/info` so the setup
     * screen can name the panel. Null on every existing device, which keeps
     * their info payload byte-for-byte unchanged.
     */
    val hardwareTag: String?
        get() = when {
            isGalaxyTabA7Lite -> "galaxy_tab_a7_lite"
            isShellyWallDisplay -> "shelly_wall_display"
            else -> null
        }
}
