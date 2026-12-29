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
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isEnabled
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
 * The Accounts page against `GET /accounts` fixtures: every engine in one list, how full each account is,
 * and the account sheet with its buttons and its menu. Display-neutral: the phone, large-font and dark runs come
 * from `tools/screens/capture.sh`. Carries the 0.x `quotaTabShowsProviderUsageAndUnavailableEngines`.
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

    private fun openAccounts(fixture: String = "quotas/accounts-multi.json") {
        accounts.set(fixture)
        launch()
        compose.waitForTag("nav-quotas")
        compose.onNodeWithTag("nav-quotas").performClick()
        compose.waitForTag("screen-quotas")
        compose.waitForTag("quotas-refresh")
    }

    private fun exists(tag: String, unmerged: Boolean = false) = compose.onAllNodesWithTag(tag, useUnmergedTree = unmerged).fetchSemanticsNodes().isNotEmpty()
    private fun badge(tone: String) = exists("nav-badge-dot:$tone", unmerged = true)
    private fun scrollTo(tag: String) = compose.onNodeWithTag("quotas-list").performScrollToNode(hasTestTag(tag))

    @Test fun quotaTabShowsProviderUsageAndUnavailableEngines() {
        openAccounts()
        // Both engines are on the page at once; those the server leaves out (switched off, or without an account) are not.
        compose.onNodeWithTag("engine:codex").assertIsDisplayed()
        compose.onNodeWithTag("engine:claude").assertExists()
        Assert.assertFalse(exists("engine:grok") || exists("engine:kimi"))
        compose.onNodeWithTag("account:11").assertIsDisplayed().assert(hasDescription(used(33)))
        // An account at its limit resolves by itself: no badge (operator rule C1).
        Assert.assertFalse("no badge for what resolves by itself", badge("warning") || badge("error") || exists("nav-badge-count", unmerged = true))
        compose.screenshot("quotas-normal")
    }

    @Test fun aRowSaysHowFullItsAccountIs() {
        openAccounts()
        // The fuller window is the number: 5 hours at 100 % stop the account although its week is at 71 %.
        scrollTo("account:23")
        compose.onNodeWithTag("account:23").assert(hasDescription(used(100))).assert(hasDescription(short(100))).assert(hasDescription(week(71)))
        scrollTo("account:22")
        compose.onNodeWithTag("account:22").assert(hasDescription(used(51))).assert(hasDescription(short(42))).assert(hasDescription(week(51)))
        compose.onNodeWithTag("account:22").assert(hasDescription(plural(R.plurals.quotas_usage_in_use, 2)))
        compose.screenshot("quotas-multi-account")
        // Forecasts, averages and running sessions by host are the console's; actions wait in the sheet.
        Assert.assertFalse(exists("pace") || exists("scope:sc-22") || exists("account-menu:22"))
    }

    @Test fun signInNeededTurnsBadgeRed() {
        openAccounts("quotas/accounts-signin.json")
        compose.waitUntil(10_000) { exists("nav-badge-count", unmerged = true) }
        scrollTo("account:21")
        compose.onNodeWithTag("login:21", useUnmergedTree = true).assert(hasDescription(context.getString(R.string.quotas_login_rejected)))
        compose.screenshot("quotas-sign-in-needed")
        // The sheet says where the login was rejected and what to do.
        compose.onNodeWithTag("account:21").performClick()
        compose.waitForTag("account-sheet")
        compose.onNodeWithTag("notice-text").assert(hasText(str(R.string.quotas_login_detail_rejected_on, "build-02")))
        // The way to repair it leaves the app; the test only checks it is offered.
        compose.onNodeWithTag("sign-in-console").assertIsDisplayed()
        Assert.assertFalse("no check without the right", exists("sign-in-verify"))
        compose.screenshot("quotas-sheet-sign-in")
    }

    @Test fun drainAndCooldownShowUntil() {
        openAccounts("quotas/accounts-drain.json")
        // An unlimited account has no bar.
        scrollTo("account:35")
        compose.onNodeWithTag("unlimited:35", useUnmergedTree = true).assertExists()
        scrollTo("account:32")
        val back = QuotaTimes.whenText(answeredAt + 70 * 60_000L, answeredAt, locale)
        compose.onNodeWithTag("account:32").assert(hasDescription(context.getString(R.string.quotas_usage_cooldown_back, back)))
        compose.screenshot("quotas-drain-cooldown")
        listOf("31" to str(R.string.quotas_usage_draining_to, pct(80)), "33" to str(R.string.quotas_usage_drain_queued), "34" to str(R.string.quotas_usage_drain_done)).forEach { (id, says) ->
            scrollTo("account:$id")
            compose.onNodeWithTag("account:$id").assert(hasDescription(says))
        }
        scrollTo("account:31")
        compose.onNodeWithTag("account:31").performClick()
        compose.waitForTag("account-sheet")
        val ends = context.getString(R.string.quotas_time_ends, "")
        compose.onNodeWithTag("usage-until", useUnmergedTree = true).assert(hasText(ends.trim(), substring = true))
        compose.onNodeWithTag("usage-detail", useUnmergedTree = true).assert(hasText(str(R.string.quotas_usage_detail_draining, pct(80), pct(62))))
        compose.screenshot("quotas-sheet-drain")
    }

    @Test fun staleReadingSaysLastKnown() {
        openAccounts("quotas/accounts-signin.json")
        scrollTo("account:21")
        compose.onNodeWithTag("account:21").assert(hasDescription(context.getString(R.string.quotas_last_known, context.getString(R.string.quotas_age_hours, 43))))
        // No reading is "—", never 0 %.
        compose.onNodeWithTag("account:21").assert(hasDescription(str(R.string.quotas_duration_h, 5) + " " + str(R.string.quotas_no_reading)))
        // A window past its reset drops its old figure, and the row says why.
        scrollTo("account:24")
        compose.onNodeWithTag("account:24").assert(hasDescription(str(R.string.quotas_reset_passed)))
        compose.screenshot("quotas-stale")
    }

    @Test fun detailSheetShowsSessionsWindowsAndTheConsoleLink() {
        openAccounts()
        scrollTo("account:22")
        compose.onNodeWithTag("account:22").performClick()
        compose.waitForTag("account-sheet")
        compose.onNodeWithTag("usage-now", useUnmergedTree = true).assert(hasText(context.resources.getQuantityString(R.plurals.quotas_usage_in_use, 2, 2)))
        compose.onNodeWithTag("usage-hosts", useUnmergedTree = true).assert(hasText("build-02, nas"))
        compose.screenshot("quotas-sheet")
        compose.onNodeWithTag("manage-note").assert(hasText(str(R.string.quotas_sheet_read_only_server)))
        openMenu("open-console")
        Assert.assertFalse(exists("act-drain") || exists("act-verify"))
        // "Open in console" leaves the app; the test only checks it is offered.
        compose.onNodeWithTag("open-console").assertIsDisplayed()
        closeMenu("open-console")
        tap("sheet-close")
        compose.waitUntil(5_000) { !exists("account-sheet") }
    }

    @Test fun grokAndKimiWindowsAndMonthTotals() {
        openAccounts("quotas/accounts-grok-kimi.json")
        // Kimi is near quota: plain words, no badge (operator rule C1).
        Assert.assertFalse("near quota raises no badge", badge("warning") || badge("error") || exists("nav-badge-count", unmerged = true))
        scrollTo("account:41")
        compose.onNodeWithTag("account:41").assert(hasDescription(used(37)))
        scrollTo("account:42")
        compose.onNodeWithTag("account:42").assert(hasDescription(context.getString(R.string.quotas_note_waiting)))
        scrollTo("account:51")
        compose.screenshot("quotas-kimi")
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

    @Test fun aFailedRefreshKeepsTheAccountsAndSaysWhenTheyWereRead() {
        openAccounts()
        server.respond("GET", "/accounts") { CompanionTestServer.error(500, "internal") }
        compose.onNodeWithTag("quotas-refresh").performClick()
        compose.waitForTag("quotas-refresh-error")
        compose.onNodeWithTag("account:11").assertIsDisplayed()
        compose.screenshot("quotas-refresh-failed")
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
        compose.onNodeWithTag("notice-text").assertExists()
        compose.onNodeWithTag("sheet-close").performClick()
        compose.waitUntil(5_000) { !exists("account-sheet") }
        // A later snapshot (live change) does not reopen it.
        server.changed("quotas")
        compose.waitUntil(5_000) { server.requests("GET", "/accounts").size >= 2 }
        compose.waitForIdle()
        Assert.assertFalse(exists("account-sheet"))
    }

    @Test fun aLinkToAnEngineShowsIt() {
        launch("orchestrator://quotas/claude")
        compose.waitForTag("engine:claude")
        compose.onNodeWithTag("engine:claude").assertIsDisplayed()
        Assert.assertFalse(exists("account-sheet"))
    }

    @Test fun liveChangeUpdatesTheTabWithoutRefresh() {
        openAccounts()
        compose.waitUntil(10_000) { server.liveOpen() }
        Assert.assertFalse(exists("nav-badge-count", unmerged = true))
        accounts.set("quotas/accounts-signin.json")
        server.changed("quotas")
        compose.waitUntil(15_000) { exists("nav-badge-count", unmerged = true) }
        scrollTo("account:21")
        compose.onNodeWithTag("account:21").assertIsDisplayed()
    }

    // --- Account actions (operator decision 2026-12-11) ---------------------------------------------------

    private val drainStarted = """{"account_id":61,"drain":{"target_percent":70,"overdrive":false,"phase":"open","started_at":"2026-12-11T10:00:00Z"},"superseded":[]}"""

    private fun openSheet(id: Int, me: String = "quotas/me-account-actions.json") {
        server.me = Fixtures.read(me)
        openAccounts("quotas/accounts-actions.json")
        scrollTo("account:$id")
        compose.onNodeWithTag("account:$id").performClick()
        compose.waitForTag("account-sheet")
    }

    /** Opens the menu of the sheet and waits for the entry [entry]. */
    private fun openMenu(entry: String) {
        val menu = "sheet-menu"
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag(menu).and(isEnabled())).fetchSemanticsNodes().isNotEmpty() }
        tap(menu)
        compose.waitForTag(entry)
    }

    private fun closeMenu(entry: String) {
        InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
        compose.waitUntil(5_000) { !exists(entry) }
    }

    /** One entry of the sheet's menu. */
    private fun choose(entry: String) { openMenu(entry); compose.onNodeWithTag(entry).performClick() }

    /**
     * Buttons below the fold of a scrolling sheet (large text) are scrolled to first. One in view never is: the test library
     * takes a sheet's padding for the edge of its viewport, and scrolling to a button inside it would drag the sheet away.
     */
    private fun tap(tag: String) {
        compose.waitForTag(tag)
        val node = compose.onNodeWithTag(tag)
        if (runCatching { node.assertIsDisplayed() }.isFailure) runCatching { node.performScrollTo() }
        node.performClick()
    }

    private fun confirm() = compose.onNodeWithTag("confirm-dialog-confirm").performClick()
    private fun waitForRequest(method: String, path: String) = compose.waitUntil(10_000) { server.requests(method, path).isNotEmpty() }
    private fun waitForNoDialog() = compose.waitUntil(10_000) { !exists("confirm-dialog-confirm") }

    @Test fun withTheRightTheSheetStartsADrainAtTheChosenTarget() {
        openSheet(61)
        compose.waitForTag("act-drain")
        Assert.assertFalse("an account without a drain has nothing to stop", exists("act-stop-drain"))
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
        compose.waitForTag("act-resume")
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
        choose("act-verify")
        waitForRequest("POST", "/accounts/61/verify")
        Assert.assertEquals("{}", server.requests("POST", "/accounts/61/verify").single().body)
        compose.waitUntil(10_000) { compose.onAllNodesWithText(str(R.string.quotas_done_verified)).fetchSemanticsNodes().isNotEmpty() }
    }

    @Test fun quotaLimitsLoadThePolicyAndSaveReserveAndPolicy() {
        openSheet(61)
        server.on("GET", "/accounts/61/quota-policy") { Fixtures.read("quotas/quota-policy.json") }
        server.on("PATCH", "/accounts/61") { """{"status":"ok","state":"enabled","state_changed":false,"reserve_percent":20,"reserve_changed":true}""" }
        server.on("PUT", "/accounts/61/quota-policy") { Fixtures.read("quotas/quota-policy.json") }
        choose("act-limits")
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
        choose("act-limits")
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

    @Test fun aFailedCheckStaysWithItsAccountUntilDismissed() {
        openSheet(61)
        server.respond("POST", "/accounts/61/verify") { CompanionTestServer.error(500, "internal") }
        choose("act-verify")
        compose.waitUntil(10_000) { exists("act-failed:verify", unmerged = true) }
        compose.screenshot("quotas-check-failed")
        // The row behind the sheet says it too, for a check that ends after the sheet was closed.
        compose.onNode(hasText(str(R.string.quotas_action_dismiss)).and(hasAnyAncestor(hasTestTag("account-sheet")))).performClick()
        compose.waitUntil(5_000) { !exists("act-failed:verify", unmerged = true) }
    }

    @Test fun withoutTheManageRightTheSheetNamesThePermission() {
        openSheet(61, "quotas/me-account-actions-no-right.json")
        compose.onNodeWithTag("manage-note").assert(hasText(str(R.string.quotas_sheet_read_only_permission)))
        compose.screenshot("quotas-sheet-no-manage")
        openMenu("open-console")
        Assert.assertFalse(exists("act-drain") || exists("act-pause") || exists("act-verify") || exists("act-limits"))
    }

    @Test fun aForbiddenAnswerFallsBackToTheReadOnlyNote() {
        openSheet(61)
        server.respond("POST", "/accounts/61/drain") { CompanionTestServer.error(403, "forbidden") }
        tap("act-drain")
        compose.waitForTag("drain-slider")
        confirm()
        waitForRequest("POST", "/accounts/61/drain")
        compose.waitForTag("manage-note")
        compose.onNodeWithTag("manage-note").assert(hasText(str(R.string.quotas_sheet_read_only_permission)))
        Assert.assertFalse(exists("confirm-dialog-confirm"))
        openMenu("open-console")
        Assert.assertFalse(exists("act-drain"))
    }

    private fun str(id: Int, vararg args: Any): String = context.getString(id, *args)
    private fun plural(id: Int, count: Int): String = context.resources.getQuantityString(id, count, count)
    private fun pct(value: Int) = str(R.string.quotas_percent, value)
    private fun used(value: Int) = str(R.string.quotas_used, pct(value))
    /** "5 h 42%, Resets in" and "Week 51%, Resets in": each window of a row says when it comes back. */
    private fun short(value: Int) = str(R.string.quotas_duration_h, 5) + " " + pct(value) + resets
    private fun week(value: Int) = str(R.string.quotas_short_week) + " " + pct(value) + resets
    private val resets get() = ", " + str(R.string.quotas_time_resets, str(R.string.quotas_reset_in, ""))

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
