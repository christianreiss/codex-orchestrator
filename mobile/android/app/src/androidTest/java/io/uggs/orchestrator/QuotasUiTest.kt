package io.uggs.orchestrator

import android.Manifest
import android.content.Intent
import android.net.Uri
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.feature.quotas.QuotaTimes
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.Fixtures
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import org.junit.After
import org.junit.Assert
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.util.concurrent.atomic.AtomicReference

/**
 * The Quotas tab (PLAN §4.2 AN3) against `GET /accounts` fixtures. Display-neutral: the phone, large-font and
 * dark runs come from `tools/screens/capture.sh`; the two-column check runs where the window is wide enough.
 * Carries the 0.x `quotaTabShowsProviderUsageAndUnavailableEngines`.
 */
@RunWith(AndroidJUnit4::class)
class QuotasUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private var scenario: ActivityScenario<MainActivity>? = null
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val locale get() = context.resources.configuration.locales[0]
    /** The fixture answered by `/accounts`; times in it are relative to the moment of the answer. */
    private val accounts = AtomicReference("quotas/accounts-multi.json")
    @Volatile private var answeredAt = 0L

    @Before fun setUp() {
        if (android.os.Build.VERSION.SDK_INT >= 33) InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        server.on("GET", "/accounts") { answeredAt = System.currentTimeMillis(); fixture(accounts.get(), answeredAt) }
    }

    @After fun close() { scenario?.close() }

    private fun launch(link: String? = null) {
        server.seedPairing()
        scenario = if (link == null) ActivityScenario.launch(MainActivity::class.java)
        else ActivityScenario.launch(Intent(Intent.ACTION_VIEW, Uri.parse(link)).setClass(context, MainActivity::class.java))
    }

    private fun openQuotas(fixture: String = "quotas/accounts-multi.json") {
        accounts.set(fixture)
        launch()
        compose.waitForTag("nav-quotas")
        compose.onNodeWithTag("nav-quotas").performClick()
        compose.waitForTag("screen-quotas")
        compose.waitForTag("quotas-summary")
    }

    private fun exists(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()
    private fun badge(tone: String) = compose.onAllNodesWithTag("nav-badge-dot:$tone", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
    private fun waitForBadge(tone: String) = compose.waitUntil(15_000) { badge(tone) }
    private fun scrollTo(tag: String) = compose.onNodeWithTag("quotas-list").performScrollToNode(hasTestTag(tag))
    private fun top(tag: String) = compose.onNodeWithTag(tag).fetchSemanticsNode().boundsInRoot.top
    private fun left(tag: String) = compose.onNodeWithTag(tag).fetchSemanticsNode().boundsInRoot.left

    @Test fun quotaTabShowsProviderUsageAndUnavailableEngines() {
        openQuotas()
        compose.waitForTag("engine:claude")
        compose.onNodeWithTag("engine:codex").assertIsDisplayed()
        compose.onNodeWithText("Codex").assertIsDisplayed()
        // Engines the server leaves out (switched off fleet-wide, or without an account) do not appear at all.
        Assert.assertFalse(exists("engine:grok"))
        Assert.assertFalse(exists("engine:kimi"))
        compose.onNodeWithText("main@example.org").assertIsDisplayed()
        compose.onNodeWithTag("account:11").assert(hasDescription(days(7) + ", " + pct(33)))
        // One pace too hot: the summary says so and names the engine.
        compose.onNodeWithTag("quotas-summary").assert(hasText(str(R.string.quotas_summary_hot, "Claude"), substring = true))
        compose.screenshot("quotas-normal")
    }

    @Test fun multiAccountEngineShowsActiveAccountBarsAndResets() {
        openQuotas()
        scrollTo("account:22")
        // Server order (problems first): the near-quota account sits above the active one.
        Assert.assertTrue(top("account:23") < top("account:22"))
        compose.onNodeWithTag("account:22").assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, context.getString(R.string.quotas_in_use)))
        compose.onNodeWithTag("account:22").assert(hasDescription(hours(5) + ", " + pct(42) + ", " + str(R.string.quotas_time_resets, str(R.string.quotas_reset_in, str(R.string.quotas_duration_hm, 1, 20)))))
        // The weekly reset is three days away: weekday and time instead of a countdown.
        val weekly = QuotaTimes.weekdayTime(answeredAt + 3 * 86_400_000L, locale)
        compose.onNodeWithTag("account:22").assert(hasDescription(days(7) + ", " + pct(51) + ", " + str(R.string.quotas_time_resets, weekly)))
        compose.onNodeWithTag("pace:claude").assert(hasDescription(str(R.string.quotas_pace_a11y, str(R.string.quotas_pace_too_hot))))
        compose.onNodeWithTag("room-now:claude").assert(hasText(str(R.string.quotas_room_now, 1, 2)))
        compose.onNodeWithTag("pool-line:claude").assert(hasText(str(R.string.quotas_line_weekly, pct(61)) + " · " + str(R.string.quotas_line_least_used, "work@acme.example", pct(51))))
        Assert.assertTrue(compose.onAllNodesWithTag("usage:active", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty())
        compose.screenshot("quotas-multi-account")
        // Two columns once the window is wide enough for two 400 dp blocks (the native tablet).
        val widthDp = context.resources.configuration.screenWidthDp
        if (widthDp >= 930) {
            compose.onNodeWithTag("quotas-list").performScrollToNode(hasTestTag("engine:codex"))
            Assert.assertEquals("codex and claude share a row", top("engine:codex"), top("engine:claude"), 2f)
            Assert.assertTrue(left("engine:codex") < left("engine:claude"))
            compose.screenshot("quotas-two-columns")
        }
    }

    @Test fun signInNeededTurnsBadgeRed() {
        openQuotas("quotas/accounts-signin.json")
        waitForBadge("error")
        // The summary is the first grid item: check it before scrolling it out of composition (font 2.0 on a phone).
        compose.onNodeWithTag("quotas-summary").assert(hasText(str(R.string.quotas_summary_engine, "Claude", plural(R.plurals.quotas_pool_logins_attention, 1)), substring = true))
        scrollTo("account:21")
        compose.onNodeWithTag("login:21", useUnmergedTree = true).assert(hasDescription(context.getString(R.string.quotas_login_rejected)))
        scrollTo("engine:claude")
        compose.onNodeWithTag("pool:claude", useUnmergedTree = true).assert(hasDescription(plural(R.plurals.quotas_pool_logins_attention, 1)))
        scrollTo("account:21")
        compose.screenshot("quotas-sign-in-needed")
        // The sheet says where the login was rejected and what to do.
        compose.onNodeWithTag("account:21").performClick()
        compose.waitForTag("account-sheet")
        compose.onNodeWithTag("login-detail").assert(hasText(str(R.string.quotas_login_detail_rejected_on, "build-02")))
        compose.screenshot("quotas-sheet-sign-in")
    }

    @Test fun drainAndCooldownShowUntil() {
        openQuotas("quotas/accounts-drain.json")
        val back = QuotaTimes.whenText(answeredAt + 70 * 60_000L, answeredAt, locale)
        // The pools are fine, but the summary names the account in cooldown beside the verdict (AN7 R1-18).
        compose.onNodeWithTag("quotas-summary").assert(hasText(context.resources.getQuantityString(R.plurals.quotas_summary_cooldown_until, 1, 1, back), substring = true))
        scrollTo("account:32")
        compose.onNodeWithTag("account:32").assert(hasText(context.getString(R.string.quotas_usage_cooldown_back, back), substring = true).or(hasDescription(context.getString(R.string.quotas_usage_cooldown_back, back))))
        scrollTo("account:31")
        compose.onNodeWithTag("account:31").assert(hasDescription(str(R.string.quotas_usage_draining_to, pct(80))))
        compose.onNodeWithTag("account:33").assert(hasDescription(str(R.string.quotas_usage_drain_queued)))
        compose.onNodeWithTag("account:34").assert(hasDescription(str(R.string.quotas_usage_drain_done)))
        // An unlimited account has no bars.
        compose.onNodeWithTag("quotas-list").performScrollToNode(hasTestTag("account:35"))
        compose.onNodeWithTag("unlimited:35", useUnmergedTree = true).assertExists()
        Assert.assertTrue(compose.onAllNodesWithTag("window:short", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty())
        compose.screenshot("quotas-drain-cooldown")
        scrollTo("account:31")
        compose.onNodeWithTag("account:31").performClick()
        compose.waitForTag("account-sheet")
        val ends = context.getString(R.string.quotas_time_ends, "")
        compose.onNodeWithTag("usage-until").assert(hasText(ends.trim(), substring = true))
        compose.onNodeWithTag("usage-detail").assert(hasText(str(R.string.quotas_usage_detail_draining, pct(80), pct(62))))
        compose.screenshot("quotas-sheet-drain")
    }

    @Test fun staleReadingSaysLastKnown() {
        openQuotas("quotas/accounts-signin.json")
        scrollTo("account:21")
        val lastKnown = context.getString(R.string.quotas_last_known, context.getString(R.string.quotas_age_hours, 43))
        compose.onNodeWithText(lastKnown).assertIsDisplayed()
        // No reading is "—", never 0 %.
        compose.onNodeWithTag("account:21").assert(hasDescription(hours(5) + ", " + str(R.string.quotas_no_reading_a11y)))
        // A window past its reset drops its old figure.
        scrollTo("account:24")
        compose.onNodeWithTag("account:24").assert(hasText(context.getString(R.string.quotas_reset_passed_caption), substring = true))
        compose.onNodeWithTag("pool-line:claude").assert(hasText(str(R.string.quotas_line_unread_reset, "backup"), substring = true))
        compose.screenshot("quotas-stale")
    }

    @Test fun detailSheetShowsSessionsWindowsAndTheConsoleLink() {
        openQuotas()
        scrollTo("account:22")
        compose.onNodeWithTag("account:22").performClick()
        compose.waitForTag("account-sheet")
        compose.onNodeWithText(context.resources.getQuantityString(R.plurals.quotas_sessions_on, 2, 2, "build-02, nas")).assertExists()
        compose.onNodeWithTag("scope:sc-22").assert(hasText("build-02 · " + str(R.string.quotas_bound_policy)))
        compose.onNodeWithTag("scope:sc-22b").assert(hasText(str(R.string.quotas_scope_switching_to, "nas", "private")))
        compose.onNodeWithTag("pace-mark").assert(hasText(plural(R.plurals.quotas_pace_mark_ahead, 8)))
        compose.screenshot("quotas-sheet")
        // "Open in console" leaves the app; the test only checks it is offered.
        compose.onNodeWithTag("open-console").assertIsDisplayed()
        compose.onNodeWithTag("sheet-close").performClick()
        compose.waitUntil(5_000) { !exists("account-sheet") }
    }

    @Test fun grokAndKimiWindowsAndMonthTotals() {
        openQuotas("quotas/accounts-grok-kimi.json")
        waitForBadge("warning")
        scrollTo("account:41")
        compose.onNodeWithTag("account:41").assert(hasDescription(str(R.string.quotas_window_period) + ", " + pct(37)))
        compose.onNodeWithTag("account:42").assert(hasText(context.getString(R.string.quotas_note_waiting), substring = true))
        compose.onNodeWithTag("pace:grok").assert(hasDescription(str(R.string.quotas_pace_a11y, str(R.string.quotas_pace_no_data))))
        Assert.assertFalse("no room-now without a counted account", exists("room-now:grok"))
        scrollTo("account:51")
        compose.onNodeWithTag("pool:kimi", useUnmergedTree = true).assert(hasDescription(str(R.string.quotas_pool_near_quota)))
        compose.onNodeWithText("Kimi Code").assertExists()
        compose.screenshot("quotas-grok-kimi")
        compose.onNodeWithTag("account:51").performClick()
        compose.waitForTag("account-sheet")
        Assert.assertTrue("Kimi month totals in the sheet", compose.onAllNodes(hasDescription(str(R.string.quotas_window_month_total) + ", " + pct(22)), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty())
        compose.screenshot("quotas-sheet-kimi")
    }

    @Test fun emptyServerOffersTheConsole() {
        accounts.set("quotas/accounts-empty.json")
        launch()
        compose.waitForTag("nav-quotas")
        compose.onNodeWithTag("nav-quotas").performClick()
        compose.waitForTag("quotas-empty")
        compose.onNodeWithText(context.getString(R.string.quotas_open_console)).assertIsDisplayed()
        compose.screenshot("quotas-empty")
    }

    @Test fun missingAccountsProtocolShowsServerUpdateNotTheOldView() {
        server.me = Fixtures.read("quotas/me-no-accounts.json")
        launch()
        compose.waitForTag("nav-quotas")
        compose.onNodeWithTag("nav-quotas").performClick()
        compose.waitForTag("quotas-server-update")
        compose.onNodeWithText(context.getString(R.string.quotas_server_update_title)).assertIsDisplayed()
        Assert.assertTrue("the old /quotas view is never read", server.requests("GET", "/quotas").isEmpty())
        Assert.assertFalse("no badge without the account view", badge("error") || badge("warning"))
        compose.screenshot("quotas-server-update")
    }

    @Test fun withoutQuotaRightsTheTabIsAbsent() {
        server.me = Fixtures.read("quotas/me-no-quota-rights.json")
        launch()
        compose.waitForTag("nav-hosts")
        Assert.assertFalse(exists("nav-quotas"))
        compose.screenshot("quotas-no-rights")
        scenario?.close()
        scenario = ActivityScenario.launch(Intent(Intent.ACTION_VIEW, Uri.parse("orchestrator://quotas")).setClass(context, MainActivity::class.java))
        compose.waitForTag("screen-not-available")
    }

    @Test fun deepLinkOpensTheAccountSheetOnce() {
        accounts.set("quotas/accounts-signin.json")
        launch("orchestrator://quotas/claude/21")
        compose.waitForTag("account-sheet")
        compose.onNodeWithTag("login-detail").assertExists()
        compose.onNodeWithTag("sheet-close").performClick()
        compose.waitUntil(5_000) { !exists("account-sheet") }
        // A later snapshot (live change) does not reopen it.
        server.changed("quotas")
        compose.waitUntil(5_000) { server.requests("GET", "/accounts").size >= 2 }
        compose.waitForIdle()
        Assert.assertFalse(exists("account-sheet"))
    }

    @Test fun liveChangeUpdatesTheTabWithoutRefresh() {
        openQuotas()
        compose.waitUntil(10_000) { server.liveOpen() }
        Assert.assertFalse(badge("error"))
        accounts.set("quotas/accounts-signin.json")
        server.changed("quotas")
        waitForBadge("error")
        scrollTo("account:21")
        compose.onNodeWithTag("account:21").assertIsDisplayed()
    }

    private fun str(id: Int, vararg args: Any): String = context.getString(id, *args)
    private fun plural(id: Int, count: Int): String = context.resources.getQuantityString(id, count, count)
    private fun pct(value: Int) = str(R.string.quotas_percent, value)
    private fun hours(value: Int) = str(R.string.quotas_window_hours, value)
    private fun days(value: Int) = str(R.string.quotas_window_days, value)

    private fun hasDescription(text: String, substring: Boolean = true) = SemanticsMatcher("contentDescription contains \"$text\"") { node ->
        val all = node.config.getOrNull(SemanticsProperties.ContentDescription).orEmpty() + node.config.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text }
        all.any { if (substring) it.contains(text) else it == text }
    }

    companion object {
        private val STAMP = Regex("""\{\{(now|([+-])(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?)\}\}""")

        /** A fixture with its `{{+80m}}`-style stamps turned into RFC 3339 times relative to [now]. */
        fun fixture(path: String, now: Long): String = STAMP.replace(Fixtures.read(path)) { match ->
            if (match.groupValues[1] == "now") return@replace Instant.ofEpochMilli(now).toString()
            val sign = if (match.groupValues[2] == "-") -1 else 1
            fun part(i: Int, unit: Long) = (match.groupValues[i].toLongOrNull() ?: 0) * unit
            val delta = part(3, 86_400_000) + part(4, 3_600_000) + part(5, 60_000) + part(6, 1_000)
            Instant.ofEpochMilli(now + sign * delta).toString()
        }
    }
}
