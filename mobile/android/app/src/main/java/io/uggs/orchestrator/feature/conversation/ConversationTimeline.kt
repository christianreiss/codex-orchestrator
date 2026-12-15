package io.uggs.orchestrator.feature.conversation

import android.content.ClipData
import android.os.Build
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.domain.timeline.ChatMessage
import io.uggs.orchestrator.domain.timeline.MessageKey
import io.uggs.orchestrator.domain.timeline.ReplyPreview
import io.uggs.orchestrator.domain.timeline.StatusLine
import io.uggs.orchestrator.feature.conversation.markdown.ChatMarkdown
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.DeliveryGlyph
import io.uggs.orchestrator.ui.components.DeliveryLabel
import io.uggs.orchestrator.ui.components.DeliveryTone
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.AppShape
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

    Box(Modifier.fillMaxSize()) {
        LazyColumn(
            Modifier.fillMaxSize().testTag("conversation-timeline"),
            state = list,
            reverseLayout = true,
            contentPadding = PaddingValues(top = Space.s2, bottom = Space.s3),
        ) {
            items(reversed, key = { it.key }, contentType = { it::class }) { row ->
                Box(Modifier.contentWidth(MaxWidth.Chat).padding(horizontal = Layout.gutter)) {
                    RowContent(row, ui, vm, onLongPress = { actionsFor = it })
                }
            }
            if (ui.earlier) item(key = "earlier") {
                Box(Modifier.contentWidth(MaxWidth.Chat), contentAlignment = Alignment.Center) {
                    TextButton(vm::loadEarlier, Modifier.heightIn(min = Size.TouchMin).testTag("load-earlier"), enabled = !ui.loadingEarlier) {
                        Text(stringResource(R.string.chat_earlier))
                    }
                }
            }
        }
        if (rows.isEmpty()) EmptyTimeline(invite = ui.composer.block == null)
        AnimatedVisibility(pill, Modifier.align(Alignment.BottomCenter).padding(bottom = Space.s3), enter = fadeIn(), exit = fadeOut()) {
            SmallFloatingActionButton(
                onClick = { scope.launch { if (animate) list.animateScrollToItem(0) else list.scrollToItem(0) } },
                containerColor = MaterialTheme.colorScheme.primaryContainer,
                contentColor = MaterialTheme.colorScheme.onPrimaryContainer,
                modifier = Modifier.testTag("new-messages"),
            ) {
                Row(Modifier.padding(horizontal = Space.s4), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                    Icon(AppIcons.ArrowDown, null)
                    Text(stringResource(R.string.chat_new_messages), style = MaterialTheme.typography.labelLarge)
                }
            }
        }
    }
    actionsFor?.let { message -> MessageActions(message, onDismiss = { actionsFor = null }, onReply = { onReply(message.key); actionsFor = null },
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
private fun RowContent(row: ConversationRow, ui: ConversationUi, vm: ConversationViewModel, onLongPress: (ChatMessage) -> Unit) {
    when (row) {
        is ConversationRow.Day -> DayRow(row)
        is ConversationRow.UnreadDivider -> UnreadDividerRow()
        is ConversationRow.Bubble -> BubbleRow(row, ui, vm, onLongPress)
        is ConversationRow.Run -> RunRow(row)
        is ConversationRow.Lifecycle -> LifecycleRow(row.line)
        is ConversationRow.Question -> QuestionRow(row)
        is ConversationRow.Working -> WorkingRow(row)
    }
}

@Composable
private fun DayRow(row: ConversationRow.Day) {
    Box(Modifier.fillMaxWidth().padding(vertical = Space.s3), contentAlignment = Alignment.Center) {
        Surface(shape = AppShape.Pill, color = MaterialTheme.colorScheme.surfaceContainerHigh, contentColor = MaterialTheme.colorScheme.onSurfaceVariant) {
            Text(dayText(row.date), Modifier.padding(horizontal = Space.s3, vertical = Space.s1).semantics { heading() }, style = MaterialTheme.typography.labelMedium)
        }
    }
}

@Composable
private fun UnreadDividerRow() {
    Row(Modifier.fillMaxWidth().padding(vertical = Space.s2).testTag("unread-divider"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        HorizontalDivider(Modifier.weight(1f), color = MaterialTheme.colorScheme.primary)
        Text(stringResource(R.string.chat_unread_divider), style = MaterialTheme.typography.sectionHeader, color = MaterialTheme.colorScheme.primary)
        HorizontalDivider(Modifier.weight(1f), color = MaterialTheme.colorScheme.primary)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun BubbleRow(row: ConversationRow.Bubble, ui: ConversationUi, vm: ConversationViewModel, onLongPress: (ChatMessage) -> Unit) {
    val message = row.message
    val replyLabel = stringResource(R.string.chat_action_reply)
    val copyLabel = stringResource(R.string.chat_action_copy)
    val actionsLabel = stringResource(R.string.chat_message_actions)
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    val top = if (row.startsGroup) Space.s3 else Space.s1
    // A message is not a button: a tap does nothing, a long press opens its actions. Screen readers get the
    // same sheet as the long-press action plus Reply and Copy text directly.
    val press = Modifier
        .pointerInput(message.key) { detectTapGestures(onLongPress = { onLongPress(message) }) }
        .semantics {
            onLongClick(label = actionsLabel) { onLongPress(message); true }
            customActions = listOfNotNull(
                CustomAccessibilityAction(replyLabel) { vm.replyTo(message.key); true },
                if (message.text.isNotBlank()) CustomAccessibilityAction(copyLabel) {
                    scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("message", message.text))) }; true
                } else null,
            )
        }
    Column(Modifier.fillMaxWidth().padding(top = top).testTag("bubble-${row.key}"), horizontalAlignment = if (row.own) Alignment.End else Alignment.Start) {
        if (row.own) {
            Surface(press.widthIn(max = 560.dp), shape = AppShape.Bubble, color = MaterialTheme.colorScheme.primaryContainer, contentColor = MaterialTheme.colorScheme.onPrimaryContainer) {
                Column(Modifier.padding(horizontal = Space.s4, vertical = Space.s3), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                    row.quote?.let { Quote(it) }
                    MessageBody(message, ui)
                }
            }
            if (row.endsGroup || row.delivery != null) OwnFooter(row, vm)
        } else {
            row.author?.let { Text(it, Modifier.padding(bottom = Space.s1), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            val severity = severityText(message.severity)
            if (severity != null && !message.acknowledged) {
                val tone = if (message.severity == "important") StatusTone.Attention else StatusTone.Error
                val colors = tone.colors()
                // Errors fill the error container. An important notice is a neutral card with the attention glyph, so the
                // filled attention surface stays reserved for the decision bar that needs an answer.
                val notice = tone == StatusTone.Attention
                Surface(press.fillMaxWidth(), shape = AppShape.Card,
                    color = if (notice) MaterialTheme.colorScheme.surfaceContainerHigh else colors.container,
                    contentColor = if (notice) MaterialTheme.colorScheme.onSurface else colors.onContainer) {
                    Column(Modifier.padding(Space.s4), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                            Icon(if (notice) AppIcons.Info else AppIcons.Error, null, Modifier.size(Size.IconSmall),
                                tint = if (notice) colors.foreground else LocalContentColor.current)
                            Text(severity, style = MaterialTheme.typography.labelLarge)
                        }
                        MessageBody(message, ui)
                        val noticeId = message.noticeId
                        if (noticeId != null && noticeId in ui.openNoticeIds) {
                            ui.noticeErrors[noticeId]?.let { problem ->
                                Text(stringResource(problemRes(problem)), Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                                    style = MaterialTheme.typography.bodyMedium)
                            }
                            TextButton(onClick = { vm.resolveNotice(noticeId) }, modifier = Modifier.testTag("resolve-notice:$noticeId"),
                                enabled = noticeId !in ui.resolvingNotices) { Text(stringResource(R.string.chat_resolve_notice)) }
                        } else {
                            // The highlight lasts until the operator says he has read it; reading alone settles nothing.
                            val cursor = (message.key as? MessageKey.PortalEvent)?.cursor
                            if (cursor != null && ui.canAcknowledge) {
                                ui.acknowledgeErrors[cursor]?.let { problem ->
                                    Text(stringResource(problemRes(problem)), Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                                        style = MaterialTheme.typography.bodyMedium)
                                }
                                TextButton(onClick = { vm.acknowledgeImportant(cursor) }, modifier = Modifier.testTag("acknowledge-important:$cursor"),
                                    enabled = cursor !in ui.acknowledging) { Text(stringResource(R.string.chat_acknowledge_important)) }
                            }
                        }
                    }
                }
            } else Column(press.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                // An acknowledged important message keeps a muted marker.
                if (severity != null) Text(severity, Modifier.testTag("settled-important"), style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                row.quote?.let { Quote(it) }
                MessageBody(message, ui)
            }
            if (row.endsGroup) Text(clockText(message.createdAt), Modifier.padding(top = Space.s1), style = MaterialTheme.typography.labelMedium.tabular,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun MessageBody(message: ChatMessage, ui: ConversationUi) {
    if (message.attachments.isNotEmpty()) AttachmentTiles(ui.target.key, message.attachments)
    if (message.text.isBlank()) return
    val collapsed = remember(message.text) { collapsedMarkdown(message.text) }
    var expanded by rememberSaveable(message.key.toString()) { mutableStateOf(false) }
    ChatMarkdown(if (collapsed != null && !expanded) collapsed else message.text)
    if (collapsed != null) TextButton({ expanded = !expanded }, Modifier.heightIn(min = Size.TouchMin)) {
        Text(stringResource(if (expanded) R.string.chat_show_less else R.string.chat_show_more))
    }
}

@Composable
private fun Quote(preview: ReplyPreview) {
    val author = quoteAuthor(preview.author)
    val content = quoteContent(preview.content)
    Row(Modifier.height(IntrinsicSize.Min).semantics(mergeDescendants = true) {}) {
        Box(Modifier.width(3.dp).fillMaxHeight().background(MaterialTheme.colorScheme.primary, AppShape.Chip))
        Column(Modifier.padding(start = Space.s2)) {
            Text(author, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary, maxLines = 1)
            Text(content, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
        }
    }
}

/** Time, delivery glyph/word and actions under an own message, outside the bubble. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun OwnFooter(row: ConversationRow.Bubble, vm: ConversationViewModel) {
    val delivery = row.delivery
    val time = clockText(row.message.createdAt)
    when (delivery) {
        is DeliveryUi.Direct -> DirectDelivery(delivery, time, vm, row.key)
        is DeliveryUi.RoomAskUi -> RoomAskLine(delivery, time, row.key)
        null -> if (row.endsGroup) Text(time, Modifier.padding(top = Space.s1), style = MaterialTheme.typography.labelMedium.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DirectDelivery(delivery: DeliveryUi.Direct, time: String, vm: ConversationViewModel, key: String) {
    val shown = delivery.shown
    val ticking = shown.kind == io.uggs.orchestrator.domain.DeliveryKind.Working || shown.kind == io.uggs.orchestrator.domain.DeliveryKind.NotSentRetrying
    val now = rememberNow(ticking && delivery.word)
    val word = deliveryWord(shown, delivery.agentName, now)
    val stable = deliveryStateWord(shown, delivery.agentName)
    val haptics = rememberHaptics()
    Column(Modifier.padding(top = Space.s1).testTag("delivery-$key"), horizontalAlignment = Alignment.End) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            if (time.isNotEmpty()) Text(time, style = MaterialTheme.typography.labelMedium.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant)
            // One word per node: the visible word is the description; a glyph alone carries it as its state.
            Box(Modifier.testTag("delivery-state").clearAndSetSemantics { if (delivery.word) contentDescription = stable else stateDescription = stable }) {
                DeliveryLabel(deliveryGlyph(shown), word, showWord = delivery.word, tone = deliveryTone(shown), style = MaterialTheme.typography.labelMedium)
            }
        }
        if (delivery.actions.isNotEmpty()) {
            val content: @Composable () -> Unit = {
                delivery.actions.forEach { action ->
                    TextButton(
                        onClick = {
                            when (action) {
                                DeliveryAction.Withdraw -> { haptics.reject(); delivery.messageId?.let(vm::withdraw) }
                                DeliveryAction.RetryNow -> { haptics.confirm(); delivery.localId?.let(vm::retry) }
                                DeliveryAction.Edit -> delivery.localId?.let { vm.discard(it, edit = true) }
                                DeliveryAction.Discard -> { haptics.reject(); delivery.localId?.let { vm.discard(it, edit = false) } }
                            }
                        },
                        enabled = !delivery.busy,
                        modifier = Modifier.heightIn(min = Size.TouchMin).testTag("delivery-action-${action.name.lowercase()}"),
                    ) { Text(actionLabel(action), maxLines = 1, softWrap = false) }
                }
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s1, Alignment.End)) { content() }
        }
    }
}

@Composable
private fun RoomAskLine(delivery: DeliveryUi.RoomAskUi, time: String, key: String) {
    var open by rememberSaveable(key) { mutableStateOf(false) }
    val summary = askSummary(delivery.ask)
    Column(Modifier.padding(top = Space.s1).testTag("room-delivery-$key"), horizontalAlignment = Alignment.End) {
        if (!delivery.latest) {
            if (time.isNotEmpty()) Text(time, style = MaterialTheme.typography.labelMedium.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant)
            return@Column
        }
        if (time.isNotEmpty()) Text(time, style = MaterialTheme.typography.labelMedium.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Row(
            Modifier.heightIn(min = Size.TouchMin)
                .clickable(onClickLabel = stringResource(if (open) R.string.chat_ask_hide else R.string.chat_ask_show), role = Role.Button) { open = !open }
                .padding(horizontal = Space.s1).testTag("room-ask"),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1),
        ) {
            Text(summary, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.End,
                modifier = Modifier.weight(1f, fill = false))
            Icon(if (open) AppIcons.ArrowUp else AppIcons.ArrowDown, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (open) Surface(Modifier.widthIn(max = 420.dp).testTag("room-ask-members"), shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) {
            Column(Modifier.padding(vertical = Space.s1)) {
                delivery.ask.members.forEach { member ->
                    val name = member.name ?: stringResource(R.string.chat_member_unnamed)
                    val word = recipientWord(member.state)
                    val tone = recipientTone(member.state)
                    Column(Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).padding(horizontal = Space.s3, vertical = Space.s2)
                        .testTag("room-ask-member-${member.addressId}").clearAndSetSemantics { contentDescription = "$name, $word" }) {
                        Text(name, style = MaterialTheme.typography.bodyMedium)
                        // Glyph + word: the same delivery glyphs as a direct conversation.
                        DeliveryLabel(recipientGlyph(member.state), word,
                            tone = if (tone == StatusTone.Error) DeliveryTone.Error else DeliveryTone.Muted, style = MaterialTheme.typography.labelMedium)
                    }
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

@Composable
private fun LifecycleRow(line: StatusLine) {
    val tone = when (line.tone) {
        StatusLine.Tone.Success -> StatusTone.Ok
        StatusLine.Tone.Failure -> StatusTone.Error
        StatusLine.Tone.Neutral -> StatusTone.Neutral
    }
    val color = if (tone == StatusTone.Neutral) MaterialTheme.colorScheme.onSurfaceVariant else tone.colors().foreground
    Row(Modifier.fillMaxWidth().padding(vertical = Space.s2), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
        val icon = when (tone) { StatusTone.Ok -> AppIcons.Ok; StatusTone.Error -> AppIcons.Error; else -> null }
        icon?.let { Icon(it, null, Modifier.padding(end = Space.s1).size(Size.IconSmall), tint = color) }
        Text(lineText(line.text), style = MaterialTheme.typography.bodySmall, color = color, textAlign = TextAlign.Center)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun QuestionRow(row: ConversationRow.Question) {
    Surface(Modifier.fillMaxWidth().padding(top = Space.s3), shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) {
        Column(Modifier.padding(Space.s4), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            Text(stringResource(R.string.chat_question_earlier), style = MaterialTheme.typography.sectionHeader, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(row.question.question, style = MaterialTheme.typography.bodyLarge)
            if (row.question.options.isNotEmpty()) FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                row.question.options.forEach { option ->
                    Surface(shape = AppShape.Chip, color = MaterialTheme.colorScheme.surfaceContainerHigh) {
                        Text(option, Modifier.padding(horizontal = Space.s3, vertical = Space.s2), style = MaterialTheme.typography.labelLarge)
                    }
                }
            }
        }
    }
}

@Composable
private fun WorkingRow(row: ConversationRow.Working) {
    val now = rememberNow(row.since != null)
    val agent = stringResource(R.string.chat_working_agent)
    val text = if (row.names.size > 1) androidx.compose.ui.res.pluralStringResource(R.plurals.chat_working_many, row.names.size, row.names.size) else {
        val name = row.names.firstOrNull()?.takeIf { it.isNotBlank() } ?: agent
        row.since?.let { ((now - it) / 1000).takeIf { s -> s >= 0 } }?.let { stringResource(R.string.chat_working_line, name, durationText(it)) }
            ?: stringResource(R.string.chat_working_line_plain, name)
    }
    val stable = if (row.names.size > 1) text else stringResource(R.string.chat_working_line_plain, row.names.firstOrNull()?.takeIf { it.isNotBlank() } ?: agent)
    Row(Modifier.fillMaxWidth().padding(top = Space.s3).testTag("working-line").clearAndSetSemantics { contentDescription = stable },
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        if (rememberAnimationsEnabled()) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.primary)
        else CircularProgressIndicator(progress = { 0.75f }, modifier = Modifier.size(14.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.primary)
        Text(text, style = MaterialTheme.typography.bodySmall.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** Long-press on a message: Reply, Copy text. */
@Composable
private fun MessageActions(message: ChatMessage, onDismiss: () -> Unit, onReply: () -> Unit, onCopied: () -> Unit) {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    AppSheet(onDismiss, Modifier.testTag("message-actions")) {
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
        TextButton(onRetry, m.heightIn(min = Size.TouchMin).testTag("conversation-cached-retry")) { Text(stringResource(R.string.action_retry), maxLines = 1, softWrap = false) }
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
