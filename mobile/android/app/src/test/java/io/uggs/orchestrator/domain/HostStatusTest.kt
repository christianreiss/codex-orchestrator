package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.model.HostStatusCode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Replaces 0.x HostsTest (engine choice, reasons, remote status) for both host shapes. */
class HostStatusTest {
    private fun host(json: String) = AppJson.decodeFromString(Host.serializer(), json)

    @Test fun choosesOnlyAnAvailableEngineCodexFirst() {
        assertEquals("codex", defaultHostEngine(host("""{"engines":["grok","codex"]}""")))
        assertEquals("claude", defaultHostEngine(host("""{"engines":["claude"]}""")))
        assertEquals("grok", defaultHostEngine(host("""{"engines":["grok"]}""")))
        assertEquals("kimi", defaultHostEngine(host("""{"engines":["kimi"]}""")))
        assertNull(defaultHostEngine(host("""{"engines":[]}""")))
    }

    @Test fun explainsUnavailableDefaultCards() {
        assertEquals(HostReason.HeartbeatExpired, primaryHostReason(host("""{"engines":["codex"],"free_slots":0,"health":{"reasons":["heartbeat_expired"]}}""")))
        assertEquals(HostReason.Busy, primaryHostReason(host("""{"engines":["codex"],"free_slots":0,"health":{"reasons":[]}}""")))
        assertEquals(HostReason.NoEngine, primaryHostReason(host("""{"engines":[],"free_slots":2}""")))
        assertEquals(HostReason.MessagingDisabled, primaryHostReason(host("""{"engines":["codex"],"health":{"reasons":["daemon_error","messaging_or_api_disabled"]}}""")))
        assertNull(primaryHostReason(host("""{"engines":["codex"],"free_slots":2,"startable":true}""")))
    }

    @Test fun theFleetStatusWinsAndUnknownCodesStayVisible() {
        val fleet = host("""{"id":3,"status":"setting_up","reasons":["installation_pending","brand_new_reason"],"engines":["codex"],"daemon":null}""")
        assertEquals(HostStatusCode.SettingUp, hostStatus(fleet))
        assertEquals(listOf(HostReason.Installing, HostReason.Unknown), hostReasons(fleet))
        assertEquals(HostReason.Installing, primaryHostReason(fleet))
        assertEquals(HostStatusCode.Unknown, host("""{"status":"teleporting"}""").status)
    }

    @Test fun defaultCardsFollowTheServerPrecedence() {
        fun status(reasons: String, extra: String = "") = hostStatus(host("""{"host_id":1,"engines":["codex"],"free_slots":2,"startable":true$extra,"health":{"reasons":[$reasons]}}"""))
        assertEquals(HostStatusCode.Problem, status("\"host_access_blocked\",\"reconnecting\""))
        assertEquals(HostStatusCode.Offline, status("\"reconnecting\",\"installation_pending\""))
        assertEquals(HostStatusCode.SettingUp, status("\"installation_pending\",\"daemon_error\""))
        assertEquals(HostStatusCode.Problem, status("\"no_engine_ready\""))
        assertEquals(HostStatusCode.NoRemoteStart, status("\"insecure_window_closed\""))
        assertEquals(HostStatusCode.Busy, status("\"busy\""))
        assertEquals(HostStatusCode.Ready, status(""))
        assertEquals(HostStatusCode.NoRemoteStart, hostStatus(host("""{"host_id":1,"engines":["codex"],"free_slots":2,"startable":false}""")))
    }

    @Test fun fleetDaemonFieldsAreReadThroughTheHost() {
        val h = host("""{"id":3,"fqdn":"build-02.example.org","daemon":{"state":"green","slots_total":4,"slots_free":2,"sessions_running":1,"startable":true,"default_cwd":"/srv"}}""")
        assertEquals(3L, h.hostId)
        assertEquals("build-02", h.displayShortName)
        assertEquals(2, h.freeSlots)
        assertEquals("/srv", h.defaultCwd)
        assertTrue(h.canStart)
    }

    @Test fun sectionsAndOrder() {
        val hosts = listOf(
            host("""{"id":1,"fqdn":"zeta","status":"ready"}"""), host("""{"id":2,"fqdn":"alpha","status":"busy"}"""),
            host("""{"id":3,"fqdn":"beta","status":"offline","last_seen_at":"2026-10-26T08:00:00Z"}"""), host("""{"id":4,"fqdn":"alpha2","status":"ready"}"""),
        )
        // Offline first, then the hosts that are there by name, whatever each is doing.
        assertEquals(listOf("beta", "alpha", "alpha2", "zeta"), hostsInOrder(hosts, emptySet()).map { it.fqdn })
        // A waiting request leads, and its group comes before the other.
        assertEquals(listOf("zeta", "alpha", "alpha2", "beta"), hostsInOrder(hosts, setOf(1L)).map { it.fqdn })
        // Calls to action only (operator rule C1): offline is plain status; a waiting request or a host never contacted counts.
        assertFalse(needsAttention(hosts[2], waitingRequest = false))
        assertFalse(needsAttention(hosts[0], waitingRequest = false))
        assertTrue(needsAttention(hosts[0], waitingRequest = true))
        val fresh = host("""{"id":5,"fqdn":"new","status":"offline","daemon":null,"last_seen_at":null}""")
        assertTrue(notInstalled(fresh))
        assertTrue(needsAttention(fresh, waitingRequest = false))
        // Seen once, or with a daemon: offline, not "not installed".
        assertFalse(notInstalled(host("""{"id":6,"fqdn":"old","status":"offline","last_seen_at":"2026-10-26T08:00:00Z"}""")))
        assertFalse(notInstalled(host("""{"id":7,"fqdn":"d","status":"offline","daemon":{"state":"offline"}}""")))
        assertFalse(notInstalled(host("""{"id":8,"fqdn":"p","status":"problem","reasons":["host_access_blocked"]}""")))
        // The server's installed flag wins: ran once with no contact time left is installed; installed=false is not.
        assertFalse(notInstalled(host("""{"id":9,"fqdn":"legacy","status":"offline","last_seen_at":null,"installed":true}""")))
        assertTrue(notInstalled(host("""{"id":10,"fqdn":"new2","status":"offline","last_seen_at":null,"installed":false}""")))
    }

    @Test fun remoteStatusCodes() {
        assertEquals(RemoteStatus.Unknown, RemoteStatus.of("unknown"))
        assertEquals(RemoteStatus.Queued, RemoteStatus.of("queued"))
        assertEquals(RemoteStatus.Other, RemoteStatus.of("teleporting"))
        assertEquals(RemoteStatus.Other, RemoteStatus.of(null))
        assertTrue(RemoteStatus.Closed.final && RemoteStatus.Failed.final && !RemoteStatus.Running.final)
    }
}
