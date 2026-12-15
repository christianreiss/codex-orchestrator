package io.uggs.orchestrator.feature.approvals

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.live.LinkState
import io.uggs.orchestrator.core.model.AccessRequest
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.Idempotency
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.core.time.epochMillis
import io.uggs.orchestrator.core.time.tick
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.domain.liveApproval
import io.uggs.orchestrator.feature.hosts.agoText
import io.uggs.orchestrator.feature.hosts.hostDomain
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.outlinedButtonBorder
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import io.uggs.orchestrator.ui.theme.rememberHaptics
import io.uggs.orchestrator.ui.theme.tabular
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import androidx.compose.ui.text.buildAnnotatedString
import kotlinx.coroutines.delay
import io.uggs.orchestrator.feature.hosts.clockTime
import java.util.UUID

/**
 * The approval durations: 8 h is selected by default, the one access default of every surface
 * (`access.allow.default_minutes` in docs/contracts/status-terms.json; the console's "Allow for 8 hours").
 */
val APPROVAL_DURATIONS = listOf(15, 60, 480)
const val APPROVAL_DEFAULT_MINUTES = 480

enum class Decision { Allow, Deny }

/** This device's own decision went through; [until] is the approximate end of the allowed access. */
data class Decided(val decision: Decision, val until: Long?)

/**
 * One open review: the request is "seen" once a snapshot listed it live. A seen request that expires
 * locally, or is missing from a snapshot read on a live link, was handled: the sheet closes. A request
 * never seen after the first read shows "Already handled or expired" instead (a stale notification or link).
 */
@Stable
class ApprovalReview(private val session: SessionGraph, val id: Long, private val scope: CoroutineScope) {
    var checked by mutableStateOf(false); private set
    var seen by mutableStateOf(false); private set
    var sending by mutableStateOf<Decision?>(null); private set
    var error by mutableStateOf<AppError?>(null); private set
    var done by mutableStateOf(false); private set
    /** The own decision that went through: the sheet confirms it briefly, then closes. */
    var decided by mutableStateOf<Decided?>(null); private set
    /** The request as last listed: it stays on screen while a decision is on its way and the live update removes it. */
    var last by mutableStateOf<AccessRequest?>(null); private set
    /** The decision's key, reused when the operator retries after a failed or lost answer. */
    private val keys = mutableMapOf<Decision, String>()

    fun load() = scope.launch { session.approvals.refresh(RefreshReason.Open); checked = true }

    fun observe(request: AccessRequest?, listedFresh: Boolean, online: Boolean, now: Long) {
        if (request != null) last = request
        if (done || decided != null) return
        val live = request != null && liveApproval(request, now)
        if (live) seen = true
        else if (seen && (request != null || (listedFresh && online)) && sending == null) done = true
    }

    /** Sent in the session scope: closing the sheet does not cancel a decision on its way. */
    fun decide(decision: Decision, minutes: Int) {
        if (sending != null || done) return
        sending = decision
        error = null
        val key = keys.getOrPut(decision) { Idempotency.newKey() }
        session.scope.launch {
            val result = when (decision) {
                Decision.Allow -> session.approvals.approve(id, minutes, key)
                Decision.Deny -> session.approvals.deny(id, key)
            }
            sending = null
            when {
                result is ApiResult.Ok -> decided = Decided(decision, if (decision == Decision.Allow) epochMillis(result.value.enabledUntil) ?: (Clock.System.now() + minutes * 60_000L) else null)
                result is ApiResult.Err && (result.error is AppError.NotFound || result.error is AppError.Conflict) -> done = true
                result is ApiResult.Err -> error = result.error
            }
        }
    }
}

