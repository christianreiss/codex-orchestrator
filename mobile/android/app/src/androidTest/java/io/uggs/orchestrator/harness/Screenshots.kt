package io.uggs.orchestrator.harness

import android.os.SystemClock
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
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
    val file = "companion-$name${args.getString("screenshotSuffix", "")}"
    DisplayRule.shell("screencap -p /data/local/tmp/$file.png")
    // Must-fix 9: every frame is also a touch-target measurement. Each control that reacts to a tap and is fully on
    // screen must offer at least 48 x 48 dp of touch area (its touch bounds, which include Material's minimum
    // interactive padding). The measurement is written beside the frame and fails the test that took it.
    val (checked, small) = touchTargets()
    if (android.os.Build.VERSION.SDK_INT >= 31) {
        DisplayRule.writeShellFile("/data/local/tmp/$file.targets.txt", (listOf("${small.size} below $MIN_TOUCH_DP dp of $checked controls") + small).joinToString("\n", postfix = "\n"))
    }
    if (small.isNotEmpty() && args.getString("touchTargets") != "report") {
        throw AssertionError("Touch targets below $MIN_TOUCH_DP dp in \"$name\":\n" + small.joinToString("\n"))
    }
}

const val MIN_TOUCH_DP = 48f

/**
 * The number of controls checked, and those on screen whose touch area is under [MIN_TOUCH_DP] in either direction: "<tag or text> <w> x <h> dp".
 * Only nodes with a click action and wholly inside the window count (a row scrolled half off the edge is clipped,
 * not small); a disabled control has no click action and is skipped.
 */
fun ComposeTestRule.touchTargets(): Pair<Int, List<String>> {
    val density = InstrumentationRegistry.getInstrumentation().targetContext.resources.displayMetrics.density
    val nodes = runCatching {
        onAllNodes(SemanticsMatcher("clickable") { SemanticsActions.OnClick in it.config }, useUnmergedTree = true)
            .fetchSemanticsNodes(atLeastOneRootRequired = false)
    }.getOrDefault(emptyList())
    val onScreen = nodes.filter { node ->
        val clipped = node.boundsInRoot
        !clipped.isEmpty && clipped.width >= node.size.width - 1f && clipped.height >= node.size.height - 1f
    }
    return onScreen.size to onScreen.mapNotNull { node ->
        val touch = node.touchBoundsInRoot
        val w = touch.width / density
        val h = touch.height / density
        if (w + 0.5f >= MIN_TOUCH_DP && h + 0.5f >= MIN_TOUCH_DP) return@mapNotNull null
        val label = node.config.getOrNull(SemanticsProperties.TestTag)
            ?: node.config.getOrNull(SemanticsProperties.ContentDescription)?.firstOrNull()
            ?: node.config.getOrNull(SemanticsProperties.Text)?.firstOrNull()?.text
            ?: "node ${node.id}"
        "$label ${"%.1f".format(w)} x ${"%.1f".format(h)} dp"
    }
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
