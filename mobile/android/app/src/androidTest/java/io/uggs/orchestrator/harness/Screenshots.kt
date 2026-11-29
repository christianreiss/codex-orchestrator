package io.uggs.orchestrator.harness

import android.os.SystemClock
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.test.platform.app.InstrumentationRegistry

/**
 * Saves the screen as `/data/local/tmp/companion-<name><suffix>.png` (pull with adb). The instrumentation
 * argument `screenshotSuffix` tells runs apart (e.g. `-dark-phone`); `screenshots=false` skips them.
 */
fun ComposeTestRule.screenshot(name: String) {
    val args = InstrumentationRegistry.getArguments()
    if (args.getString("screenshots") == "false") return
    waitForIdle()
    SystemClock.sleep(450) // Window and banner animations settle first.
    DisplayRule.shell("screencap -p /data/local/tmp/companion-$name${args.getString("screenshotSuffix", "")}.png")
}

/**
 * Waits until a node tagged [tag] exists. On timeout the screen is saved as `companion-failure-<tag>.png`
 * (even with `screenshots=false`), so a failed run shows what was there instead.
 */
fun ComposeTestRule.waitForTag(tag: String, timeout: Long = 15_000) {
    try {
        waitUntil(timeout) { onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
    } catch (e: ComposeTimeoutException) {
        DisplayRule.shell("screencap -p /data/local/tmp/companion-failure-$tag.png")
        throw AssertionError("No node tagged \"$tag\" after $timeout ms; screen saved as companion-failure-$tag.png", e)
    }
}
