package io.uggs.orchestrator

import android.Manifest
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.Fixtures
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import okhttp3.mockwebserver.MockResponse
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit

/**
 * A scripted fleet for Hosts, Start and Approvals: the S8 fleet view (`hosts/fleet.json`), the default
 * start cards (`hosts/cards.json`), the approvals snapshot and the routes that change them. Every deadline
 * is relative to now, so the fixtures never go stale.
 */
internal class HostsFleet(private val server: CompanionTestServer) {
    /** Access request 42 from edge (host 11). */
    @Volatile var request = false
    @Volatile var requestExpiresInMs = 10 * 60_000L
    /** web01's (host 7) own window. */
    @Volatile var window = true
    @Volatile var windowUntilInMs = 50 * 60_000L
    @Volatile var domainAllow: String? = "*.example.org"
    @Volatile var fleetWindow = false
    val agents = CopyOnWriteArrayList<JSONObject>()
    /** Overrides for the change routes (null: the default success). */
    @Volatile var disable: ((Long) -> MockResponse)? = null
    @Volatile var closeFleet: (() -> MockResponse)? = null
    @Volatile var startResponse: (() -> MockResponse)? = null

    fun install(me: String = "hosts/me.json") {
        server.me = Fixtures.read(me)
        server.on("GET", "/hosts") { req -> if (req.requestUrl?.queryParameter("view") == "fleet") fleet() else Fixtures.read("hosts/cards.json") }
        server.on("GET", "/approvals") { approvals() }
        for (method in listOf("GET", "POST")) server.on(method, "/agents") { JSONObject().put("agents", JSONArray(agents.toList())).put("generated_at", iso(0)).toString() }
        server.respond("POST", "/hosts/7/insecure/disable") { disable?.invoke(7) ?: run { window = false; CompanionTestServer.ok("""{"host_id":7,"enabled_until":null}""") } }
        server.respond("POST", "/hosts/7/insecure/enable") {
            windowUntilInMs += 60 * 60_000L
            CompanionTestServer.ok("""{"host_id":7,"enabled_until":"${iso(-windowUntilInMs)}"}""")
        }
        server.respond("POST", "/insecure/window/close") { closeFleet?.invoke() ?: run { fleetWindow = false; CompanionTestServer.ok("""{"closed":true}""") } }
        server.respond("POST", "/approvals/42/approve") { request = false; window = true; CompanionTestServer.ok("""{"request_id":42,"decision":"approved"}""") }
        server.respond("POST", "/approvals/42/deny") { request = false; CompanionTestServer.ok("""{"request_id":42,"decision":"denied"}""") }
        server.respond("POST", "/daemon-sessions") {
            startResponse?.invoke() ?: CompanionTestServer.ok("""{"operation_id":"op-1","session_id":"$STARTED"}""").setResponseCode(202)
        }
    }

    private fun fleetWindowJson() = if (fleetWindow) """{"open":true,"enabled_until":"${iso(-30 * 60_000L)}"}""" else """{"open":false}"""

    fun fleet(): String = Fixtures.read("hosts/fleet.json")
        .replace("__NOW__", iso(0)).replace("__3H_AGO__", iso(3 * 3_600_000L))
        .replace("__FLEET__", fleetWindowJson())
        .replace("__ACCESS_7__", when {
            fleetWindow -> """{"open":true,"until":"${iso(-30 * 60_000L)}","fleet":true}"""
            window -> """{"open":true,"until":"${iso(-windowUntilInMs)}","fleet":false}"""
            else -> """{"open":false,"until":null,"fleet":false}"""
        })
        .replace("__PENDING_11__", if (request) "1" else "0")

    fun approvals(): String = JSONObject().apply {
        put("requests", JSONArray().apply {
            if (request) put(JSONObject().put("id", 42).put("host_id", 11).put("fqdn", "edge.example.org").put("request_ip", "192.0.2.42").put("live", true)
                .put("engine", "claude").put("requested_at", iso(90_000)).put("expires_at", iso(-requestExpiresInMs)).put("status", "pending"))
        })
        put("active_windows", JSONArray().apply {
            if (window) put(JSONObject().put("host_id", 7).put("fqdn", "web01.example.org").put("enabled_until", iso(-windowUntilInMs)).put("domain_allow", domainAllow ?: JSONObject.NULL))
        })
        put("fleet_window", JSONObject(fleetWindowJson()))
        put("default_duration_minutes", 480)
        put("generated_at", iso(0))
    }.toString()

    companion object {
        const val STARTED = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
        /** [agoMs] before now; negative values lie in the future. */
        fun iso(agoMs: Long): String = Instant.ofEpochMilli(System.currentTimeMillis() - agoMs).toString()
    }
}