/** The approval sheet for access request [id] (Inbox › Needs you, Hosts › "Access requested", a notification). */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ApprovalSheetEntry(session: SessionGraph, id: Long, nav: AppNavigator, onDismiss: () -> Unit) {
    val instance = rememberSaveable(id) { UUID.randomUUID().toString() }
    val scope = rememberCoroutineScope()
    val review = remember(instance) { ApprovalReview(session, id, scope) }
    val snapshot by session.approvals.snapshot.collectAsStateWithLifecycle()
    val hosts by session.hosts.hosts.collectAsStateWithLifecycle()
    val me by session.me.me.collectAsStateWithLifecycle()
    val link by session.live.state.collectAsStateWithLifecycle()
    val now by remember { tick(Clock.System, 1_000) }.collectAsStateWithLifecycle(Clock.System.now())
    var minutes by rememberSaveable(id) { mutableIntStateOf(APPROVAL_DEFAULT_MINUTES) }
    val haptics = rememberHaptics()

    LaunchedEffect(review) { review.load() }
    val online = link is LinkState.Live
    val request = snapshot.data?.requests?.firstOrNull { it.id == id }
    val listedFresh = review.checked && snapshot.error == null
    LaunchedEffect(request, listedFresh, online, now) { review.observe(request, listedFresh, online, now) }
    LaunchedEffect(review.done) { if (review.done) onDismiss() }
    LaunchedEffect(review.decided) { if (review.decided != null) { delay(CONFIRM_MS); onDismiss() } }

    val allowed = me.data?.can(Capability.HOSTS_ACCESS)
    val live = request != null && liveApproval(request, now)
    val shown = request ?: review.last
    val shortName = shown?.hostId?.let { hostId -> hosts.data?.snapshot?.hosts?.firstOrNull { h -> h.id == hostId }?.shortName }

    AppSheet(onDismiss, Modifier.testTag("sheet-approval")) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = Layout.gutter), verticalArrangement = Arrangement.spacedBy(Space.s4)) {
            when {
                review.decided != null -> Decided(review.decided!!, hostName(shortName, shown?.fqdn), onDismiss)
                allowed == false -> Notice(stringResource(R.string.approval_forbidden), stringResource(R.string.approval_forbidden_body), onDismiss, "approval-forbidden")
                review.seen || live -> shown?.let { Review(it, review, minutes, { minutes = it }, online, now, shortName,
                    onAllow = { haptics.confirm(); review.decide(Decision.Allow, minutes) },
                    onDeny = { haptics.reject(); review.decide(Decision.Deny, minutes) },
                    onHost = it.hostId?.let { hostId -> { onDismiss(); nav.openHost(hostId.toString()) } },
                    onConsole = { onDismiss(); nav.openConsole("/admin/hosts") }, onClose = onDismiss) }
                !review.checked && request == null -> Row(Modifier.fillMaxWidth().heightIn(min = 160.dp).testTag("approval-checking"), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(Modifier.size(Size.Icon), strokeWidth = 2.dp)
                    Text(stringResource(R.string.approval_checking), Modifier.padding(start = Space.s3), style = MaterialTheme.typography.bodyLarge)
                }
                !online && request == null && snapshot.error != null -> Notice(stringResource(R.string.approval_reconnect), stringResource(R.string.approval_reconnect_body), onDismiss, "approval-reconnect")
                else -> Notice(stringResource(R.string.approval_handled), stringResource(R.string.approval_handled_body), onDismiss, "approval-handled")
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Review(
    request: AccessRequest,
    review: ApprovalReview,
    minutes: Int,
    onMinutes: (Int) -> Unit,
    online: Boolean,
    now: Long,
    shortName: String?,
    onAllow: () -> Unit,
    onDeny: () -> Unit,
    onHost: (() -> Unit)?,
    onConsole: () -> Unit,
    onClose: () -> Unit,
) {
    val fqdn = request.fqdn.orEmpty()
    val name = hostName(shortName, request.fqdn)
    // A definitive refusal (this device may not answer): Allow and Deny cannot succeed, so they give way to the console.
    val refused = review.error is AppError.Forbidden || review.error is AppError.Unauthorized
    val enabled = online && review.sending == null && !refused
    Text(stringResource(R.string.approval_title), Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall)

    // Who is asking: the host, where from, when and for which engine (the context of a security decision).
    val tone = StatusTone.Warning.colors()
    Surface(Modifier.fillMaxWidth().testTag("approval-request"), shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainer) {
        Row(Modifier.padding(Space.s3), horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
            Surface(Modifier.size(Size.AvatarRow), shape = CircleShape, color = tone.container, contentColor = tone.onContainer) {
                Box(contentAlignment = Alignment.Center) { Icon(AppIcons.Shield, null, Modifier.size(Size.AvatarGlyph)) }
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Space.half)) {
                Text(name, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                val domain = hostDomain(fqdn)
                if (fqdn.isNotEmpty() && fqdn != name) Text(fqdn, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 3)
                else if (domain != null) Text(domain, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                request.requestIp?.takeIf { it.isNotBlank() }?.let {
                    // Only the address is set in monospace, not "From".
                    val line = stringResource(R.string.approval_from, it)
                    val at = line.indexOf(it)
                    val mono = MaterialTheme.typography.bodyMedium.monospace.toSpanStyle()
                    Text(buildAnnotatedString { append(line); if (at >= 0) addStyle(mono, at, at + it.length) }, style = MaterialTheme.typography.bodyMedium)
                }
                val meta = listOfNotNull(
                    epochMillis(request.requestedAt)?.let { stringResource(R.string.approval_asked, agoText(now, it)) },
                )
                if (meta.isNotEmpty()) Text(meta.joinToString(" · "), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                request.engine?.takeIf { it.isNotBlank() }?.let { engine ->
                    val e = Engine.of(engine)
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                        EngineLogo(e, size = Size.EngineLogoSmall, tint = MaterialTheme.colorScheme.onSurface)
                        Text(stringResource(R.string.approval_engine, e.label.ifEmpty { engine }), style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        }
    }
    epochMillis(request.expiresAt)?.let { until ->
        val left = until - now
        Text(
            if (left < 10_000) stringResource(R.string.approval_expires_soon) else waitMinutes(left).let { pluralStringResource(R.plurals.approval_expires, it, it) },
            Modifier.testTag("approval-expires"),
            style = MaterialTheme.typography.bodyMedium.tabular,
            color = if (left < 60_000) StatusTone.Warning.colors().foreground else MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
    Text(stringResource(R.string.approval_body), style = MaterialTheme.typography.bodyMedium)

    // Duration: 15 min / 1 h / 8 h, 1 h selected.
    Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
        Text(stringResource(R.string.approval_duration), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        FlowRow(Modifier.selectableGroup(), horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            APPROVAL_DURATIONS.forEach { option ->
                val selected = option == minutes
                val long = durationLong(option)
                FilterChip(
                    selected = selected, onClick = { onMinutes(option) }, enabled = review.sending == null && !refused,
                    label = { Text(durationShort(option)) },
                    leadingIcon = if (selected) ({ Icon(AppIcons.Check, null, Modifier.size(Size.IconSmall)) }) else null,
                    modifier = Modifier.heightIn(min = Size.TouchMin).testTag("approval-duration:$option").semantics { role = Role.RadioButton; stateDescription = long },
                )
            }
        }
    }

    if (!online) Surface(Modifier.fillMaxWidth().testTag("approval-offline"), shape = AppShape.Card, color = StatusTone.Warning.colors().container, contentColor = StatusTone.Warning.colors().onContainer) {
        Column(Modifier.padding(horizontal = Space.s3, vertical = Space.s2)) {
            Text(stringResource(R.string.approval_reconnect), style = MaterialTheme.typography.titleSmall)
            Text(stringResource(R.string.approval_reconnect_body), style = MaterialTheme.typography.bodySmall)
        }
    }
    review.error?.let { error ->
        Text(stringResource(approvalErrorRes(error)), Modifier.testTag("approval-error").semantics { liveRegion = LiveRegionMode.Polite },
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
    }

    val stack = Layout.largeText
    val allow: @Composable (Modifier) -> Unit = { modifier ->
        Button(onAllow, modifier.heightIn(min = Size.TouchMin).testTag("approval-allow"), enabled = enabled) {
            if (review.sending == Decision.Allow) CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary)
            else Text(stringResource(R.string.approval_allow, durationLong(minutes)), maxLines = 2)
        }
    }
    val deny: @Composable (Modifier) -> Unit = { modifier ->
        OutlinedButton(onDeny, modifier.heightIn(min = Size.TouchMin).testTag("approval-deny"), enabled = enabled, border = outlinedButtonBorder(enabled),
            colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error)) {
            if (review.sending == Decision.Deny) CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp)
            else Text(stringResource(R.string.approval_deny))
        }
    }
    if (refused) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            FilledTonalButton(onConsole, Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).testTag("approval-console")) {
                Icon(AppIcons.OpenExternal, null, Modifier.size(Size.IconSmall)); Text(stringResource(R.string.approval_open_console), Modifier.padding(start = Space.s2))
            }
            TextButton(onClose, Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).testTag("approval-close")) { Text(stringResource(R.string.approval_close)) }
        }
    } else if (stack) Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) { allow(Modifier.fillMaxWidth()); deny(Modifier.fillMaxWidth()) }
    else Row(horizontalArrangement = Arrangement.spacedBy(Space.s3)) { deny(Modifier.weight(1f)); allow(Modifier.weight(1.6f)) }
    if (onHost != null) TextButton(onHost, Modifier.heightIn(min = Size.TouchMin).testTag("approval-host")) { Text(stringResource(R.string.approval_open_host)) }
}

/** "Access for edge allowed until 16:02": the own decision is confirmed before the sheet closes. */
@Composable
private fun Decided(decided: Decided, name: String, onClose: () -> Unit) {
    val text = when (decided.decision) {
        Decision.Allow -> stringResource(R.string.approval_allowed, name, decided.until?.let(::clockTime) ?: "—")
        Decision.Deny -> stringResource(R.string.approval_denied, name)
    }
    val tone = (if (decided.decision == Decision.Allow) StatusTone.Ok else StatusTone.Neutral).colors()
    Row(Modifier.fillMaxWidth().padding(vertical = Space.s4).testTag("approval-done").semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
        Icon(if (decided.decision == Decision.Allow) AppIcons.Ok else AppIcons.Close, null, Modifier.size(Size.Icon), tint = tone.foreground)
        Text(text, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
        TextButton(onClose, Modifier.heightIn(min = Size.TouchMin)) { Text(stringResource(R.string.approval_close)) }
    }
}

private fun hostName(shortName: String?, fqdn: String?): String = shortName ?: fqdn.orEmpty().let { it.substringBefore('.').ifEmpty { it } }

/** How long the own decision's confirmation stays before the sheet closes: long enough to read and be spoken. */
private const val CONFIRM_MS = 4_000L

@Composable
private fun Notice(title: String, body: String, onClose: () -> Unit, tag: String) {
    Column(Modifier.fillMaxWidth().padding(vertical = Space.s4).testTag(tag), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
        Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
        Text(body, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        TextButton(onClose, Modifier.heightIn(min = Size.TouchMin).align(Alignment.End).testTag("approval-close")) { Text(stringResource(R.string.approval_close)) }
    }
}

/**
 * The minutes the host still waits, rounded up and at least 1: "Waits 10 more minutes", never "9m 59s" and never a "0s".
 * Under 10 seconds the sheet says "Stops waiting in a moment" instead.
 */
internal fun waitMinutes(leftMs: Long): Int = ((leftMs + 59_999) / 60_000).toInt().coerceAtLeast(1)

@Composable
private fun durationShort(minutes: Int): String = stringResource(when (minutes) {
    15 -> R.string.approval_duration_15
    480 -> R.string.approval_duration_480
    else -> R.string.approval_duration_60
})

/** "8 hours": a duration as the Allow button says it; the Needs you row uses it for the default. */
@Composable
internal fun approvalDurationLong(minutes: Int): String = durationLong(minutes)

@Composable
private fun durationLong(minutes: Int): String = stringResource(when (minutes) {
    15 -> R.string.approval_duration_15_long
    480 -> R.string.approval_duration_480_long
    else -> R.string.approval_duration_60_long
})

/** One complete sentence per failure (retry advice only where a retry helps); NotFound and Conflict close the sheet instead. */
@StringRes
internal fun approvalErrorRes(error: AppError): Int = when (error) {
    AppError.Offline, AppError.Tls -> R.string.approval_error_offline
    AppError.Timeout -> R.string.approval_error_timeout
    is AppError.Forbidden, is AppError.Unauthorized -> R.string.approval_error_forbidden
    is AppError.RateLimited -> R.string.approval_error_rate_limited
    is AppError.Server -> R.string.approval_error_server
    else -> R.string.approval_error_other
}

