package io.uggs.orchestrator.ui.components

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import java.text.DateFormat
import java.util.Date

/**
 * What the link banner under the app bar says (Inbox status banner). Live shows nothing.
 * The shell derives it from the link state and the session health; [asOf] is the time of the data on
 * screen (wall-clock ms), shown as "showing data from 14:02".
 */
@Immutable
sealed interface LinkBannerState {
    data object Connecting : LinkBannerState
    data class Reconnecting(val asOf: Long?) : LinkBannerState
    data object Offline : LinkBannerState
    /** A 401 that is not a confirmed revoke: "Can't verify this device · Retry". */
    data object Unverified : LinkBannerState
    /** The administrator switched the companion API off. */
    data object ServiceDisabled : LinkBannerState
    data object ServerUpdateNeeded : LinkBannerState
    data object Revoked : LinkBannerState
    /** The server's certificate is vouched for only by an authority installed on the phone that this pairing never confirmed. */
    data class Untrusted(val issuer: String) : LinkBannerState
}

/**
 * The tone of each banner. Reconnecting repairs itself, so it is neutral (operator rule C1) and keeps its sentence, the
 * data age and Retry; only states the operator can act on take a colour.
 */
internal fun linkBannerTone(state: LinkBannerState): StatusTone = when (state) {
    LinkBannerState.Connecting, is LinkBannerState.Reconnecting, LinkBannerState.Offline -> StatusTone.Neutral
    LinkBannerState.Unverified, LinkBannerState.Revoked, is LinkBannerState.Untrusted -> StatusTone.Error
    LinkBannerState.ServiceDisabled -> StatusTone.Warning
    LinkBannerState.ServerUpdateNeeded -> StatusTone.Attention
}

private data class BannerLook(val icon: ImageVector?, val tone: StatusTone, val text: String, val action: Boolean, val progress: Boolean = false, val actionLabel: Int = R.string.action_retry)

@Composable
private fun LinkBannerState.look(): BannerLook = when (this) {
    LinkBannerState.Connecting -> BannerLook(null, StatusTone.Neutral, stringResource(R.string.link_connecting), action = false, progress = true)
    is LinkBannerState.Reconnecting -> BannerLook(AppIcons.Refresh, linkBannerTone(this),
        asOf?.let { stringResource(R.string.link_reconnecting_as_of, formatClock(it)) } ?: stringResource(R.string.link_reconnecting), action = true)
    LinkBannerState.Offline -> BannerLook(AppIcons.CloudOff, StatusTone.Neutral, stringResource(R.string.link_offline), action = false)
    LinkBannerState.Unverified -> BannerLook(AppIcons.Lock, StatusTone.Error, stringResource(R.string.link_unverified), action = true)
    LinkBannerState.ServiceDisabled -> BannerLook(AppIcons.Warning, StatusTone.Warning, stringResource(R.string.link_service_disabled), action = true)
    // The same verb as the server-update screen: nothing is retried, the server's version is checked again.
    LinkBannerState.ServerUpdateNeeded -> BannerLook(AppIcons.ServerUpdate, StatusTone.Attention, stringResource(R.string.server_update_title), action = true, actionLabel = R.string.server_update_retry)
    LinkBannerState.Revoked -> BannerLook(AppIcons.Lock, StatusTone.Error, stringResource(R.string.link_revoked), action = false)
    // The action opens the pairing's confirmation (the shell routes it), not a retry.
    is LinkBannerState.Untrusted -> BannerLook(AppIcons.Lock, StatusTone.Error, stringResource(R.string.link_untrusted), action = true, actionLabel = R.string.link_untrusted_review)
}

/** Clock time in the device's short format ("14:02"). */
@Composable
fun formatClock(epochMs: Long): String {
    val format = remember { DateFormat.getTimeInstance(DateFormat.SHORT) }
    return remember(epochMs) { format.format(Date(epochMs)) }
}

/**
 * The status banner below the app bar, only when the link is not Live. A thin tonal strip (no outline):
 * glyph, sentence, and Retry where retrying helps. Announced politely by TalkBack when it changes.
 */
@Composable
fun LinkBanner(state: LinkBannerState?, onRetry: () -> Unit, modifier: Modifier = Modifier) {
    AnimatedVisibility(state != null, modifier, enter = expandVertically() + fadeIn(), exit = shrinkVertically() + fadeOut()) {
        val shown = state ?: return@AnimatedVisibility
        val look = shown.look()
        val colors = look.tone.colors()
        Surface(Modifier.fillMaxWidth().testTag("link-banner").semantics { liveRegion = LiveRegionMode.Polite }, color = if (look.tone == StatusTone.Neutral) MaterialTheme.colorScheme.surfaceContainerHigh else colors.container, contentColor = if (look.tone == StatusTone.Neutral) MaterialTheme.colorScheme.onSurfaceVariant else colors.onContainer) {
            // Large text: the action goes under the sentence, which then keeps the full width (at 2.0x it was
            // squeezed into five lines beside Retry).
            val stacked = Layout.largeText
            Column(Modifier.padding(start = Space.s4, end = Space.s2)) {
                Row(Modifier.heightIn(min = 40.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                    if (look.progress) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    else if (look.icon != null) Icon(look.icon, null, Modifier.size(Size.IconSmall))
                    Text(look.text, Modifier.weight(1f).padding(vertical = Space.s2), style = MaterialTheme.typography.bodySmall)
                    if (look.action && !stacked) RetryButton(onRetry, label = look.actionLabel)
                }
                if (look.action && stacked) RetryButton(onRetry, Modifier.align(Alignment.End), look.actionLabel)
            }
        }
    }
}

@Composable
private fun RetryButton(onRetry: () -> Unit, modifier: Modifier = Modifier, label: Int = R.string.action_retry) {
    TextButton(onRetry, modifier.heightIn(min = Size.TouchMin)) { Text(stringResource(label), maxLines = 1, softWrap = false) }
}