internal fun ComposeTestRule.has(tag: String) = onAllNodes(hasTestTag(tag)).fetchSemanticsNodes().isNotEmpty()
/** The muted "Open access · until …" words of a host row (inside the row's merged node, so the unmerged tree). */
internal fun ComposeTestRule.hasOpenAccess(hostId: Long) = onAllNodes(hasTestTag("access-open:$hostId"), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
internal fun ComposeTestRule.waitGone(tag: String, timeout: Long = 10_000) = waitUntil(timeout) { !has(tag) }
internal fun ComposeTestRule.selected(tag: String) = onAllNodes(hasTestTag(tag) and SemanticsMatcher.expectValue(SemanticsProperties.Selected, true)).fetchSemanticsNodes().isNotEmpty()

/** Brings a row of the Hosts list on screen (phones show only part of it). */
internal fun ComposeTestRule.showInHosts(tag: String) {
    waitForTag("hosts-list")
    onNodeWithTag("hosts-list").performScrollToNode(hasTestTag(tag))
}

/**
 * Hosts (AN4): fleet health with the hosts without a daemon, open access as muted words on the row with End and
 * Extend in the host detail, the fleet window behind a confirmation, offline and failure states. Carries the 0.x host-window
 * cases of CompanionUiTest under their names; runs on the tablet and, via capture.sh, in phone windows.
 */
@RunWith(AndroidJUnit4::class)
class HostsUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private var scenario: ActivityScenario<MainActivity>? = null
    private val fleet = HostsFleet(server)
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Before fun setUp() {
        if (android.os.Build.VERSION.SDK_INT >= 33) InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        fleet.install()
    }

    @After fun close() { scenario?.close() }

    private fun openHosts() {
        server.seedPairing()
        scenario = ActivityScenario.launch(MainActivity::class.java)
        compose.waitForTag("nav-hosts", 20_000)
        compose.waitUntil(10_000) { server.liveOpen() }
        compose.onNodeWithTag("nav-hosts").performClick()
        compose.waitForTag("hosts-list")
    }

    // ---- New in 1.0 ----

    @Test fun fleetViewListsHostsWithoutDaemon() {
        fleet.request = true
        openHosts()
        compose.waitForTag("hosts-summary")
        compose.screenshot("hosts-overview")
        // "Needs attention" holds calls to action only (operator rule C1): edge's waiting access request first, then new01,
        // never contacted, with its next step (the order is HostsModelTest's). db01 is offline: plain status, in the hosts below.
        compose.showInHosts("host:11")
        compose.showInHosts("host:13")
        compose.onNode(hasText(context.getString(R.string.hosts_status_not_installed), substring = true) and hasAnyAncestor(hasTestTag("host:13")), useUnmergedTree = true).assertExists()
        compose.onNode(hasText(context.getString(R.string.hosts_install_next), substring = true) and hasAnyAncestor(hasTestTag("host:13")), useUnmergedTree = true).assertExists()
        compose.showInHosts("host:9")
        // The badge counts exactly the two calls to action.
        compose.waitUntil(10_000) {
            compose.onAllNodes(hasTestTag("nav-badge-count") and hasAnyAncestor(hasTestTag("nav-hosts")) and hasContentDescription("2"), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        // legacy has no daemon: listed with "No remote start", no Start button, no dead button either.
        compose.showInHosts("host:10")
        compose.onNode(hasText(context.getString(R.string.hosts_reason_no_daemon), substring = true) and hasAnyAncestor(hasTestTag("host:10")), useUnmergedTree = true).assertExists()
        Assert.assertFalse(compose.has("start-host:10"))
        // Ready hosts offer Start; a busy one does not.
        compose.showInHosts("start-host:7")
        Assert.assertFalse(compose.has("start-host:8"))
        compose.showInHosts("access-requested:11")
        compose.screenshot("hosts-list-end")
        // The detail explains a problem with its repair line.
        compose.showInHosts("host:9")
        compose.onNodeWithTag("host:9").performClick()
        compose.waitForTag("host-detail")
        compose.waitForTag("host-reason:heartbeat_expired")
        compose.screenshot("hosts-detail-offline")
    }

    @Test fun hostDetailShowsCapacityAgentsAndActions() {
        fleet.agents += InboxFleet.agentJson("host-agent", "Carolina", "Deploy check", "web01.example.org", "/srv/www", "Watching the rollout.").put("host_id", 7)
            .put("daemon_session", true)
        openHosts()
        compose.showInHosts("host:7")
        compose.onNodeWithTag("host:7").performClick()
        compose.waitForTag("host-detail")
        compose.waitForTag("host-agent:host-agent")
        compose.onNodeWithTag("host-detail-console").performScrollTo()
        compose.onNodeWithTag("host-detail-start").assertIsEnabled()
        compose.screenshot("hosts-detail-ready")
        compose.onNodeWithTag("host-detail-start").performClick()
        compose.waitForTag("sheet-start")
        compose.waitUntil(10_000) { compose.onAllNodes(hasTestTag("start-host") and hasText("web01", substring = true)).fetchSemanticsNodes().isNotEmpty() }
    }

    @Test fun failedStopStaysAtItsAgent() {
        fleet.agents += InboxFleet.agentJson("host-agent", "Carolina", "Deploy check", "web01.example.org", "/srv/www", "Watching the rollout.").put("host_id", 7)
            .put("daemon_session", true).put("remote_status", "running")
        server.respond("POST", "/daemon-sessions/host-agent/stop") { CompanionTestServer.error(500, "internal") }
        openHosts()
        compose.showInHosts("host:7")
        compose.onNodeWithTag("host:7").performClick()
        compose.waitForTag("stop-agent:host-agent")
        compose.onNodeWithTag("stop-agent:host-agent").performScrollTo().performClick()
        // Phones show the detail in a sheet, itself a dialog: the confirm button is the one without the row tag.
        compose.onNode(hasText(context.getString(R.string.hosts_stop)) and hasAnyAncestor(isDialog()) and !hasTestTag("stop-agent:host-agent")).performClick()
        compose.waitForTag("stop-error:host-agent")
        compose.onNode(hasText(context.getString(R.string.hosts_stop_failed, context.getString(R.string.hosts_error_server))), useUnmergedTree = true).assertExists()
        Assert.assertEquals(1, server.requests("POST", "/daemon-sessions/host-agent/stop").size)
        compose.onNodeWithTag("stop-error:host-agent", useUnmergedTree = true).performScrollTo()
        compose.screenshot("hosts-stop-failed")
    }

    // ---- Carried from 0.x CompanionUiTest ----

    /** Opens the detail of [id] (a sheet on phones, the right pane on tablets): End and Extend live there, not in the list. */
    private fun openDetail(id: Long) {
        compose.showInHosts("host:$id")
        compose.onNodeWithTag("host:$id").performClick()
        compose.waitForTag("host-detail")
    }

    @Test fun activeHostWindowIsMutedWordsInTheListAndClosesFromTheDetail() {
        openHosts()
        // Open access is no section and no chip: the host row says it in muted words (slop review A-3, D-R3).
        compose.showInHosts("host:7")
        Assert.assertFalse("no counted Open access section", compose.has("fleet-window"))
        Assert.assertTrue(compose.hasOpenAccess(7))
        compose.screenshot("hosts-open-access-row")
        openDetail(7)
        compose.waitForTag("detail-end-window")
        compose.onNodeWithText(context.getString(R.string.hosts_window_domain, "*.example.org")).assertExists()
        compose.screenshot("hosts-open-access")
        compose.onNodeWithTag("detail-end-window").performClick()
        compose.waitGone("detail-end-window")
        Assert.assertEquals(1, server.requests("POST", "/hosts/7/insecure/disable").size)
    }

    @Test fun extendAddsAnHourAndConfirms() {
        openHosts()
        openDetail(7)
        compose.onNodeWithTag("detail-extend-window").performScrollTo().performClick()
        compose.waitUntil(10_000) { server.requests("POST", "/hosts/7/insecure/enable").isNotEmpty() }
        Assert.assertEquals(60, JSONObject(server.requests("POST", "/hosts/7/insecure/enable").single().body).getInt("duration_minutes"))
        // The deadline's place differs by language: match the part before it.
        val confirmation = context.getString(R.string.hosts_window_extended, "web01", "\u0000").substringBefore('\u0000')
        compose.waitUntil(10_000) { compose.onAllNodes(hasText(confirmation, substring = true)).fetchSemanticsNodes().isNotEmpty() }
    }

    @Test fun fleetWindowPreventsClosingAHostIndividually() {
        fleet.fleetWindow = true
        openHosts()
        openDetail(7)
        compose.onNodeWithTag("detail-end-window").performScrollTo().assertIsNotEnabled()
        compose.onNodeWithText(context.getString(R.string.hosts_window_fleet_covered)).assertExists()
        compose.screenshot("hosts-fleet-covered")
    }

    @Test fun fleetWindowIsAMutedLineAndRequiresConfirmation() {
        fleet.fleetWindow = true
        openHosts()
        compose.showInHosts("fleet-window")
        compose.onNodeWithTag("fleet-window-text", useUnmergedTree = true).assertExists()
        compose.screenshot("hosts-fleet-window")
        compose.onNodeWithTag("end-fleet-window").performClick()
        compose.onNodeWithText(context.getString(R.string.hosts_fleet_confirm_title)).assertExists()
        Assert.assertTrue("nothing is sent before the confirmation", server.requests("POST", "/insecure/window/close").isEmpty())
        compose.screenshot("hosts-fleet-confirm")
        compose.onNodeWithText(context.getString(R.string.hosts_fleet_confirm)).performClick()
        compose.waitGone("fleet-window")
        Assert.assertEquals(1, server.requests("POST", "/insecure/window/close").size)
        compose.onNodeWithText(context.getString(R.string.hosts_fleet_confirm_title)).assertDoesNotExist()
    }

    @Test fun failedFleetCloseKeepsTheGrantAndShowsTheErrorInTheDialog() {
        fleet.fleetWindow = true
        fleet.closeFleet = { CompanionTestServer.error(500, "internal") }
        openHosts()
        compose.showInHosts("fleet-window")
        compose.onNodeWithTag("end-fleet-window").performClick()
        compose.onNodeWithText(context.getString(R.string.hosts_fleet_confirm)).performClick()
        val error = context.getString(R.string.hosts_fleet_failed, context.getString(R.string.hosts_error_server))
        compose.waitUntil(10_000) { compose.onAllNodes(hasText(error)).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText(context.getString(R.string.hosts_fleet_confirm_title)).assertExists()
        compose.screenshot("hosts-fleet-failed")
        Assert.assertTrue(compose.has("fleet-window"))
    }

    @Test fun externalWindowExpiryAndPermissionRevocationUpdateTheTab() {
        openHosts()
        compose.showInHosts("host:7")
        // Ended elsewhere: the next snapshots drop it.
        fleet.window = false
        server.changed("approvals")
        server.changed("hosts")
        compose.waitUntil(10_000) { !compose.hasOpenAccess(7) }
        // A window that runs out drops without an event.
        fleet.window = true
        fleet.windowUntilInMs = 6_000
        server.changed("approvals")
        server.changed("hosts")
        compose.showInHosts("host:7")
        compose.waitUntil(10_000) { compose.hasOpenAccess(7) }
        compose.waitUntil(25_000) { !compose.hasOpenAccess(7) }
        // Losing `hosts.activate_insecure`: open access is read-only (no End, no Extend in the detail).
        fleet.windowUntilInMs = 50 * 60_000L
        server.me = JSONObject(Fixtures.read("hosts/me.json")).apply {
            put("capabilities", JSONArray((0 until getJSONArray("capabilities").length()).map { getJSONArray("capabilities").getString(it) }.filter { it != "hosts.activate_insecure" }))
        }.toString()
        server.changed("me")
        server.changed("hosts")
        server.changed("approvals")
        openDetail(7)
        compose.waitUntil(10_000) { !compose.has("detail-end-window") && !compose.has("detail-extend-window") }
    }

    @Test fun offlineWindowsRemainVisibleWithDisabledActions() {
        openHosts()
        openDetail(7)
        compose.waitForTag("detail-end-window")
        server.liveBlocked.set(true)
        server.dropLive()
        compose.waitUntil(10_000) { compose.onAllNodes(hasText(context.getString(R.string.hosts_window_offline))).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("detail-end-window").performScrollTo().assertIsNotEnabled()
        compose.onNodeWithTag("detail-extend-window").assertIsNotEnabled()
        Assert.assertFalse("Start waits for the link", compose.has("start-host:7"))
        compose.screenshot("hosts-offline")
        server.liveBlocked.set(false)
    }

    @Test fun failedWindowCloseKeepsTheWindowAndAllowsRetry() {
        fleet.disable = { CompanionTestServer.error(500, "internal") }
        openHosts()
        openDetail(7)
        compose.onNodeWithTag("detail-end-window").performScrollTo().performClick()
        compose.waitUntil(15_000) { compose.has("window-error:7") }
        compose.onNodeWithTag("detail-end-window").assertExists()
        compose.screenshot("hosts-window-failed")
        fleet.disable = null
        compose.onNodeWithTag("detail-end-window").performScrollTo().assertIsEnabled().performClick()
        compose.waitGone("detail-end-window")
        Assert.assertEquals(2, server.requests("POST", "/hosts/7/insecure/disable").size)
    }

    @Test fun pendingWindowCloseDisablesActionsAndPreventsDuplicateRequests() {
        fleet.disable = { window -> fleet.window = false; CompanionTestServer.ok("""{"host_id":$window}""").setBodyDelay(2, TimeUnit.SECONDS) }
        openHosts()
        openDetail(7)
        compose.onNodeWithTag("detail-end-window").performScrollTo().performClick()
        compose.waitUntil(5_000) { server.requests("POST", "/hosts/7/insecure/disable").isNotEmpty() }
        compose.onNodeWithTag("detail-end-window").assertIsNotEnabled()
        compose.onNodeWithTag("detail-extend-window").assertIsNotEnabled()
        compose.waitGone("detail-end-window")
        Assert.assertEquals(1, server.requests("POST", "/hosts/7/insecure/disable").size)
    }
}
