package io.uggs.orchestrator.navigation

import io.uggs.orchestrator.app.SessionEnd
import io.uggs.orchestrator.core.live.LinkState
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.data.SessionHealth
import io.uggs.orchestrator.ui.components.LinkBannerState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The shell phase and the link banner (PLAN §1.3 #36, §1.4 status banner, §2.3 revoke rule). */
class ShellStateTest {
    private val me = Me(capabilities = listOf(Capability.PORTAL_READ, Capability.ADMIN_READ), companionApi = 2)

    @Test fun theBannerShowsOnlyWhenTheLinkIsNotLive() {
        assertNull(linkBanner(LinkState.Live(1), SessionHealth.Ok, 1))
        assertNull(linkBanner(LinkState.Idle, SessionHealth.Ok, 1))
        assertEquals(LinkBannerState.Connecting, linkBanner(LinkState.Connecting, SessionHealth.Unknown, null))
        assertEquals(LinkBannerState.Reconnecting(5), linkBanner(LinkState.Reconnecting(2, 10), SessionHealth.Ok, 5))
        assertEquals(LinkBannerState.Offline, linkBanner(LinkState.Offline, SessionHealth.Ok, 5))
        assertEquals(LinkBannerState.ServiceDisabled, linkBanner(LinkState.ServiceDisabled, SessionHealth.Ok, 5))
        assertEquals(LinkBannerState.Revoked, linkBanner(LinkState.Revoked, SessionHealth.Ok, 5))
        assertEquals(LinkBannerState.ServerUpdateNeeded, linkBanner(LinkState.ServerTooOld, SessionHealth.Ok, 5))
    }

    @Test fun anUnconfirmed401WinsOverTheLinkState() {
        assertEquals(LinkBannerState.Unverified, linkBanner(LinkState.Live(1), SessionHealth.Unverified, 1))
        assertEquals(LinkBannerState.Unverified, linkBanner(LinkState.Reconnecting(1, 2), SessionHealth.Unverified, 1))
        assertEquals(LinkBannerState.ServiceDisabled, linkBanner(LinkState.Live(1), SessionHealth.ServiceDisabled, 1))
    }

    @Test fun phasesGoFromPairingThroughStartupToTheApp() {
        assertEquals(ShellPhase.Unpaired(SessionEnd.Revoked), shellPhase(false, "", null, SessionHealth.Unknown, LinkState.Idle, null, SessionEnd.Revoked))
        // Nothing gated is shown before the first authorised /me (the cold-start rule).
        assertEquals(ShellPhase.Starting("fleet.example", LinkBannerState.Connecting), shellPhase(true, "fleet.example", null, SessionHealth.Unknown, LinkState.Connecting, null, null))
        assertEquals(ShellPhase.Starting("fleet.example", LinkBannerState.Connecting), shellPhase(true, "fleet.example", null, SessionHealth.Unknown, LinkState.Idle, null, null))
        assertEquals(ShellPhase.Starting("fleet.example", LinkBannerState.Offline), shellPhase(true, "fleet.example", null, SessionHealth.Unknown, LinkState.Offline, null, null))
        val ready = shellPhase(true, "fleet.example", me, SessionHealth.Ok, LinkState.Live(1), 1, null) as ShellPhase.Ready
        assertEquals(listOf(Destination.Inbox, Destination.Hosts), ready.destinations)
        assertNull(ready.banner)
    }

    @Test fun anOldServerReplacesTheWholeApp() {
        assertEquals(ShellPhase.ServerTooOld("s"), shellPhase(true, "s", me.copy(companionApi = 1), SessionHealth.Ok, LinkState.Live(1), 1, null))
        assertEquals(ShellPhase.ServerTooOld("s"), shellPhase(true, "s", null, SessionHealth.ServerTooOld, LinkState.Idle, null, null))
        assertEquals(ShellPhase.ServerTooOld("s"), shellPhase(true, "s", me, SessionHealth.Ok, LinkState.ServerTooOld, 1, null))
    }

    @Test fun theServerIsShownByItsHostName() {
        assertEquals("codex-auth.uggs.io", serverHost("https://codex-auth.uggs.io"))
        assertEquals("fleet.example", serverHost("https://fleet.example:8443/"))
    }
}
