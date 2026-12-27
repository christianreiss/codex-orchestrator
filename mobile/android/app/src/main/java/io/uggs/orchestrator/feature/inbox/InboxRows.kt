package io.uggs.orchestrator.feature.inbox

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.Hyphens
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
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.PresenceAvatar
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.RoomAvatar
import io.uggs.orchestrator.ui.components.RowSupportingText
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.ToneAvatar
import io.uggs.orchestrator.ui.components.buttonLineGap
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.roomIcon
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import kotlinx.coroutines.delay

/*
 * The rows of the Agents list, on the shared [InboxRow] frame: who, where, since when, and one line of what is going on.
 * Each row's test tag is its kind and id (`agent:<id>`, `room:<id>`, `failed-send:<id>`, `start:<id>`).
 */

private fun joinLine(vararg parts: String?): String = parts.filterNotNull().filter { it.isNotBlank() }.joinToString(" · ")

/** The wall clock, once a second while it is on screen. */
@Composable
internal fun secondsClock(): Long {
    val now by produceState(Clock.System.now()) { while (true) { value = Clock.System.now(); delay(1_000) } }
    return now
}

/** An agent: a running turn says how long it runs where the others say when they last spoke. */
@Composable
fun AgentInboxRow(row: InboxEntry.AgentRow, own: OwnLine?, selected: Boolean, now: Long, onClick: () -> Unit, onLongClick: (() -> Unit)?, modifier: Modifier = Modifier) {
    val agent = row.agent
    val engine = Engine.of(agent.engine)
    val line = agentLine(row, own)
    // The state word goes into the state description only when the visible line does not already say it
    // (Ready with a preview, or the own-message line); otherwise TalkBack would hear it twice.
    val stateVisible = when (line) {
        is RowLine.Working -> true
        is RowLine.Own -> false
        is RowLine.Status -> !(line.state == AgentState.Ready && line.preview != null)
    }
    val since = (line as? RowLine.Working)?.since
    InboxRow(
        title = agentNameText(agent),
        // One avatar per agent, as in the conversation header: the engine logo. Never an initial on a hashed hue, which
        // read as a state or an engine it is not.
        avatar = { PresenceAvatar(engine, presenceOf(row.state), contentDescription = engine.label) },
        modifier = modifier.testTag("agent:${agent.id}"),
        host = hostShortName(agentHost(agent)),
        time = if (since != null) durationText(secondsClock() - since) else rowTime(row.lastActivity, now),
        unread = row.unread,
        selected = selected,
        stateDescription = joinLine(stateWord(row.state).takeUnless { stateVisible }, row.unread.takeIf { it > 0 }?.let { unreadReplies(it) }),
        onClick = onClick,
        onLongClick = onLongClick,
        onLongClickLabel = stringResource(R.string.inbox_more_actions),
        supporting = { AgentLine(line, Modifier.testTag("agent-line:${agent.id}")) },
    )
}

