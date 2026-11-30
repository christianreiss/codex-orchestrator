package io.uggs.orchestrator.harness

import android.os.SystemClock
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.SemanticsMatcher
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
    // The keyboard slides in frame by frame while Compose counts as idle and the root insets already report
    // its final height, so a shot could catch the composer still under it (AN7 R1-24): wait until no node moves.
    waitForStillLayout()
    SystemClock.sleep(300) // Window and banner fades settle too.
    DisplayRule.shell("screencap -p /data/local/tmp/companion-$name${args.getString("screenshotSuffix", "")}.png")
}

/** Polls every node's bounds until two consecutive readings 150 ms apart match the one before (at most [timeoutMs]). */
fun ComposeTestRule.waitForStillLayout(timeoutMs: Long = 4_000) {
    val end = SystemClock.uptimeMillis() + timeoutMs
    var last: List<Rect>? = null
    var stable = 0
    while (SystemClock.uptimeMillis() < end) {
        val now = runCatching { onAllNodes(SemanticsMatcher("any node") { true }).fetchSemanticsNodes(atLeastOneRootRequired = false).map { it.boundsInWindow } }.getOrNull()
        if (now != null && now == last) { if (++stable >= 2) return } else stable = 0
        last = now
        SystemClock.sleep(150)
    }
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
