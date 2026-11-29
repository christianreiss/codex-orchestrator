package io.uggs.orchestrator.harness

import android.os.ParcelFileDescriptor
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.rules.TestRule
import org.junit.runner.Description
import org.junit.runners.model.Statement

/**
 * Runs a test in a given window: [widthDp] × [heightDp] at [densityDpi], [fontScale], and optionally the
 * system dark mode. Uses `wm size`, `wm density`, `settings put system font_scale` and `cmd uimode night`;
 * everything is restored in `finally`, also when the test fails. Null keeps the device's value.
 */
class DisplayRule(
    private val widthDp: Int? = null,
    private val heightDp: Int? = null,
    private val densityDpi: Int = 420,
    private val fontScale: Float? = null,
    private val dark: Boolean? = null,
) : TestRule {
    override fun apply(base: Statement, description: Description): Statement = object : Statement() {
        override fun evaluate() {
            val oldScale = shell("settings get system font_scale").trim().takeIf { it.isNotEmpty() && it != "null" } ?: "1.0"
            val oldNight = shell("cmd uimode night").substringAfter(':', "").trim()
            try {
                if (widthDp != null && heightDp != null) {
                    shell("wm size ${widthDp * densityDpi / 160}x${heightDp * densityDpi / 160}")
                    shell("wm density $densityDpi")
                }
                fontScale?.let { shell("settings put system font_scale $it") }
                dark?.let { shell("cmd uimode night ${if (it) "yes" else "no"}") }
                if (widthDp != null || fontScale != null || dark != null) Thread.sleep(800)
                base.evaluate()
            } finally {
                if (widthDp != null && heightDp != null) { shell("wm size reset"); shell("wm density reset") }
                if (fontScale != null) shell("settings put system font_scale $oldScale")
                if (dark != null) shell("cmd uimode night ${if (oldNight == "yes") "yes" else "no"}")
            }
        }
    }

    companion object {
        fun shell(command: String): String =
            ParcelFileDescriptor.AutoCloseInputStream(InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand(command)).use { String(it.readBytes()) }
    }
}
