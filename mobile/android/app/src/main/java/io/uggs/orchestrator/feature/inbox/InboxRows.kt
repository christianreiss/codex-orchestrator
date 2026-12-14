package io.uggs.orchestrator.feature.inbox

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.InboxEntry
import io.uggs.orchestrator.domain.InlineChoice
import io.uggs.orchestrator.domain.NeedsYouItem
import io.uggs.orchestrator.domain.NeedsYouKind
import io.uggs.orchestrator.domain.agentHost
import io.uggs.orchestrator.domain.agentState
import io.uggs.orchestrator.domain.hostShortName
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.DeliveryLabel
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.InboxRow
import io.uggs.orchestrator.ui.components.InitialsAvatar
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.PresenceAvatar
import io.uggs.orchestrator.ui.components.RoomAvatar
import io.uggs.orchestrator.ui.components.RowSupportingText
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.StatusWord
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.outlinedButtonBorder
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import kotlinx.coroutines.delay

/*
 * The Inbox rows (row anatomy) on the shared InboxRow frame. Each row's test tag is its kind and
 * id (`agent:<id>`, `room:<id>`, `approval:<id>`, `failed-send:<id>`, `start:<id>`, `account:<engine>:<id>`).
 */

private fun joinLine(vararg parts: String?): String = parts.filterNotNull().filter { it.isNotBlank() }.joinToString(" · ")

/** A row's "Working 2m 10s" timer, ticking once a second while it is on screen. */
@Composable
private fun workingTimer(since: Long?): String {
    if (since == null) return stringResource(R.string.inbox_state_working)
    val now by produceState(Clock.System.now(), since) { while (true) { value = Clock.System.now(); delay(1_000) } }
    return stringResource(R.string.inbox_state_working_for, durationText(now - since))
}

/** A direct chat: one row per agent, including agents with an open question. */
@Composable
fun AgentInboxRow(row: InboxEntry.AgentRow, own: OwnLine?, selected: Boolean, now: Long, onClick: () -> Unit, onLongClick: () -> Unit, modifier: Modifier = Modifier) {
    val agent = row.agent
    val engine = Engine.of(agent.engine)
    val line = agentLine(row, own)
    // The state word goes into the state description only when the visible line does not already say it
    // (Ready with a preview, or the own-message line); otherwise TalkBack would hear it twice.
    val stateVisible = row.need == null && when (line) {
        is RowLine.Working -> true
        is RowLine.Own -> false
        is RowLine.Status -> !(line.state == AgentState.Ready && line.preview != null)
    }
    val description = joinLine(stateWord(row.state).takeUnless { stateVisible }, row.unread.takeIf { it > 0 }?.let { unreadReplies(it) })
    val lead = agentTitleLead(agent)
    val initial = (lead ?: agent.launchName)?.firstOrNull(Char::isLetterOrDigit)?.uppercase()
    InboxRow(
        title = agentTitleText(agent),
        titleLead = lead,
        avatar = {
            if (initial == null) PresenceAvatar(engine, presenceOf(row.state), contentDescription = engine.label)
            else InitialsAvatar(initial, agent.id, presence = presenceOf(row.state), contentDescription = engine.label)
        },
        modifier = modifier.testTag("agent:${agent.id}"),
        time = rowTime(row.lastActivity, now),
        unread = row.unread,
        selected = selected,
        stateDescription = description,
        onClick = onClick,
        onLongClick = onLongClick,
        onLongClickLabel = stringResource(R.string.inbox_more_actions),
        supporting = {
            if (row.need == null) AgentLine(line, Modifier.testTag("agent-line:${agent.id}"))
            else RowSupportingText(joinLine(kindWord(row.need), row.need.needs.summary), maxLines = 2)
        },
    )
}

