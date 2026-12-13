package io.uggs.orchestrator.navigation

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.feature.pairing.TrustIssuer
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.ErrorState
import io.uggs.orchestrator.ui.components.LinkBanner
import io.uggs.orchestrator.ui.components.LinkBannerState
import io.uggs.orchestrator.ui.components.StateAction
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space

/**
 * Paired, waiting for the first authorised `/me` (and with it the capabilities): nothing gated is shown,
 * only the server, the link state and a way out.
 */
@Composable
fun StartupScreen(server: String, banner: LinkBannerState?, onRetry: () -> Unit, onSignOut: () -> Unit, modifier: Modifier = Modifier) {
    // A definitive failure is one failure state, not an error strip over a connecting spinner (nothing is in flight).
    val failed = when (banner) {
        LinkBannerState.Unverified -> R.string.startup_unverified_title to R.string.startup_unverified_body
        LinkBannerState.ServiceDisabled -> R.string.link_service_disabled to R.string.startup_disabled_body
        else -> null
    }
    if (banner is LinkBannerState.Untrusted) {
        // Nothing gets through until the user confirms the authority (or signs out): one state, no spinner.
        Surface(modifier.fillMaxSize().testTag("screen-startup"), color = MaterialTheme.colorScheme.surface) {
            EmptyState(
                stringResource(R.string.startup_untrusted_title), Modifier.safeDrawingPadding().testTag("startup-untrusted"), icon = AppIcons.Lock,
                body = stringResource(R.string.pair_error_untrusted, server) + "\n" + stringResource(R.string.pair_trust_issuer, banner.issuer),
                tone = StatusTone.Error,
                primary = StateAction(stringResource(R.string.link_untrusted_review), onRetry),
                secondary = StateAction(stringResource(R.string.startup_sign_out), onSignOut),
            )
        }
        return
    }
    if (failed != null) {
        Surface(modifier.fillMaxSize().testTag("screen-startup"), color = MaterialTheme.colorScheme.surface) {
            ErrorState(
                stringResource(failed.first), Modifier.safeDrawingPadding().testTag("startup-failed"), body = stringResource(failed.second),
                onRetry = onRetry, secondary = StateAction(stringResource(R.string.startup_sign_out), onSignOut),
            )
        }
        return
    }
    Surface(modifier.fillMaxSize().testTag("screen-startup"), color = MaterialTheme.colorScheme.surface) {
        Column(Modifier.fillMaxSize().safeDrawingPadding()) {
            LinkBanner(banner?.takeIf { it != LinkBannerState.Connecting }, onRetry)
            Box(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(Space.s6), contentAlignment = Alignment.Center) {
                Column(Modifier.widthIn(max = 420.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(Space.s3)) {
                    CircularProgressIndicator(Modifier.size(40.dp), strokeWidth = 3.dp)
                    Box(Modifier.heightIn(min = Space.s2))
                    Text(stringResource(R.string.startup_connecting, server), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
                    Text(stringResource(R.string.startup_body), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
                    Box(Modifier.heightIn(min = Space.s4))
                    TextButton(onSignOut, Modifier.heightIn(min = Size.TouchMin).testTag("startup-sign-out")) { Text(stringResource(R.string.startup_sign_out)) }
                }
            }
        }
    }
}

/**
 * The pairing's confirmation, on a paired device whose server only an authority installed on the phone vouches for
 * (a pairing made before the app asked). Same words and action as pairing, plus the authority's name.
 */
@Composable
fun TrustReviewDialog(server: String, issuer: String, onTrust: (onResult: (Boolean) -> Unit) -> Unit, onDismiss: () -> Unit) {
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    ConfirmDialog(
        title = stringResource(R.string.pair_trust_review_title),
        body = stringResource(R.string.pair_trust_body, server),
        confirmLabel = stringResource(R.string.pair_trust_action),
        onConfirm = {
            busy = true; failed = false
            onTrust { saved -> busy = false; if (saved) onDismiss() else failed = true }
        },
        onDismiss = onDismiss,
        busy = busy,
        error = if (failed) stringResource(R.string.pair_trust_save_failed) else null,
        extra = { TrustIssuer(issuer, Modifier.padding(top = Space.s3)) },
    )
}

/** `/me.companion_api` < 2: the whole app is replaced by this screen. */
@Composable
fun ServerUpdateScreen(server: String, onRetry: () -> Unit, onSignOut: () -> Unit, modifier: Modifier = Modifier) {
    Surface(modifier.fillMaxSize().testTag("screen-server-update"), color = MaterialTheme.colorScheme.surface) {
        EmptyState(
            stringResource(R.string.server_update_title), Modifier.safeDrawingPadding(), icon = AppIcons.ServerUpdate,
            body = stringResource(R.string.server_update_body, server), tone = StatusTone.Attention,
            primary = StateAction(stringResource(R.string.server_update_retry), onRetry),
            secondary = StateAction(stringResource(R.string.startup_sign_out), onSignOut),
        )
    }
}

/** A route this device may not open: never another screen in its place. */
@Composable
fun NotAvailableScreen(onHome: () -> Unit, onBack: (() -> Unit)?, modifier: Modifier = Modifier) {
    // The body carries the title; the bar only holds the way back.
    AppScaffold("", modifier.testTag("screen-not-available"), onBack = onBack, showSettings = false) {
        EmptyState(
            stringResource(R.string.not_available_title), icon = AppIcons.Lock, body = stringResource(R.string.not_available_body),
            tone = StatusTone.Neutral, primary = StateAction(stringResource(R.string.not_available_home), onHome),
        )
    }
}

/** Paired and supported, but no destination is permitted: Settings stays reachable from the app bar. */
@Composable
fun NoDestinationsScreen(modifier: Modifier = Modifier) {
    AppScaffold(stringResource(R.string.app_name), modifier.testTag("screen-no-destinations")) {
        EmptyState(stringResource(R.string.not_available_title), icon = AppIcons.Lock, body = stringResource(R.string.no_destinations_body), tone = StatusTone.Neutral)
    }
}

/** The empty detail pane of the Inbox at ≥ 840 dp. */
@Composable
fun ConversationPlaceholder(modifier: Modifier = Modifier) {
    Surface(modifier.fillMaxSize().testTag("conversation-placeholder"), color = MaterialTheme.colorScheme.surfaceContainerLowest) {
        EmptyState(stringResource(R.string.select_conversation), icon = AppIcons.Inbox, body = stringResource(R.string.select_conversation_body), tone = StatusTone.Neutral)
    }
}
