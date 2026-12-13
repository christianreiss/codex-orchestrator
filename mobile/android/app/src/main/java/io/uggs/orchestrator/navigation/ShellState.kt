package io.uggs.orchestrator.navigation

import androidx.compose.runtime.Immutable
import io.uggs.orchestrator.app.SessionEnd
import io.uggs.orchestrator.core.live.LinkState
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.data.SessionHealth
import io.uggs.orchestrator.ui.components.LinkBannerState

/** Which top-level surface the shell shows. */
@Immutable
sealed interface ShellPhase {
    /** No pairing: the pairing flow. [notice] says why a previous pairing ended (revoked, unreadable). */
    data class Unpaired(val notice: SessionEnd?) : ShellPhase
    /** Paired, the first `/me` has not arrived: nothing gated can be shown yet. */
    data class Starting(val server: String, val banner: LinkBannerState?) : ShellPhase
    /** `/me.companion_api` < 2: full screen "Server update needed". */
    data class ServerTooOld(val server: String) : ShellPhase
    /** The app: [destinations] are the permitted bottom destinations, in bar order. */
    data class Ready(val me: Me, val destinations: List<Destination>, val banner: LinkBannerState?) : ShellPhase
}

/**
 * The banner under the app bars from the live link and the session health. A 401 that is not
 * a confirmed revoke wins ("Can't verify this device"); Live and Idle (background) show nothing.
 * [dataAt] is when the data on screen was loaded, for "showing data from 14:02". [untrustedIssuer] is set while the
 * server is reachable only by trusting an installed authority this pairing never confirmed (`SessionGraph.untrusted`).
 */
fun linkBanner(link: LinkState, health: SessionHealth, dataAt: Long?, untrustedIssuer: String? = null): LinkBannerState? = when {
    health == SessionHealth.Unverified -> LinkBannerState.Unverified
    health == SessionHealth.ServiceDisabled -> LinkBannerState.ServiceDisabled
    untrustedIssuer != null -> LinkBannerState.Untrusted(untrustedIssuer)
    else -> when (link) {
        LinkState.Idle, is LinkState.Live -> null
        LinkState.Connecting -> LinkBannerState.Connecting
        is LinkState.Reconnecting -> LinkBannerState.Reconnecting(dataAt)
        LinkState.Offline -> LinkBannerState.Offline
        LinkState.ServiceDisabled -> LinkBannerState.ServiceDisabled
        LinkState.ServerTooOld -> LinkBannerState.ServerUpdateNeeded
        LinkState.Revoked -> LinkBannerState.Revoked
    }
}

/** The shell's phase from the pairing, the last good `/me` and the session health. */
fun shellPhase(paired: Boolean, server: String, me: Me?, health: SessionHealth, link: LinkState, dataAt: Long?, notice: SessionEnd?, untrustedIssuer: String? = null): ShellPhase = when {
    !paired -> ShellPhase.Unpaired(notice)
    health == SessionHealth.ServerTooOld || link == LinkState.ServerTooOld || me?.supported == false -> ShellPhase.ServerTooOld(server)
    me == null -> ShellPhase.Starting(server, linkBanner(link, health, dataAt, untrustedIssuer) ?: LinkBannerState.Connecting)
    else -> ShellPhase.Ready(me, Destination.allowed(me), linkBanner(link, health, dataAt, untrustedIssuer))
}

/** The server's host name for display ("orchestrator.example.org"), never the full URL. */
fun serverHost(server: String): String = runCatching { java.net.URI(server).host }.getOrNull()?.takeIf { it.isNotBlank() } ?: server.removePrefix("https://").trimEnd('/')