/** The one line below the name; at large text it may wrap. */
@Composable
private fun LineText(text: AnnotatedString, modifier: Modifier = Modifier) {
    Text(text, modifier, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = if (Layout.largeText) 3 else 1, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun AgentLine(line: RowLine, modifier: Modifier = Modifier) {
    when (line) {
        is RowLine.Working -> {
            val color = StatusTone.Working.colors().foreground
            LineText(buildAnnotatedString {
                withStyle(SpanStyle(color = color, fontWeight = FontWeight.Medium)) { append(stringResource(R.string.inbox_state_working)) }
                if (line.preview != null) append(" · ${line.preview}")
            }, modifier)
        }
        is RowLine.Own -> OwnMessageLine(line.own, modifier)
        // A ready agent is what the section says; its last words are the line.
        is RowLine.Status -> LineText(AnnotatedString(joinLine(stateWord(line.state).takeUnless { line.state == AgentState.Ready && line.preview != null }, line.preview)), modifier)
    }
}

/** The own message nobody has answered yet: how far it got, and its words while they are only here. */
@Composable
private fun OwnMessageLine(own: OwnLine, modifier: Modifier = Modifier) {
    val style = MaterialTheme.typography.bodySmall
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val label = @Composable { DeliveryLabel(deliveryGlyph(own.delivery.kind), deliveryWord(own.delivery), showWord = true, tone = deliveryTone(own.delivery.kind), style = style) }
    val text = own.text?.let { stringResource(R.string.inbox_you, it) }
    if (text != null && Layout.largeText) Column(modifier, verticalArrangement = Arrangement.spacedBy(Space.half)) { label(); LineText(AnnotatedString(text)) }
    else Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
        if (text == null) Text(stringResource(R.string.inbox_you_status, ""), style = style, color = muted, maxLines = 1)
        label()
        if (text != null) Text("· $text", Modifier.weight(1f, fill = false), style = style, color = muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** A room: who is there, who works, and what was said last. */
@Composable
fun RoomInboxRow(row: InboxEntry.RoomRow, own: OwnLine?, selected: Boolean, now: Long, onClick: () -> Unit, onLongClick: (() -> Unit)?, modifier: Modifier = Modifier) {
    val line = roomLine(row)
    val closed = row.room.status != null && row.room.status !in setOf("open", "adjourning")
    val counts = when {
        closed -> stringResource(R.string.search_room_closed)
        line.online == 0 -> stringResource(R.string.search_room_none_online)
        else -> joinLine(
            pluralStringResource(R.plurals.inbox_room_online, line.members, line.online, line.members),
            line.working.takeIf { it > 0 }?.let { pluralStringResource(R.plurals.inbox_room_working, it, it) },
        )
    }
    val last = line.snippet?.let { if (line.author != null) stringResource(R.string.inbox_room_author, line.author, it) else it }
    InboxRow(
        title = row.room.title?.takeIf { it.isNotBlank() } ?: stringResource(R.string.inbox_unnamed_room),
        // The member counts are the row's visible second line; the avatar and state description do not repeat them.
        avatar = { RoomAvatar(line.online, line.working > 0, contentDescription = stringResource(R.string.inbox_room), icon = roomIcon(row.room.kind)) },
        modifier = modifier.testTag("room:${row.room.id}"),
        time = rowTime(row.lastActivity, now),
        unread = row.unread,
        selected = selected,
        stateDescription = row.unread.takeIf { it > 0 }?.let { unreadMessages(it) },
        onClick = onClick,
        onLongClick = onLongClick,
        onLongClickLabel = stringResource(R.string.inbox_more_actions),
        supporting = {
            val tag = Modifier.testTag("room-line:${row.room.id}")
            if (own != null && (own.at ?: 0) >= (row.lastActivity ?: 0)) OwnMessageLine(own, tag) else LineText(AnnotatedString(joinLine(counts, last)), tag)
        },
    )
}

/** A start whose request is still in flight. */
@Composable
fun StartingRow(hostName: String?, engine: String, modifier: Modifier = Modifier) {
    InboxRow(
        title = stringResource(R.string.inbox_starting, hostName ?: stringResource(R.string.inbox_a_host)),
        avatar = {
            Box(Modifier.size(Size.AvatarRow), contentAlignment = Alignment.Center) {
                PresenceAvatar(Engine.of(engine), null)
                CircularProgressIndicator(Modifier.size(Size.AvatarRow), strokeWidth = 2.dp)
            }
        },
        modifier = modifier,
    )
}

@Composable
private fun kindWord(item: NeedsYouItem.Agent): String = stringResource(when {
    item.kind == NeedsYouKind.Question && item.plan -> R.string.inbox_kind_plan
    item.kind == NeedsYouKind.Question -> R.string.inbox_kind_question
    item.kind == NeedsYouKind.Blocker -> R.string.inbox_kind_blocker
    else -> R.string.inbox_kind_attention
})

/**
 * An agent waiting for the operator: the whole question and, for up to three choices, the answers below it. A long question
 * is read and answered in its chat. [answering] locks the buttons while an answer is on its way.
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
    val state = agentState(agent, now)
    // The selected row's chat is open beside it with the same answers in its decision bar: no second set (AN7 R1-44).
    val ask = askOf(item, canAnswer && !selected)
    val kind = kindWord(item)
    val tone = if (item.kind == NeedsYouKind.Blocker) StatusTone.Error else StatusTone.Attention
    InboxRow(
        title = agentNameText(agent),
        avatar = { PresenceAvatar(engine, presenceOf(state), contentDescription = engine.label.ifBlank { null }, attention = true) },
        modifier = modifier.testTag("agent:${agent.id}"),
        host = hostShortName(agentHost(agent)),
        time = rowTime(item.since, now),
        unread = unread,
        selected = selected,
        // The kind ("Question") is visible text; the state description adds what only the mark shows, and the unread count.
        stateDescription = joinLine(stateWord(state), unread.takeIf { it > 0 }?.let { unreadReplies(it) }),
        onClick = onClick,
        onLongClick = onLongClick,
        onLongClickLabel = stringResource(R.string.inbox_more_actions),
        supporting = {
            val color = tone.colors().foreground
            Text(
                buildAnnotatedString {
                    withStyle(SpanStyle(color = color, fontWeight = FontWeight.Medium)) { append(kind) }
                    if (ask.text != null) append(": ${ask.text}")
                },
                Modifier.testTag("needs-text:${agent.id}"), style = MaterialTheme.typography.bodySmall,
                maxLines = when { ask.choices.isNotEmpty() -> Int.MAX_VALUE; Layout.largeText -> 6; else -> 3 }, overflow = TextOverflow.Ellipsis,
            )
        },
        below = if (ask.choices.isEmpty()) null else ({
            FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                ask.choices.forEach { choice ->
                    SecondaryButton({ onChoice(choice) }, Modifier.testTag("choice:${agent.id}:${choice.value}"), enabled = !answering) { Text(choice.label, maxLines = 3, overflow = TextOverflow.Ellipsis) }
                }
            }
            if (answering) Text(stringResource(R.string.inbox_answer_sending), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }),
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
        onClick = onOpen,
        supporting = {
            if (text != null) Text(stringResource(R.string.inbox_failed_text, text), Modifier.testTag("failed-text:${item.sendId}"), style = MaterialTheme.typography.bodySmall, maxLines = 3, overflow = TextOverflow.Ellipsis)
            // What to do about it is the point of the row: never cut.
            RowSupportingText(stringResource(if (item.errorCode == "agent_offline") R.string.inbox_failed_offline else R.string.inbox_failed_generic), maxLines = 5)
        },
        below = {
            RowActions {
                SecondaryButton(onOpen, Modifier.testTag("edit-send:${item.sendId}")) { ActionText(stringResource(R.string.inbox_edit)) }
                QuietButton(onDiscard, Modifier.testTag("discard-send:${item.sendId}"), muted = true, flush = true) { ActionText(stringResource(R.string.inbox_discard)) }
            }
        },
    )
}

/** A start whose outcome is unknown: Check again (same request) or Discard. */
@Composable
fun UnknownStartRow(item: NeedsYouItem.UnknownStart, checking: Boolean, stillUnknown: Boolean, now: Long, onCheck: () -> Unit, onDiscard: () -> Unit, modifier: Modifier = Modifier) {
    val id = item.start.clientMessageId
    InboxRow(
        title = stringResource(R.string.inbox_start_unknown, item.start.hostName ?: stringResource(R.string.inbox_a_host)),
        avatar = { ToneAvatar(AppIcons.Terminal, StatusTone.Warning) },
        modifier = modifier.testTag("start:$id"),
        time = rowTime(item.since, now),
        supporting = {
            Text(stringResource(R.string.inbox_start_unknown_body), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            // "Check again" came back without an answer again: say so (and announce it) instead of silently re-arming.
            if (stillUnknown && !checking) Row(
                Modifier.testTag("start-still-unknown:$id").semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
                horizontalArrangement = Arrangement.spacedBy(Space.s2),
            ) {
                // A status is glyph + word + colour, never tinted text alone.
                Icon(AppIcons.Warning, null, Modifier.size(Size.IconInline), tint = StatusTone.Warning.colors().foreground)
                Text(stringResource(R.string.inbox_start_still_unknown), style = MaterialTheme.typography.bodySmall, color = StatusTone.Warning.colors().foreground)
            }
        },
        below = {
            RowActions {
                SecondaryButton(onCheck, Modifier.testTag("check-start:$id"), enabled = !checking) { ActionText(stringResource(if (checking) R.string.inbox_checking else R.string.inbox_check_again)) }
                QuietButton(onDiscard, Modifier.testTag("discard-start:$id"), enabled = !checking, muted = true, flush = true) { ActionText(stringResource(R.string.inbox_discard)) }
            }
        },
    )
}

/** A row's buttons: they wrap as whole buttons onto the next line when the text is large, never mid-word. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RowActions(content: @Composable () -> Unit) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(buttonLineGap())) { content() }
}

/** A button label: one line, two at large text. It breaks between words, never inside one. */
@Composable
private fun ActionText(text: String) {
    val large = Layout.largeText
    Text(text, maxLines = if (large) 2 else 1, softWrap = large, overflow = TextOverflow.Ellipsis, style = LocalTextStyle.current.copy(hyphens = Hyphens.None))
}