@Composable
private fun AgentLine(line: RowLine, modifier: Modifier = Modifier) {
    when (line) {
        is RowLine.Working -> {
            val timer = workingTimer(line.since)
            val color = StatusTone.Working.colors().foreground
            Text(
                buildAnnotatedString {
                    withStyle(SpanStyle(color = color)) { append(timer) }
                    if (line.preview != null) append(" · ${line.preview}")
                },
                modifier, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = if (Layout.largeText) 3 else 2, overflow = TextOverflow.Ellipsis,
            )
        }
        is RowLine.Own -> OwnMessageLine(line.own, modifier)
        is RowLine.Status -> {
            val word = when (line.state) {
                AgentState.Ready -> if (line.preview == null) stateWord(line.state) else null
                else -> stateWord(line.state)
            }
            val tone = stateTone(line.state)
            Text(
                buildAnnotatedString {
                    if (word != null) withStyle(SpanStyle(color = if (tone == StatusTone.Ok || tone == StatusTone.Idle) MaterialTheme.colorScheme.onSurfaceVariant else tone.colors().foreground)) { append(word) }
                    if (word != null && line.preview != null) append(" · ")
                    if (line.preview != null) append(line.preview)
                },
                modifier, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = if (Layout.largeText) 3 else 2, overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/**
 * The latest own message: its delivery (glyph + word) on one line and "You: <text>" on the next, so neither
 * squeezes the other; "You · ✓✓ Read" when only the state is known.
 */
@Composable
private fun OwnMessageLine(own: OwnLine, modifier: Modifier = Modifier) {
    val word = deliveryWord(own.delivery)
    val glyph = deliveryGlyph(own.delivery.kind)
    val tone = deliveryTone(own.delivery.kind)
    if (own.text != null) {
        Column(modifier, verticalArrangement = Arrangement.spacedBy(Space.half)) {
            // Always the latest unconfirmed message: glyph and word, never the glyph alone; as large as
            // the text it qualifies, its glyph growing with the font.
            DeliveryLabel(glyph, word, showWord = true, tone = tone, style = MaterialTheme.typography.bodyMedium)
            RowSupportingText(stringResource(R.string.inbox_you, own.text), maxLines = if (Layout.largeText) 3 else 1)
        }
        return
    }
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
        Text(stringResource(R.string.inbox_you_status, ""), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
        DeliveryLabel(glyph, word, showWord = true, tone = tone, style = MaterialTheme.typography.bodyMedium)
    }
}

/** A room with at least one online member. */
@Composable
fun RoomInboxRow(row: InboxEntry.RoomRow, own: OwnLine?, selected: Boolean, now: Long, onClick: () -> Unit, onLongClick: () -> Unit, modifier: Modifier = Modifier) {
    val line = roomLine(row)
    val counts = joinLine(
        pluralStringResource(R.plurals.inbox_room_online, line.members, line.online, line.members),
        line.working.takeIf { it > 0 }?.let { pluralStringResource(R.plurals.inbox_room_working, it, it) },
    )
    val last = line.snippet?.let { if (line.author != null) stringResource(R.string.inbox_room_author, line.author, it) else it }
    val title = row.room.title?.takeIf { it.isNotBlank() } ?: stringResource(R.string.inbox_unnamed_room)
    InboxRow(
        title = title,
        // The member counts are the row's visible second line; the avatar and state description do not repeat them.
        avatar = { RoomAvatar(line.online, line.members, line.working > 0, contentDescription = stringResource(R.string.inbox_room)) },
        modifier = modifier.testTag("room:${row.room.id}"),
        time = rowTime(row.lastActivity, now),
        unread = row.unread,
        selected = selected,
        stateDescription = row.unread.takeIf { it > 0 }?.let { unreadMessages(it) },
        onClick = onClick,
        onLongClick = onLongClick,
        onLongClickLabel = stringResource(R.string.inbox_more_actions),
        supporting = {
            Column(Modifier.testTag("room-line:${row.room.id}"), verticalArrangement = Arrangement.spacedBy(Space.half)) {
                val color = if (line.working > 0) StatusTone.Working.colors().foreground else MaterialTheme.colorScheme.onSurfaceVariant
                Text(counts, style = MaterialTheme.typography.bodyMedium, color = color, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (own != null && (own.at ?: 0) >= (row.lastActivity ?: 0)) OwnMessageLine(own)
                else if (last != null) RowSupportingText(last, maxLines = if (Layout.largeText) 3 else 1)
            }
        },
    )
}

/** A start whose request is still in flight. */
@Composable
fun StartingRow(hostName: String?, engine: String, modifier: Modifier = Modifier) {
    InboxRow(
        title = stringResource(R.string.inbox_starting, hostName ?: stringResource(R.string.inbox_a_host)),
        avatar = {
            Box(Modifier.size(Size.AvatarRow + 6.dp), contentAlignment = Alignment.Center) {
                PresenceAvatar(Engine.of(engine), null)
                CircularProgressIndicator(Modifier.size(Size.AvatarRow + 4.dp), strokeWidth = 2.dp)
            }
        },
        modifier = modifier,
    )
}

/** A tonal disc with a glyph, for Needs-you items that are not a conversation (approval, failed send, start). */
@Composable
private fun ToneAvatar(icon: ImageVector, tone: StatusTone) {
    val colors = tone.colors()
    Box(Modifier.size(Size.AvatarRow + 6.dp), contentAlignment = Alignment.Center) {
        Box(Modifier.size(Size.AvatarRow).background(colors.container, CircleShape), contentAlignment = Alignment.Center) {
            Icon(icon, null, Modifier.size(Size.IconSmall + 4.dp), tint = colors.onContainer)
        }
    }
}

@Composable
private fun kindWord(item: NeedsYouItem.Agent): String = stringResource(when {
    item.kind == NeedsYouKind.Question && item.plan -> R.string.inbox_kind_plan
    item.kind == NeedsYouKind.Question -> R.string.inbox_kind_question
    item.kind == NeedsYouKind.Blocker -> R.string.inbox_kind_blocker
    else -> R.string.inbox_kind_attention
})

private fun kindTone(item: NeedsYouItem.Agent): StatusTone = if (item.kind == NeedsYouKind.Blocker) StatusTone.Error else StatusTone.Attention

/**
 * An agent waiting on the operator: the question, blocker or attention request and, for ≤ 3 choices,
 * the answer buttons. [answering] locks the buttons while an answer is in the outbox.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun NeedsAgentRow(
    item: NeedsYouItem.Agent,
    unread: Int,
    selected: Boolean,
    now: Long,
    canAnswer: Boolean,
    answering: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
    onChoice: (InlineChoice) -> Unit,
    modifier: Modifier = Modifier,
) {
    val agent = item.agent
    val engine = Engine.of(agent.engine)
    val kind = kindWord(item)
    val tone = kindTone(item)
    val state = agentState(agent, now)
    InboxRow(
        title = agentTitleText(agent),
        titleLead = agentTitleLead(agent),
        avatar = { PresenceAvatar(engine, presenceOf(state), contentDescription = engine.label.ifBlank { null }) },
        modifier = modifier.testTag("agent:${agent.id}"),
        host = hostShortName(agentHost(agent)),
        time = rowTime(item.since, now),
        unread = unread,
        selected = selected,
        emphasized = true,
        // The kind ("Question") is visible text; the state description adds what only the ring shows, and the unread count.
        stateDescription = joinLine(stateWord(state), unread.takeIf { it > 0 }?.let { unreadReplies(it) }),
        onClick = onClick,
        onLongClick = onLongClick,
        onLongClickLabel = stringResource(R.string.inbox_more_actions),
        supporting = {
            Column(verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                StatusWord(kind, tone, icon = if (item.kind == NeedsYouKind.Question) AppIcons.Attention else tone.defaultIconOrNull())
                item.needs.summary?.let { Text(it, Modifier.testTag("needs-text:${agent.id}"), style = MaterialTheme.typography.bodyMedium, maxLines = if (Layout.largeText) 6 else 3, overflow = TextOverflow.Ellipsis) }
                // The selected row's chat is open beside it with the same answers in its decision bar: no second set (AN7 R1-44).
                if (item.choices.isNotEmpty() && canAnswer && !selected) {
                    FlowRow(Modifier.padding(top = Space.s1), horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                        item.choices.forEach { choice ->
                            OutlinedButton({ onChoice(choice) }, Modifier.heightIn(min = Size.TouchMin).testTag("choice:${agent.id}:${choice.value}"), enabled = !answering, border = outlinedButtonBorder(!answering)) {
                                Text(choice.label, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            }
                        }
                    }
                    if (answering) Text(stringResource(R.string.inbox_answer_sending), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        },
    )
}

private fun StatusTone.defaultIconOrNull(): ImageVector? = when (this) {
    StatusTone.Error -> AppIcons.Error
    StatusTone.Attention -> AppIcons.Attention
    else -> null
}

/**
 * A host asking for access: the decision is on the row, as on the console. "Allow for 1 hour" uses the approval
 * sheet's default duration, Deny is Deny, and "Other duration…" (or a tap on the row) opens the sheet. The line under
 * the expiry says where the request comes from, so allowing is an informed tap.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ApprovalRow(
    item: NeedsYouItem.Approval,
    now: Long,
    allowFor: String,
    online: Boolean,
    deciding: Boolean,
    failed: Boolean,
    onAllow: () -> Unit,
    onDeny: () -> Unit,
    onOther: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val request = item.request
    val host = hostShortName(request.fqdn) ?: stringResource(R.string.inbox_approval_unknown_host)
    val expires = io.uggs.orchestrator.core.time.epochMillis(request.expiresAt)?.let { at ->
        val minutes = ((at - now + 59_999) / 60_000).coerceAtLeast(1)
        stringResource(R.string.inbox_approval_expires, stringResource(R.string.inbox_duration_min, minutes.toInt()))
    }
    val enabled = online && !deciding
    InboxRow(
        title = stringResource(R.string.inbox_approval_title, host),
        avatar = { ToneAvatar(AppIcons.Shield, StatusTone.Attention) },
        modifier = modifier.testTag("approval:${request.id}"),
        time = rowTime(item.since, now),
        emphasized = true,
        onClick = onOther,
        supporting = {
            // The expiry is the urgency: its own line first, then where the request comes from; the buttons sit under
            // both, so title, expiry and address get the full width at every text size.
            Column(verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                expires?.let { Text(it, Modifier.testTag("approval-expires:${request.id}"), style = MaterialTheme.typography.bodyMedium, color = StatusTone.Attention.colors().foreground) }
                RowSupportingText(joinLine(request.requestIp?.let { stringResource(R.string.inbox_approval_from, it) }, request.fqdn?.takeIf { it != host }), Modifier.testTag("approval-from:${request.id}"))
                FlowRow(Modifier.padding(top = Space.s1), horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                    Button(onAllow, Modifier.heightIn(min = Size.TouchMin).testTag("approval-allow:${request.id}"), enabled = enabled) {
                        if (deciding) CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary)
                        else ActionText(stringResource(R.string.approval_allow, allowFor))
                    }
                    OutlinedButton(onDeny, Modifier.heightIn(min = Size.TouchMin).testTag("approval-deny:${request.id}"), enabled = enabled, border = outlinedButtonBorder(enabled),
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error)) {
                        ActionText(stringResource(R.string.approval_deny))
                    }
                    TextButton(onOther, Modifier.heightIn(min = Size.TouchMin).testTag("approval-other:${request.id}"), enabled = !deciding) { ActionText(stringResource(R.string.inbox_approval_other)) }
                }
                if (!online) Text(stringResource(R.string.inbox_approval_offline), Modifier.testTag("approval-offline:${request.id}"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (failed) Text(stringResource(R.string.inbox_approval_failed), Modifier.testTag("approval-failed:${request.id}").semantics { liveRegion = LiveRegionMode.Polite },
                    style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
            }
        },
    )
}

/** A send the server refused for good (`not_sent`): "Not sent to X", its text, Edit (opens the chat) or Discard. */
@Composable
fun FailedSendRow(item: NeedsYouItem.FailedSend, target: String, text: String?, now: Long, onOpen: () -> Unit, onDiscard: () -> Unit, modifier: Modifier = Modifier) {
    InboxRow(
        title = stringResource(R.string.inbox_failed_title, target),
        avatar = { ToneAvatar(AppIcons.Error, StatusTone.Error) },
        modifier = modifier.testTag("failed-send:${item.sendId}"),
        time = rowTime(item.since, now),
        emphasized = true,
        onClick = onOpen,
        supporting = {
            Column(verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                if (text != null) {
                    Text(
                        stringResource(R.string.inbox_failed_text, text), Modifier.testTag("failed-text:${item.sendId}"),
                        style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis,
                    )
                }
                RowSupportingText(stringResource(if (item.errorCode == "agent_offline") R.string.inbox_failed_offline else R.string.inbox_failed_generic))
                RowActions {
                    // Edit is the recovery and the primary action, tonal like Review and Check again; Discard stays quiet.
                    FilledTonalButton(onOpen, Modifier.heightIn(min = Size.TouchMin).testTag("edit-send:${item.sendId}")) { ActionText(stringResource(R.string.inbox_edit)) }
                    TextButton(onDiscard, Modifier.heightIn(min = Size.TouchMin).testTag("discard-send:${item.sendId}")) { ActionText(stringResource(R.string.inbox_discard)) }
                }
            }
        },
    )
}

/** A start whose outcome is unknown: Check again (same request) or Discard. */
@Composable
fun UnknownStartRow(item: NeedsYouItem.UnknownStart, checking: Boolean, stillUnknown: Boolean, now: Long, onCheck: () -> Unit, onDiscard: () -> Unit, modifier: Modifier = Modifier) {
    val host = item.start.hostName ?: stringResource(R.string.inbox_a_host)
    InboxRow(
        title = stringResource(R.string.inbox_start_unknown, host),
        avatar = { ToneAvatar(AppIcons.Terminal, StatusTone.Warning) },
        modifier = modifier.testTag("start:${item.start.clientMessageId}"),
        time = rowTime(item.since, now),
        emphasized = true,
        supporting = {
            Column(verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                RowSupportingText(stringResource(R.string.inbox_start_unknown_body), maxLines = 4)
                // "Check again" came back without an answer again: say so (and announce it) instead of silently re-arming.
                if (stillUnknown && !checking) {
                    // A status is glyph + word + colour, never tinted text alone.
                    Row(
                        Modifier.testTag("start-still-unknown:${item.start.clientMessageId}").semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
                        horizontalArrangement = Arrangement.spacedBy(Space.s2),
                    ) {
                        Icon(AppIcons.Warning, null, Modifier.size(Size.IconSmall), tint = StatusTone.Warning.colors().foreground)
                        Text(stringResource(R.string.inbox_start_still_unknown), style = MaterialTheme.typography.bodyMedium, color = StatusTone.Warning.colors().foreground)
                    }
                }
                RowActions {
                    FilledTonalButton(onCheck, Modifier.heightIn(min = Size.TouchMin).testTag("check-start:${item.start.clientMessageId}"), enabled = !checking) {
                        ActionText(stringResource(if (checking) R.string.inbox_checking else R.string.inbox_check_again))
                    }
                    TextButton(onDiscard, Modifier.heightIn(min = Size.TouchMin).testTag("discard-start:${item.start.clientMessageId}"), enabled = !checking) { ActionText(stringResource(R.string.inbox_discard)) }
                }
            }
        },
    )
}

/** An account whose login needs the operator: opens its detail on the Quotas tab. */
@Composable
fun SignInRow(item: NeedsYouItem.SignIn, onOpen: () -> Unit, modifier: Modifier = Modifier) {
    val engine = Engine.of(item.account.engine)
    val engineName = engine.label.ifBlank { item.account.engine }
    val title = item.account.name?.takeIf { it.isNotBlank() }?.let { stringResource(R.string.inbox_sign_in, engineName, it) }
        ?: stringResource(R.string.inbox_sign_in_unnamed, engineName)
    InboxRow(
        title = title,
        avatar = { PresenceAvatar(engine, null) },
        modifier = modifier.testTag("account:${item.account.engine}:${item.account.accountId}"),
        emphasized = true,
        onClick = onOpen,
        supporting = {
            Column(verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                StatusWord(stringResource(R.string.inbox_kind_attention), StatusTone.Error)
                RowSupportingText(stringResource(R.string.inbox_sign_in_body))
            }
        },
    )
}

/** A row's buttons: they wrap as whole buttons onto the next line when the text is large, never mid-word. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RowActions(content: @Composable () -> Unit) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s1)) { content() }
}

/** A button label on one line: a word is never split across lines. */
@Composable
private fun ActionText(text: String) {
    Text(text, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
}
