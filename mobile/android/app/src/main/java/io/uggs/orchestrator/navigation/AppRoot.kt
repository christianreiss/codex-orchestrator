package io.uggs.orchestrator.navigation

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.core.app.NotificationManagerCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.app.SessionEnd
import io.uggs.orchestrator.feature.pairing.PairingEntry
import io.uggs.orchestrator.feature.pairing.rememberPairingViewModel
import io.uggs.orchestrator.ui.components.LinkBannerState
import io.uggs.orchestrator.ui.components.LocalWindowClass
import io.uggs.orchestrator.ui.components.WindowClass
import io.uggs.orchestrator.ui.theme.Motion
import io.uggs.orchestrator.ui.theme.OrchestratorTheme

/** What fills the window: the pairing flow or one of the paired phases. */
private sealed interface RootSurface {
    data class Pairing(val notice: SessionEnd?) : RootSurface
    data class Paired(val phase: ShellPhase) : RootSurface
}

/**
 * The root of the UI (one per activity): theme from Settings, the window class, and the phase — pairing,
 * startup (no `/me` yet), "Server update needed" or the app shell. [link] is a pending deep link; it is
 * kept until the shell can open it (after pairing and the first `/me`).
 */
@Composable
fun AppRoot(app: AppGraph, link: DeepLink?, onLinkHandled: () -> Unit) {
    val appearance by app.preferences.appearance.collectAsStateWithLifecycle()
    OrchestratorTheme(appearance) {
        BoxWithConstraints(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface)) {
            CompositionLocalProvider(LocalWindowClass provides WindowClass.of(maxWidth.value)) {
                RootContent(app, link, onLinkHandled)
            }
        }
    }
}

@Composable
private fun RootContent(app: AppGraph, link: DeepLink?, onLinkHandled: () -> Unit) {
    val shell: ShellViewModel = viewModel { ShellViewModel(app) }
    val phase by shell.phase.collectAsStateWithLifecycle()
    val badges by shell.badges.collectAsStateWithLifecycle()
    val pairing = rememberPairingViewModel(app)
    val pairingState by pairing.ui.collectAsStateWithLifecycle()
    val context = LocalContext.current
    var notificationsBlocked by remember { mutableStateOf(false) }
    LifecycleResumeEffect(Unit) {
        notificationsBlocked = !NotificationManagerCompat.from(context).areNotificationsEnabled()
        onPauseOrDispose { }
    }

    // The banner's action: Retry, or for a certificate only an installed authority vouches for, the pairing's confirmation.
    var trustReview by rememberSaveable { mutableStateOf(false) }
    val untrusted = when (val current = phase) {
        is ShellPhase.Starting -> current.banner
        is ShellPhase.Ready -> current.banner
        else -> null
    } as? LinkBannerState.Untrusted
    val onBannerAction: () -> Unit = { if (untrusted != null) trustReview = true else shell.retry() }
    if (trustReview && untrusted != null) {
        TrustReviewDialog(shell.session?.connection?.server?.let(::serverHost).orEmpty(), untrusted.issuer, shell::trustInstalledCertificates) { trustReview = false }
    }

    // The pairing flow stays on screen through its notification step, after the session has opened.
    val surface = when (val current = phase) {
        is ShellPhase.Unpaired -> RootSurface.Pairing(current.notice)
        else -> if (pairingState.paired) RootSurface.Pairing(null) else RootSurface.Paired(current)
    }
    AnimatedContent(
        surface,
        transitionSpec = { fadeIn(tween(Motion.FADE_THROUGH_MS)) togetherWith fadeOut(tween(Motion.FADE_THROUGH_MS)) },
        contentKey = { it.key() },
        label = "root",
    ) { target ->
        when (target) {
            is RootSurface.Pairing -> PairingEntry(app, target.notice, onFinished = {})
            is RootSurface.Paired -> when (val p = target.phase) {
                is ShellPhase.Starting -> StartupScreen(p.server, p.banner, onBannerAction, shell::signOut)
                is ShellPhase.ServerTooOld -> ServerUpdateScreen(p.server, shell::retry, shell::signOut)
                is ShellPhase.Ready -> {
                    val session = shell.session
                    if (session != null) AppShell(app, session, p.me, p.destinations, badges, p.banner, notificationsBlocked, onBannerAction, link, onLinkHandled)
                }
                is ShellPhase.Unpaired -> Unit
            }
        }
    }
}

private fun RootSurface.key(): String = when (this) {
    is RootSurface.Pairing -> "pairing"
    is RootSurface.Paired -> phase::class.simpleName.orEmpty()
}
