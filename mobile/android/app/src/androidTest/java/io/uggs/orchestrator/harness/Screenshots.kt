package io.uggs.orchestrator.harness

import android.os.SystemClock
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.test.platform.app.InstrumentationRegistry
import java.util.Locale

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
    // Must-fix 9: every frame is also a touch-target measurement: each control that reacts to a tap and is fully on
    // screen must get a 48 x 48 dp target no other control crowds. The measurement is written beside the frame and
    // fails the test that took it.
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
 * Must-fix 9: the number of controls checked, and those that do not get a whole [MIN_TOUCH_DP] target, as
 * "<tag or text> <w> x <h> dp, crowded by <other>".
 *
 * Compose widens the hit area of every control smaller than 48 dp (minimum touch target, and Material's minimum
 * interactive size relies on it), so the touch bounds alone always read 48 dp. What can still make a target small is
 * a neighbour: a control laid out under 48 dp gets its 48 dp target, centred on its bounds, only if that does not
 * reach into another control of the same window (WCAG 2.5.8 spacing). Not neighbours: its ancestors and
 * descendants, other windows (a dialog or sheet above the screen), a layer that covers it whole (a sheet's scrim), and
 * a button that floats above the list the control scrolls in: a swipe moves the one from under the other. A control
 * under a layer of its own window that covers it whole (the page behind an open drawer) cannot be tapped and does not
 * count, as for TalkBack. Only nodes with a click action wholly inside the window count (a row scrolled half off the edge is clipped, not
 * small); a disabled control has no click action.
 */
fun ComposeTestRule.touchTargets(): Pair<Int, List<String>> {
    val density = InstrumentationRegistry.getInstrumentation().targetContext.resources.displayMetrics.density
    val nodes = runCatching {
        onAllNodes(SemanticsMatcher("clickable") { SemanticsActions.OnClick in it.config }, useUnmergedTree = true)
            .fetchSemanticsNodes(atLeastOneRootRequired = false)
    }.getOrDefault(emptyList())
    val onScreen = nodes.filter { node ->
        val clipped = node.boundsInRoot
        // A list keeps a row it scrolled away, with the bounds it had when it last showed.
        node.layoutInfo.isPlaced && !clipped.isEmpty && clipped.width >= node.size.width - 1f && clipped.height >= node.size.height - 1f
    }
    val min = MIN_TOUCH_DP * density
    fun target(r: Rect): Rect {
        val dx = ((min - r.width) / 2).coerceAtLeast(0f)
        val dy = ((min - r.height) / 2).coerceAtLeast(0f)
        return Rect(r.left - dx, r.top - dy, r.right + dx, r.bottom + dy)
    }
    fun SemanticsNode.ancestors(): List<SemanticsNode> = generateSequence(parent) { it.parent }.toList()
    fun related(a: SemanticsNode, b: SemanticsNode): Boolean {
        val up = a.ancestors(); val down = b.ancestors()
        val sameWindow = (up.lastOrNull()?.id ?: a.id) == (down.lastOrNull()?.id ?: b.id)
        return !sameWindow || up.any { it.id == b.id } || down.any { it.id == a.id }
    }
    fun Rect.covers(r: Rect) = left <= r.left + 1f && top <= r.top + 1f && right >= r.right - 1f && bottom >= r.bottom - 1f
    fun label(node: SemanticsNode): String = node.config.getOrNull(SemanticsProperties.TestTag)
        ?: node.config.getOrNull(SemanticsProperties.ContentDescription)?.firstOrNull()
        ?: node.config.getOrNull(SemanticsProperties.Text)?.firstOrNull()?.text
        ?: node.children.firstNotNullOfOrNull { it.config.getOrNull(SemanticsProperties.Text)?.firstOrNull()?.text }
        ?: "node ${node.id}"
    // The tree lists what is drawn later behind what is drawn earlier.
    val drawn = onScreen.withIndex().associate { (at, node) -> node.id to at }
    fun above(a: SemanticsNode, b: SemanticsNode) = drawn.getValue(a.id) > drawn.getValue(b.id) && !related(a, b)
    fun floats(a: SemanticsNode, b: SemanticsNode) = above(a, b) && b.ancestors().any { list -> SemanticsActions.ScrollBy in list.config && a.ancestors().none { it.id == list.id } }
    val reachable = onScreen.filter { node -> onScreen.none { above(it, node) && it.boundsInRoot.covers(node.boundsInRoot) } }
    return reachable.size to reachable.mapNotNull { node ->
        // A control laid out at 48 dp or more is its own target.
        if (node.size.width >= min - density / 2 && node.size.height >= min - density / 2) return@mapNotNull null
        val own = target(node.boundsInRoot)
        // A sliver of 0.5 dp is rounding, not crowding.
        val crowd = reachable.firstOrNull { other ->
            other.id != node.id && !related(node, other) && !floats(other, node) && !other.boundsInRoot.covers(node.boundsInRoot) && own.intersect(other.boundsInRoot).let { it.width > density / 2 && it.height > density / 2 }
        } ?: return@mapNotNull null
        "%s %.1f x %.1f dp, crowded by %s".format(Locale.ROOT, label(node), node.size.width / density, node.size.height / density, label(crowd))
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
