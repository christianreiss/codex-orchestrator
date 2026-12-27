package io.uggs.orchestrator.feature.conversation

import android.content.ClipData
import android.os.Build
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.domain.timeline.ChatMessage
import io.uggs.orchestrator.domain.timeline.MessageKey
import io.uggs.orchestrator.domain.timeline.ReplyPreview
import io.uggs.orchestrator.domain.timeline.StatusLine
import io.uggs.orchestrator.feature.conversation.markdown.ChatMarkdown
import io.uggs.orchestrator.feature.conversation.markdown.TypedText
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.DeliveryGlyph
import io.uggs.orchestrator.ui.components.DeliveryLabel
import io.uggs.orchestrator.ui.components.DeliveryTone
import io.uggs.orchestrator.ui.components.DotState
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.MarkedAvatar
import io.uggs.orchestrator.ui.components.PresenceAvatar
import io.uggs.orchestrator.ui.components.QUIET_INSET
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.StatusDot
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import io.uggs.orchestrator.ui.theme.rememberAnimationsEnabled
import io.uggs.orchestrator.ui.theme.rememberHaptics
import io.uggs.orchestrator.ui.theme.sectionHeader
import io.uggs.orchestrator.ui.theme.tabular
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/**
 * The timeline, newest at the bottom: a reversed list, so it follows new messages while the
 * operator reads the end and holds its place while they read history ("New messages" pill instead).
 */
@Composable
internal fun Timeline(ui: ConversationUi, vm: ConversationViewModel, onReply: (io.uggs.orchestrator.domain.timeline.MessageKey?) -> Unit) {
    val rows = ui.rows
    val reversed = remember(rows) { rows.asReversed() }
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val animate = rememberAnimationsEnabled()
    var actionsFor by remember { mutableStateOf<ChatMessage?>(null) }
    var dividerScrolled by rememberSaveable(ui.target.key) { mutableStateOf(false) }
    val atEnd by remember { derivedStateOf { list.firstVisibleItemIndex == 0 && list.firstVisibleItemScrollOffset < 48 } }
    // The newest reply the operator has seen at the end of the list; a later one while reading history shows the pill.
    var seenNewest by rememberSaveable(ui.target.key) { mutableStateOf(ui.newestReplyKey) }
    if (atEnd && seenNewest != ui.newestReplyKey) seenNewest = ui.newestReplyKey
    val pill = !atEnd && ui.newestReplyKey != null && ui.newestReplyKey != seenNewest

    // Open at the first unread message, once.
    LaunchedEffect(ui.firstUnreadKey, reversed.size) {
        if (dividerScrolled || ui.firstUnreadKey == null || reversed.isEmpty()) return@LaunchedEffect
        val index = reversed.indexOfFirst { it is ConversationRow.UnreadDivider }
        if (index > 0) {
            // The divider goes to the upper third, so the unread messages below it are in view; when they are short,
            // the list stops at its end on its own. (A fixed 200 px left the newest message cut off by the composer.)
            val viewport = snapshotFlow { list.layoutInfo.viewportSize.height }.first { it > 0 }
            list.scrollToItem(index, -(viewport * 2 / 3))
        }
        dividerScrolled = true
    }
    // While the end is in view, a new row (reply, working line, delivery change) keeps it in view; a kept
    // scroll position would otherwise hold the old last row and push the new one below the screen.
    val newestRow = rows.lastOrNull()?.key
    var lastNewest by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(newestRow) {
        val previous = lastNewest
        lastNewest = newestRow
        if (previous != null && previous != newestRow && list.layoutInfo.visibleItemsInfo.any { it.key == previous }) list.scrollToItem(0)
    }
    // A message the operator just sent brings the end of the conversation into view.
    val newestLocal = remember(rows) { rows.lastOrNull { it is ConversationRow.Bubble && it.own && it.message.localId != null }?.key }
    LaunchedEffect(newestLocal) {
        if (newestLocal != null) { dividerScrolled = true; list.scrollToItem(0) }
    }
    // Reading the newest reply marks the conversation read.
    LaunchedEffect(list, ui.newestReplyKey) {
        val key = ui.newestReplyKey ?: return@LaunchedEffect
        snapshotFlow { list.layoutInfo.visibleItemsInfo.any { it.key == key } }.distinctUntilChanged().filter { it }.collect { vm.markRead() }
    }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        // With room for it, avatars and times stand beside the messages; on a phone the text has the whole width.
        val wide = maxWidth >= WIDE && !Layout.largeText
        LazyColumn(
            Modifier.fillMaxSize().testTag("conversation-timeline"),
            state = list,
            reverseLayout = true,
            contentPadding = PaddingValues(top = Space.s2, bottom = Space.s6),
        ) {
            items(reversed, key = { it.key }, contentType = { it::class }) { row ->
                Box(Modifier.contentWidth(MaxWidth.Chat).padding(horizontal = Layout.gutter)) {
                    RowContent(row, ui, vm, wide, onLongPress = { actionsFor = it })
                }
            }
            if (ui.earlier) item(key = "earlier") {
                Box(Modifier.contentWidth(MaxWidth.Chat), contentAlignment = Alignment.Center) {
                    QuietButton(vm::loadEarlier, Modifier.testTag("load-earlier"), enabled = !ui.loadingEarlier) {
                        Text(stringResource(R.string.chat_earlier))
                    }
                }
            }
        }
        // Older messages lie under the header: the same hairline every other screen shows once it is scrolled.
        if (list.canScrollForward) RowDivider(Modifier.align(Alignment.TopCenter))
        if (rows.isEmpty()) EmptyTimeline(invite = ui.composer.block == null)
        AnimatedVisibility(pill, Modifier.align(Alignment.BottomCenter).padding(bottom = Space.s3), enter = fadeIn(), exit = fadeOut()) {
            Surface(
                onClick = { scope.launch { if (animate) list.animateScrollToItem(0) else list.scrollToItem(0) } },
                modifier = Modifier.heightIn(min = Size.Control).testTag("new-messages"),
                shape = AppShape.Pill, color = AppTheme.status.raised, contentColor = MaterialTheme.colorScheme.primary,
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant), shadowElevation = 3.dp,
            ) {
                Row(Modifier.padding(horizontal = Space.s4, vertical = Space.s2), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                    Icon(AppIcons.ArrowDown, null, Modifier.size(Size.IconSmall))
                    Text(stringResource(R.string.chat_new_messages), style = MaterialTheme.typography.labelLarge)
                }
            }
        }
    }
    actionsFor?.let { message -> MessageActions(message, own = rows.any { it is ConversationRow.Bubble && it.own && it.message.key == message.key }, ui, onDismiss = { actionsFor = null }, onReply = { onReply(message.key); actionsFor = null },
        onCopied = { vm.notify(ConversationEffect.Copied) }) }
}

