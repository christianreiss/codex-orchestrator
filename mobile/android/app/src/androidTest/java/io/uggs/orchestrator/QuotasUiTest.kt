package io.uggs.orchestrator

import android.Manifest
import android.content.Intent
import android.net.Uri
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performScrollTo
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
 * The Quotas tab (AN3) against `GET /accounts` fixtures. Display-neutral: the phone, large-font and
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
        compose.onNodeWithTag("account:11").assert(hasDescription(weekly() + ", " + pct(33)))
        // One pace too hot carries an action, so the summary counts it in the warning tone (D-17); the account in
        // cooldown is plain. No badge: only a sign-in or no usable account raises one (operator rule C1).
        compose.onNodeWithTag("quotas-summary").assert(hasText(context.resources.getQuantityString(R.plurals.quotas_summary_needs_you, 1, 1), substring = true))
        compose.onNodeWithTag("quotas-summary").assert(hasText(str(R.string.quotas_summary_hot, "Claude"), substring = true))
        Assert.assertFalse("no badge for what resolves by itself", badge("warning") || badge("error"))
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
        compose.onNodeWithTag("account:22").assert(hasDescription(weekly() + ", " + pct(51) + ", " + str(R.string.quotas_time_resets, weekly)))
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
        // A server without the account actions says so and offers none.
        compose.onNodeWithTag("manage-note").assert(hasText(str(R.string.quotas_sheet_read_only_server)))
        Assert.assertFalse(exists("act-drain") || exists("act-verify"))
        // "Open in console" leaves the app; the test only checks it is offered.
        compose.onNodeWithTag("open-console").assertIsDisplayed()
        compose.onNodeWithTag("sheet-close").performClick()
        compose.waitUntil(5_000) { !exists("account-sheet") }
    }

    @Test fun grokAndKimiWindowsAndMonthTotals() {
        openQuotas("quotas/accounts-grok-kimi.json")
        compose.waitForTag("engine:grok")
        // Kimi is near quota: plain status, no tab badge (operator rule C1).
        Assert.assertFalse("near quota raises no badge", badge("warning") || badge("error"))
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

    @Test fun failedAccountsReadShowsRetryNotAnEmptyTab() {
        server.respond("GET", "/accounts") { CompanionTestServer.error(500, "internal") }
        launch()
        compose.waitForTag("nav-quotas")
        compose.onNodeWithTag("nav-quotas").performClick()
        compose.waitForTag("quotas-error")
        Assert.assertFalse(exists("quotas-empty"))
        compose.screenshot("quotas-error")
    }

    @Test fun deniedAccountsReadFallsBackToTheEmptyTab() {
        server.respond("GET", "/accounts") { CompanionTestServer.error(403, "forbidden") }
        launch()
        compose.waitForTag("nav-quotas")
        compose.onNodeWithTag("nav-quotas").performClick()
        compose.waitForTag("quotas-empty")
        Assert.assertFalse(exists("quotas-error"))
        compose.screenshot("quotas-denied")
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

    // --- Account actions (operator decision 2026-12-11) ---------------------------------------------------

    private val drainStarted = """{"account_id":61,"drain":{"target_percent":70,"overdrive":false,"phase":"open","started_at":"2026-12-11T10:00:00Z"},"superseded":[]}"""

    private fun openSheet(id: Int, me: String = "quotas/me-account-actions.json") {
        server.me = Fixtures.read(me)
        openQuotas("quotas/accounts-actions.json")
        scrollTo("account:$id")
        compose.onNodeWithTag("account:$id").performClick()
        compose.waitForTag("account-sheet")
    }

    /** Buttons below the fold of a scrolling sheet (large text) are scrolled to first; pinned ones just click. */
    private fun tap(tag: String) {
        compose.waitForTag(tag)
        val node = compose.onNodeWithTag(tag)
        runCatching { node.performScrollTo() }
        node.performClick()
    }

    private fun confirm() = compose.onNodeWithTag("confirm-dialog-confirm").performClick()
    private fun waitForRequest(method: String, path: String) = compose.waitUntil(10_000) { server.requests(method, path).isNotEmpty() }
    private fun waitForNoDialog() = compose.waitUntil(10_000) { !exists("confirm-dialog-confirm") }

    @Test fun withTheRightTheSheetStartsADrainAtTheChosenTarget() {
        openSheet(61)
        compose.waitForTag("act-verify")
        Assert.assertFalse("an idle account has nothing to stop", exists("act-stop-drain"))
        compose.onNodeWithTag("act-drain").assert(hasText(str(R.string.quotas_action_drain)))
        compose.screenshot("quotas-sheet-actions")
        server.on("POST", "/accounts/61/drain") { drainStarted }
        tap("act-drain")
        compose.waitForTag("drain-slider")
        Assert.assertFalse("this account has no overdrive", exists("drain-overdrive"))
        compose.onNodeWithTag("drain-target").assert(hasText(str(R.string.quotas_drain_target, pct(90))))
        compose.onNodeWithTag("drain-slider").performSemanticsAction(SemanticsActions.SetProgress) { it(70f) }
        compose.onNodeWithTag("drain-target").assert(hasText(str(R.string.quotas_drain_target, pct(70))))
        compose.screenshot("quotas-drain-dialog")
        confirm()
        waitForRequest("POST", "/accounts/61/drain")
        Assert.assertEquals("""{"target_percent":70,"overdrive":false}""", server.requests("POST", "/accounts/61/drain").single().body)
        waitForNoDialog()
        // The accounts are read again after the write.
        compose.waitUntil(10_000) { server.requests("GET", "/accounts").size >= 2 }
    }

    @Test fun aRunningDrainCanBeChangedWithOverdriveAndStoppedAfterConfirming() {
        openSheet(62)
        compose.waitForTag("act-stop-drain")
        compose.onNodeWithTag("act-drain").assert(hasText(str(R.string.quotas_action_drain_change)))
        server.on("DELETE", "/accounts/62/drain") { """{"account_id":62,"drain":null,"superseded":[]}""" }
        tap("act-stop-drain")
        compose.waitForTag("confirm-dialog-confirm")
        Assert.assertTrue("nothing is sent before the confirmation", server.requests("DELETE", "/accounts/62/drain").isEmpty())
        compose.screenshot("quotas-stop-drain-confirm")
        confirm()
        waitForRequest("DELETE", "/accounts/62/drain")
        waitForNoDialog()
        // Changing the drain shows the overdrive switch of this account and starts from its current target.
        server.on("POST", "/accounts/62/drain") { drainStarted }
        tap("act-drain")
        compose.waitForTag("drain-overdrive")
        compose.onNodeWithTag("drain-target").assert(hasText(str(R.string.quotas_drain_target, pct(80))))
        compose.onNodeWithTag("drain-overdrive").performClick()
        compose.onNodeWithTag("drain-slider").performSemanticsAction(SemanticsActions.SetProgress) { it(100f) }
        confirm()
        waitForRequest("POST", "/accounts/62/drain")
        Assert.assertEquals("""{"target_percent":100,"overdrive":true}""", server.requests("POST", "/accounts/62/drain").single().body)
    }

    @Test fun pausingNamesTheSessionsAndAsksFirst() {
        openSheet(61)
        server.on("PATCH", "/accounts/61") { """{"status":"ok","state":"paused","state_changed":true,"reserve_percent":5,"reserve_changed":false}""" }
        tap("act-pause")
        compose.waitForTag("confirm-dialog-confirm")
        compose.onNodeWithText(context.resources.getQuantityString(R.plurals.quotas_pause_on, 2, 2, "build-02, nas")).assertExists()
        Assert.assertTrue(server.requests("PATCH", "/accounts/61").isEmpty())
        compose.screenshot("quotas-pause-confirm")
        confirm()
        waitForRequest("PATCH", "/accounts/61")
        Assert.assertEquals("""{"state":"paused"}""", server.requests("PATCH", "/accounts/61").single().body)
        waitForNoDialog()
    }

    @Test fun aPausedAccountResumesWithOneTap() {
        openSheet(63)
        server.on("PATCH", "/accounts/63") { """{"status":"ok","state":"enabled","state_changed":true,"reserve_percent":5,"reserve_changed":false}""" }
        Assert.assertFalse(exists("act-pause"))
        tap("act-resume")
        waitForRequest("PATCH", "/accounts/63")
        Assert.assertEquals("""{"state":"enabled"}""", server.requests("PATCH", "/accounts/63").single().body)
        Assert.assertFalse("resume has no confirmation", exists("confirm-dialog-confirm"))
    }

    @Test fun verifyPostsAnEmptyBodyAndReportsTheResult() {
        openSheet(61)
        server.on("POST", "/accounts/61/verify") {
            """{"account_id":61,"verification_state":"ok","reason":null,"probe":{"ok":true},"live_check":{"ok":true,"code":"ok","reason":null},"usage":{"outcome":"read","reason":null}}"""
        }
        tap("act-verify")
        waitForRequest("POST", "/accounts/61/verify")
        Assert.assertEquals("{}", server.requests("POST", "/accounts/61/verify").single().body)
        compose.waitUntil(10_000) { compose.onAllNodesWithText(str(R.string.quotas_done_verified)).fetchSemanticsNodes().isNotEmpty() }
    }

    @Test fun quotaLimitsLoadThePolicyAndSaveReserveAndPolicy() {
        openSheet(61)
        server.on("GET", "/accounts/61/quota-policy") { Fixtures.read("quotas/quota-policy.json") }
        server.on("PATCH", "/accounts/61") { """{"status":"ok","state":"enabled","state_changed":false,"reserve_percent":20,"reserve_changed":true}""" }
        server.on("PUT", "/accounts/61/quota-policy") { Fixtures.read("quotas/quota-policy.json") }
        tap("act-limits")
        compose.waitForTag("limits-reserve")
        compose.onNodeWithTag("limits-reserve").performTextReplacement("20")
        // The engine defaults are on: the fields show them and cannot be edited until the switch is turned off.
        compose.onNodeWithTag("limits-short-warn").assertIsNotEnabled()
        compose.onNodeWithTag("limits-defaults").performClick()
        compose.onNodeWithTag("limits-short-warn").assertIsEnabled()
        compose.onNodeWithTag("limits-short-warn").performTextReplacement("75")
        compose.screenshot("quotas-limits-dialog")
        confirm()
        waitForRequest("PUT", "/accounts/61/quota-policy")
        Assert.assertEquals("""{"reserve_percent":20}""", server.requests("PATCH", "/accounts/61").single().body)
        val body = server.requests("PUT", "/accounts/61/quota-policy").single().body
        Assert.assertTrue(body, body.contains(""""short_warn_percent":75""") && body.startsWith("""{"policy":{"""))
        waitForNoDialog()
    }

    @Test fun anInvalidLimitKeepsSaveDisabled() {
        openSheet(61)
        server.on("GET", "/accounts/61/quota-policy") { Fixtures.read("quotas/quota-policy.json") }
        tap("act-limits")
        compose.waitForTag("limits-reserve")
        compose.onNodeWithTag("limits-reserve").performTextReplacement("60")
        compose.onNodeWithTag("confirm-dialog-confirm").assertIsNotEnabled()
        compose.onNodeWithTag("limits-reserve").performTextReplacement("50")
        compose.onNodeWithTag("confirm-dialog-confirm").assertIsEnabled()
    }

    @Test fun aDrainTheServerRefusesShowsItsReasonInsideTheDialog() {
        openSheet(61)
        server.respond("POST", "/accounts/61/drain") { CompanionTestServer.error(409, "account_drain_no_reading") }
        tap("act-drain")
        compose.waitForTag("drain-slider")
        confirm()
        waitForRequest("POST", "/accounts/61/drain")
        compose.waitUntil(10_000) { compose.onAllNodesWithText(str(R.string.quotas_error_drain_no_reading)).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("confirm-dialog-confirm").assertIsEnabled()
    }

    @Test fun withoutTheManageRightTheSheetNamesThePermission() {
        openSheet(61, "quotas/me-account-actions-no-right.json")
        compose.onNodeWithTag("manage-note").assert(hasText(str(R.string.quotas_sheet_read_only_permission)))
        Assert.assertFalse(exists("act-drain") || exists("act-pause") || exists("act-verify") || exists("act-limits"))
        compose.screenshot("quotas-sheet-no-manage")
    }

    @Test fun aForbiddenAnswerFallsBackToTheReadOnlyNote() {
        openSheet(61)
        server.respond("POST", "/accounts/61/drain") { CompanionTestServer.error(403, "forbidden") }
        tap("act-drain")
        compose.waitForTag("drain-slider")
        confirm()
        waitForRequest("POST", "/accounts/61/drain")
        compose.waitUntil(10_000) { !exists("act-drain") }
        compose.onNodeWithTag("manage-note").assert(hasText(str(R.string.quotas_sheet_read_only_permission)))
        Assert.assertFalse(exists("confirm-dialog-confirm"))
    }

    private fun str(id: Int, vararg args: Any): String = context.getString(id, *args)
    private fun plural(id: Int, count: Int): String = context.resources.getQuantityString(id, count, count)
    private fun pct(value: Int) = str(R.string.quotas_percent, value)
    private fun hours(value: Int) = str(R.string.quotas_window_hours, value)
    private fun weekly() = str(R.string.quotas_window_weekly)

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