@Composable
private fun EmptyTimeline(invite: Boolean) {
    Column(Modifier.fillMaxSize().padding(Space.s6), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
        Text(stringResource(R.string.chat_empty_title), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
        // No invitation to write when the composer below says nothing can be sent.
        if (invite) Text(stringResource(R.string.chat_empty_body), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

@Composable
private fun RowContent(row: ConversationRow, ui: ConversationUi, vm: ConversationViewModel, wide: Boolean, onLongPress: (ChatMessage) -> Unit) {
    when (row) {
        is ConversationRow.Day -> TimeLabel(dayText(row.date), Modifier.padding(top = 28.dp, bottom = Space.s1), heading = true)
        is ConversationRow.Pause -> TimeLabel(clockText(row.time), Modifier.padding(top = Space.s6))
        is ConversationRow.UnreadDivider -> UnreadDividerRow()
        is ConversationRow.Bubble -> BubbleRow(row, ui, vm, wide, onLongPress)
        is ConversationRow.Run -> RunRow(row)
        is ConversationRow.Lifecycle -> LifecycleRow(row.line)
        is ConversationRow.Question -> QuestionRow(row)
        is ConversationRow.Working -> WorkingRow(row)
    }
}

/** A day, or the time after a longer pause: small and centred, never a line of its own weight. */
@Composable
private fun TimeLabel(text: String, modifier: Modifier, heading: Boolean = false) {
    Text(text, modifier.fillMaxWidth().then(if (heading) Modifier.semantics { heading() } else Modifier), textAlign = TextAlign.Center,
        style = MaterialTheme.typography.labelMedium.tabular.copy(fontWeight = if (heading) FontWeight.Medium else FontWeight.Normal), color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun UnreadDividerRow() {
    Row(Modifier.fillMaxWidth().padding(top = Space.s6).testTag("unread-divider"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        HorizontalDivider(Modifier.weight(1f), color = MaterialTheme.colorScheme.primary.copy(alpha = 0.4f))
        Text(stringResource(R.string.chat_unread_divider), style = MaterialTheme.typography.sectionHeader, color = MaterialTheme.colorScheme.primary)
        HorizontalDivider(Modifier.weight(1f), color = MaterialTheme.colorScheme.primary.copy(alpha = 0.4f))
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun BubbleRow(row: ConversationRow.Bubble, ui: ConversationUi, vm: ConversationViewModel, wide: Boolean, onLongPress: (ChatMessage) -> Unit) {
    val message = row.message
    val replyLabel = stringResource(R.string.chat_action_reply)
    val copyLabel = stringResource(R.string.chat_action_copy)
    val actionsLabel = stringResource(R.string.chat_message_actions)
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    val time = clockText(message.createdAt)
    // A message is not a button: a tap does nothing, a long press opens its actions. Screen readers get the
    // same sheet as the long-press action plus Reply and Copy text directly, and hear the time the eye finds there.
    val press = Modifier
        .pointerInput(message.key) { detectTapGestures(onLongPress = { onLongPress(message) }) }
        .semantics {
            if (time.isNotEmpty()) stateDescription = time
            onLongClick(label = actionsLabel) { onLongPress(message); true }
            customActions = listOfNotNull(
                CustomAccessibilityAction(replyLabel) { vm.replyTo(message.key); true },
                if (message.text.isNotBlank()) CustomAccessibilityAction(copyLabel) {
                    scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("message", message.text))) }; true
                } else null,
            )
        }
    // Messages that follow each other are one group and stand close together.
    Column(Modifier.fillMaxWidth().padding(top = if (row.startsGroup) Space.s6 else Space.s1).testTag("bubble-${row.key}")) {
        if (row.own) OwnMessage(row, ui, vm, wide, time, press) else OtherMessage(row, ui, vm, wide, time, press)
    }
}

/** An own message: a tinted bubble at the right; the last of a group points at its side. */
@Composable
private fun ColumnScope.OwnMessage(row: ConversationRow.Bubble, ui: ConversationUi, vm: ConversationViewModel, wide: Boolean, time: String, press: Modifier) {
    val direct = row.delivery as? DeliveryUi.Direct
    val share = if (wide) 0.2f else 0.12f
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.End) {
        Spacer(Modifier.weight(share))
        // Beside the bubble: how far an older message got, as a quiet sign, and with room for it the time.
        Row(Modifier.padding(end = Space.s2, bottom = 10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            if (direct != null && !direct.word) DeliverySign(direct, row.key)
            // A phone has the time in the page; a room has it only in the lines above the others' messages.
            if ((wide || ui.target is ConversationTarget.Room) && row.endsGroup && time.isNotEmpty()) Time(time)
        }
        Surface(press.weight(1f - share, fill = false), shape = if (row.endsGroup) LastBubble else AppShape.Bubble,
            color = MaterialTheme.colorScheme.primaryContainer, contentColor = MaterialTheme.colorScheme.onSurface) {
            Column(Modifier.padding(horizontal = Space.s4, vertical = Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                row.quote?.let { Quote(it) }
                MessageBody(row.message, ui, own = true)
            }
        }
    }
    when (val delivery = row.delivery) {
        is DeliveryUi.Direct -> if (delivery.word) DirectDelivery(delivery, vm, row.key)
        is DeliveryUi.RoomAskUi -> if (delivery.latest) RoomAskLine(delivery, row.key)
        null -> Unit
    }
}

/** Somebody else's message reads as plain text over the whole width; only what waits for a "Got it" stands on a ground of its own. */
@Composable
private fun OtherMessage(row: ConversationRow.Bubble, ui: ConversationUi, vm: ConversationViewModel, wide: Boolean, time: String, press: Modifier) {
    val message = row.message
    val severity = severityText(message.severity)
    if (severity != null && !message.acknowledged) return ImportantMessage(row, severity, ui, vm, press)
    val body: @Composable () -> Unit = {
        Column(press.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            // An acknowledged important message keeps a muted marker.
            if (severity != null) Text(severity, Modifier.testTag("settled-important"), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            row.quote?.let { Quote(it) }
            MessageBody(message, ui)
        }
    }
    val named = ui.target is ConversationTarget.Room
    if (!wide) {
        if (named && row.startsGroup) AuthorLine(row, time, Modifier.padding(bottom = Space.s1), avatar = true)
        body()
    } else Row(horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
        Box(Modifier.width(Size.AvatarMessage)) { if (row.startsGroup) AuthorAvatar(row) }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Space.half)) {
            if (named && row.startsGroup) AuthorLine(row, time)
            body()
        }
        Box(Modifier.width(72.dp).padding(top = Space.s1), contentAlignment = Alignment.TopEnd) { if (!named && row.startsGroup && time.isNotEmpty()) Time(time) }
    }
}

@Composable
private fun Time(text: String, modifier: Modifier = Modifier) =
    Text(text, modifier.clearAndSetSemantics {}, style = MaterialTheme.typography.labelMedium.tabular.copy(fontWeight = FontWeight.Normal), color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)

/** Who wrote a group of messages in a room, and when. */
@Composable
private fun AuthorLine(row: ConversationRow.Bubble, time: String, modifier: Modifier = Modifier, avatar: Boolean = false) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        if (avatar) AuthorAvatar(row, Modifier.padding(end = Space.half))
        Text(row.author ?: stringResource(R.string.chat_member_unnamed), Modifier.weight(1f, fill = false), style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (time.isNotEmpty()) Time(time)
    }
}

@Composable
private fun AuthorAvatar(row: ConversationRow.Bubble, modifier: Modifier = Modifier) {
    if (row.engine == null) MarkedAvatar(AppIcons.Person, null, modifier, size = Size.AvatarMessage)
    else PresenceAvatar(Engine.of(row.engine), null, modifier, size = Size.AvatarMessage)
}

/** A message that waits for the operator's "Got it": the word in its colour, the text in ink, the button below. */
@Composable
private fun ImportantMessage(row: ConversationRow.Bubble, severity: String, ui: ConversationUi, vm: ConversationViewModel, press: Modifier) {
    val message = row.message
    val failure = message.severity != "important"
    val colors = (if (failure) StatusTone.Error else StatusTone.Attention).colors()
    Surface(press.fillMaxWidth(), shape = AppShape.Control, color = colors.container, contentColor = MaterialTheme.colorScheme.onSurface) {
        Column(Modifier.padding(Space.s4), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                StatusDot(if (failure) DotState.Failed else DotState.Attention)
                Text(severity, style = MaterialTheme.typography.labelLarge, color = colors.onContainer)
            }
            row.quote?.let { Quote(it) }
            MessageBody(message, ui)
            val noticeId = message.noticeId
            val cursor = (message.key as? MessageKey.PortalEvent)?.cursor
            // The highlight lasts until the operator says he has read it; reading alone settles nothing.
            when {
                noticeId != null && noticeId in ui.openNoticeIds -> Settle(ui.noticeErrors[noticeId], R.string.chat_resolve_notice, noticeId !in ui.resolvingNotices, "resolve-notice:$noticeId") { vm.resolveNotice(noticeId) }
                cursor != null && ui.canAcknowledge -> Settle(ui.acknowledgeErrors[cursor], R.string.chat_acknowledge_important, cursor !in ui.acknowledging, "acknowledge-important:$cursor") { vm.acknowledgeImportant(cursor) }
            }
        }
    }
}

@Composable
private fun Settle(problem: ConversationProblem?, label: Int, enabled: Boolean, tag: String, onClick: () -> Unit) {
    if (problem != null) Text(stringResource(problemRes(problem)), Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
    SecondaryButton(onClick, Modifier.testTag(tag), enabled = enabled) { Text(stringResource(label)) }
}

@Composable
private fun MessageBody(message: ChatMessage, ui: ConversationUi, own: Boolean = false) {
    if (message.attachments.isNotEmpty()) AttachmentTiles(ui.target.key, message.attachments)
    if (message.text.isBlank()) return
    val collapsed = remember(message.text) { collapsedMarkdown(message.text) }
    var expanded by rememberSaveable(message.key.toString()) { mutableStateOf(false) }
    val text = if (collapsed != null && !expanded) collapsed else message.text
    // An agent gets the words as they were typed, so an own message in its chat shows them that way too.
    if (own && ui.target is ConversationTarget.Direct) TypedText(text) else ChatMarkdown(text)
    if (collapsed != null) QuietButton({ expanded = !expanded }, flush = !own) {
        Text(stringResource(if (expanded) R.string.chat_show_less else R.string.chat_show_more))
    }
}

/** The message this one answers, in two lines. */
@Composable
private fun Quote(preview: ReplyPreview) {
    val ink = MaterialTheme.colorScheme.onSurface
    Column(Modifier.clip(AppShape.Chip).background(ink.copy(alpha = if (AppTheme.isDark) 0.07f else 0.045f)).padding(horizontal = Space.s3, vertical = 6.dp).semantics(mergeDescendants = true) {}) {
        Text(quoteAuthor(preview.author), style = MaterialTheme.typography.labelLarge, color = ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(quoteContent(preview.content), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

/** The sign alone, for an older message. */
@Composable
private fun DeliverySign(delivery: DeliveryUi.Direct, key: String) {
    val stable = deliveryStateWord(delivery.shown, delivery.agentName)
    Box(Modifier.testTag("delivery-$key")) {
        Box(Modifier.testTag("delivery-state").clearAndSetSemantics { stateDescription = stable }) {
            DeliveryLabel(deliveryGlyph(delivery.shown), stable, showWord = false, tone = deliveryTone(delivery.shown))
        }
    }
}

/** How far the newest own message got, or why one failed: sign, word and what can still be done, on one line under the bubble. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ColumnScope.DirectDelivery(delivery: DeliveryUi.Direct, vm: ConversationViewModel, key: String) {
    val shown = delivery.shown
    val ticking = shown.kind == io.uggs.orchestrator.domain.DeliveryKind.Working || shown.kind == io.uggs.orchestrator.domain.DeliveryKind.NotSentRetrying
    val now = rememberNow(ticking)
    val word = deliveryWord(shown, delivery.agentName, now)
    val stable = deliveryStateWord(shown, delivery.agentName)
    val haptics = rememberHaptics()
    val acts = delivery.actions.isNotEmpty()
    FlowRow(
        // The last word ends where the bubble ends; only its press area reaches further out.
        Modifier.align(Alignment.End).padding(top = if (acts) 0.dp else Space.s1).then(if (acts) Modifier.offset(x = QUIET_INSET) else Modifier).testTag("delivery-$key"),
        horizontalArrangement = Arrangement.End, itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        // One word per node: the visible word is the description.
        Box(Modifier.testTag("delivery-state").clearAndSetSemantics { contentDescription = stable }) {
            DeliveryLabel(deliveryGlyph(shown), word, tone = deliveryTone(shown), style = MaterialTheme.typography.bodySmall)
        }
        delivery.actions.forEach { action ->
            QuietButton(
                onClick = {
                    when (action) {
                        DeliveryAction.Withdraw -> { haptics.reject(); delivery.messageId?.let(vm::withdraw) }
                        DeliveryAction.RetryNow -> { haptics.confirm(); delivery.localId?.let(vm::retry) }
                        DeliveryAction.Edit -> delivery.localId?.let { vm.discard(it, edit = true) }
                        DeliveryAction.Discard -> { haptics.reject(); delivery.localId?.let { vm.discard(it, edit = false) } }
                    }
                },
                enabled = !delivery.busy, muted = action == DeliveryAction.Discard,
                modifier = Modifier.testTag("delivery-action-${action.name.lowercase()}")) { Text(actionLabel(action), style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium), maxLines = 1, softWrap = false) }
        }
    }
}

/** "2 of 3 answered · 1 working": it opens to one line per agent that was asked. */
@Composable
private fun ColumnScope.RoomAskLine(delivery: DeliveryUi.RoomAskUi, key: String) {
    var open by rememberSaveable(key) { mutableStateOf(false) }
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(Modifier.align(Alignment.End).testTag("room-delivery-$key"), horizontalAlignment = Alignment.End) {
        Row(
            Modifier.heightIn(min = Size.TouchMin)
                .clickable(onClickLabel = stringResource(if (open) R.string.chat_ask_hide else R.string.chat_ask_show), role = Role.Button) { open = !open }.testTag("room-ask"),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1),
        ) {
            Text(askSummary(delivery.ask), Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodySmall, color = muted, textAlign = TextAlign.End)
            Icon(if (open) AppIcons.ArrowUp else AppIcons.ArrowDown, null, Modifier.size(Size.IconInline), tint = muted)
        }
        if (open) Column(Modifier.testTag("room-ask-members"), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(6.dp)) {
            delivery.ask.members.forEach { member ->
                val name = member.name ?: stringResource(R.string.chat_member_unnamed)
                val word = recipientWord(member.state)
                val failed = recipientTone(member.state) == StatusTone.Error
                Row(Modifier.testTag("room-ask-member-${member.addressId}").clearAndSetSemantics { contentDescription = "$name, $word" },
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                    Text(name, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodySmall)
                    // Sign and word: the same delivery signs as in a direct chat.
                    DeliveryLabel(recipientGlyph(member.state), word, tone = if (failed) DeliveryTone.Error else DeliveryTone.Muted, style = MaterialTheme.typography.bodySmall)
                }
            }
        }
    }
}

private fun recipientGlyph(state: RecipientState): DeliveryGlyph = when (state) {
    RecipientState.NotReached -> DeliveryGlyph.ClockOffline
    RecipientState.Queued -> DeliveryGlyph.Check
    RecipientState.Delivering -> DeliveryGlyph.Arrow
    RecipientState.Delivered -> DeliveryGlyph.DoubleCheck
    RecipientState.Working -> DeliveryGlyph.Ring
    RecipientState.Answered -> DeliveryGlyph.Reply
    RecipientState.NoAnswer -> DeliveryGlyph.Alert
    RecipientState.Expired, RecipientState.Failed -> DeliveryGlyph.Cross
}

private fun recipientTone(state: RecipientState): StatusTone = when (state) {
    RecipientState.Answered -> StatusTone.Ok
    RecipientState.Working -> StatusTone.Working
    RecipientState.NotReached, RecipientState.Expired, RecipientState.Failed -> StatusTone.Error
    RecipientState.NoAnswer -> StatusTone.Warning
    else -> StatusTone.Neutral
}

@Composable
private fun RunRow(row: ConversationRow.Run) {
    var open by rememberSaveable(row.key) { mutableStateOf(false) }
    val steps = androidx.compose.ui.res.pluralStringResource(R.plurals.chat_steps, row.summary.steps, row.summary.steps)
    val label = row.summary.seconds?.let { stringResource(R.string.chat_run_worked, durationText(it), steps) } ?: steps
    Column(Modifier.fillMaxWidth().padding(top = Space.s1)) {
        Row(
            Modifier.heightIn(min = Size.TouchMin)
                .clickable(onClickLabel = stringResource(if (open) R.string.chat_run_hide else R.string.chat_run_show), role = Role.Button) { open = !open }
                .padding(end = Space.s2).testTag("run-${row.key}"),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1),
        ) {
            Text(label, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Icon(if (open) AppIcons.ArrowUp else AppIcons.ArrowDown, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (open) Column(Modifier.padding(start = Space.s3, bottom = Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
            row.lines.forEach { line -> RunLine(line) }
        }
    }
}

@Composable
private fun RunLine(line: StatusLine) {
    val style = if (line.monospace) MaterialTheme.typography.bodySmall.monospace else MaterialTheme.typography.bodySmall
    Text(lineText(line.text), style = style, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

/** A milestone of the session itself (started, resumed, completed, failed). */
@Composable
private fun LifecycleRow(line: StatusLine) {
    val failed = line.tone == StatusLine.Tone.Failure
    val time = clockText(line.time)
    Text(listOf(lineText(line.text), time).filter { it.isNotEmpty() }.joinToString(" · "), Modifier.fillMaxWidth().padding(top = Space.s6), textAlign = TextAlign.Center,
        style = MaterialTheme.typography.labelMedium.tabular.copy(fontWeight = if (failed) FontWeight.Medium else FontWeight.Normal),
        color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant)
}

/** A question the agent asked earlier, where it stands in the chat. The open one is answered above the field. */
@Composable
private fun QuestionRow(row: ConversationRow.Question) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(Modifier.fillMaxWidth().padding(top = Space.s6), verticalArrangement = Arrangement.spacedBy(Space.half)) {
        Text(stringResource(R.string.chat_question_earlier), style = MaterialTheme.typography.labelMedium, color = muted)
        Text(row.question.question, style = MaterialTheme.typography.bodyLarge)
        if (row.question.options.isNotEmpty()) Text(row.question.options.joinToString(" · "), style = MaterialTheme.typography.bodySmall, color = muted)
    }
}

/** Who of a room works at the moment. */
@Composable
private fun WorkingRow(row: ConversationRow.Working) {
    val text = if (row.names.size > 1) androidx.compose.ui.res.pluralStringResource(R.plurals.chat_working_many, row.names.size, row.names.size)
        else stringResource(R.string.chat_working_line_plain, row.names.firstOrNull()?.takeIf { it.isNotBlank() } ?: stringResource(R.string.chat_working_agent))
    Row(Modifier.fillMaxWidth().padding(top = Space.s6).testTag("working-line").clearAndSetSemantics { contentDescription = text },
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        Box(Modifier.size(Size.IconInline), contentAlignment = Alignment.Center) { StatusDot(DotState.Working) }
        Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** From this width on, avatars and times stand beside the messages. */
private val WIDE = 600.dp

/** The last bubble of a group: its lower corner points at the writer's side. */
private val LastBubble = RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp, bottomStart = 18.dp, bottomEnd = 6.dp)

/** Long-press on a message: who wrote it and when, Reply, Copy text. */
@Composable
private fun MessageActions(message: ChatMessage, own: Boolean, ui: ConversationUi, onDismiss: () -> Unit, onReply: () -> Unit, onCopied: () -> Unit) {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    AppSheet(onDismiss, Modifier.testTag("message-actions")) {
        val who = if (own) stringResource(R.string.chat_you) else message.author.name?.takeIf { it.isNotBlank() && it != "null" } ?: ui.header.title.takeIf { ui.target is ConversationTarget.Direct }
        Text(listOfNotNull(who, message.createdAt?.let { momentText(it) }).joinToString(" · "), Modifier.padding(horizontal = Space.s6, vertical = Space.s2).semantics { heading() },
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        SheetRow(AppIcons.Replied, stringResource(R.string.chat_action_reply), onReply)
        if (message.text.isNotBlank()) SheetRow(AppIcons.Copy, stringResource(R.string.chat_action_copy)) {
            scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("message", message.text))) }
            // Android 13+ confirms a copy with its own clipboard preview; older releases get ours.
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) onCopied()
            onDismiss()
        }
        Spacer(Modifier.height(Space.s2))
    }
}

@Composable
internal fun SheetRow(icon: androidx.compose.ui.graphics.vector.ImageVector, label: String, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(role = Role.Button, onClick = onClick).padding(horizontal = Space.s6),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s4)) {
        Icon(icon, null)
        Text(label, style = MaterialTheme.typography.bodyLarge)
    }
}

/**
 * Stale is not current (DESIGN INT-6): a fixed strip above the composer, outside the scrolling timeline, says
 * that the messages are the saved copy or that the last refresh failed; the failed case offers Retry.
 */
@Composable
internal fun StaleStrip(ui: ConversationUi, onRetry: () -> Unit) {
    if (ui.body != BodyState.Ready || (!ui.fromCache && ui.refreshError == null)) return
    // A failed refresh wins over the saved copy: the cloud-off wording only stands while a refresh may still succeed.
    val failed = ui.refreshError != null
    val tone = if (failed) StatusTone.Warning.colors() else null
    // At large text Retry goes under the sentence (as in LinkBanner): beside it, the words broke letter by letter.
    val stacked = Layout.largeText
    val retry: @Composable (Modifier) -> Unit = { m ->
        QuietButton(onRetry, m.testTag("conversation-cached-retry")) { Text(stringResource(R.string.action_retry), maxLines = 1, softWrap = false) }
    }
    Column(Modifier.contentWidth(MaxWidth.Chat).padding(horizontal = Layout.gutter).testTag("conversation-cached")) {
        Row(Modifier.heightIn(min = Size.TouchMin), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            Icon(if (failed) AppIcons.Warning else AppIcons.CloudOff, null, Modifier.size(Size.IconSmall),
                tint = tone?.foreground ?: MaterialTheme.colorScheme.onSurfaceVariant)
            Text(stringResource(if (failed) R.string.chat_refresh_failed else R.string.chat_cached), Modifier.weight(1f),
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (failed && !stacked) retry(Modifier)
        }
        if (failed && stacked) retry(Modifier.align(Alignment.End))
    }
}
