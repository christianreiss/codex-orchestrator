package io.uggs.orchestrator.feature.search

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.model.SearchHit
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.core.time.epochMillis
import io.uggs.orchestrator.data.SearchRepository
import io.uggs.orchestrator.data.UnreadSnapshot
import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.agentHost
import io.uggs.orchestrator.domain.hostShortName
import io.uggs.orchestrator.domain.readableAgentTitle
import io.uggs.orchestrator.feature.inbox.agentTitleLead
import io.uggs.orchestrator.feature.inbox.agentTitleText
import io.uggs.orchestrator.feature.inbox.durationText
import io.uggs.orchestrator.feature.inbox.presenceOf
import io.uggs.orchestrator.feature.inbox.rowTime
import io.uggs.orchestrator.feature.inbox.stateTone
import io.uggs.orchestrator.feature.inbox.stateWord
import io.uggs.orchestrator.feature.inbox.unreadMessages
import io.uggs.orchestrator.feature.inbox.unreadReplies
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.InboxRow
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.PresenceAvatar
import io.uggs.orchestrator.ui.components.RoomAvatar
import io.uggs.orchestrator.ui.components.RowSupportingText
import io.uggs.orchestrator.ui.components.SectionHeader
import io.uggs.orchestrator.ui.components.SkeletonList
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.components.outlinedButtonBorder
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.flowOf

/** Full-screen search; an empty [query] shows Recent (PLAN decision #7). */
@Composable
fun SearchEntry(session: SessionGraph, query: String, nav: AppNavigator, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val unread = remember(context) { (context.applicationContext as? OrchestratorApp)?.graph?.unread?.snapshot ?: flowOf(UnreadSnapshot()) }
    val vm: SearchViewModel = viewModel { SearchViewModel(session, unread, query) }
    val state by vm.state.collectAsStateWithLifecycle()
    val text by vm.text.collectAsStateWithLifecycle()
    val refreshing by vm.refreshing.collectAsStateWithLifecycle()
    val focus = remember { FocusRequester() }
    val focusManager = LocalFocusManager.current
    // A fresh, empty search opens with the keyboard; a restored one (back from a chat) does not.
    LaunchedEffect(Unit) { if (text.isEmpty()) runCatching { focus.requestFocus() } }

    AppScaffold(stringResource(R.string.nav_search), modifier.testTag("screen-search"), onBack = nav::back, contentMaxWidth = MaxWidth.List) { padding ->
        Column(Modifier.fillMaxSize()) {
            // DESIGN.md: search and composer fields are filled pills without outline; focus shows as a deeper container and the cursor.
            val fieldColors = MaterialTheme.colorScheme
            TextField(
                value = text,
                onValueChange = vm::setText,
                modifier = Modifier.contentWidth(MaxWidth.List).padding(horizontal = Layout.gutter, vertical = Space.s2)
                    .fillMaxWidth().focusRequester(focus).testTag("search-field"),
                shape = AppShape.Pill,
                colors = TextFieldDefaults.colors(
                    focusedContainerColor = fieldColors.surfaceContainerHighest,
                    unfocusedContainerColor = fieldColors.surfaceContainerHigh,
                    focusedIndicatorColor = Color.Transparent,
                    unfocusedIndicatorColor = Color.Transparent,
                    disabledIndicatorColor = Color.Transparent,
                ),
                // At large text the long hint would be cut; the screen title already says what is searched.
                placeholder = { Text(stringResource(if (Layout.largeText) R.string.search_hint_short else R.string.search_hint), maxLines = 1, overflow = TextOverflow.Ellipsis) },
                leadingIcon = { Icon(AppIcons.Search, null) },
                trailingIcon = {
                    if (text.isNotEmpty()) IconButton({ vm.clear(); runCatching { focus.requestFocus() } }, Modifier.testTag("search-clear")) {
                        Icon(AppIcons.Close, stringResource(R.string.search_clear))
                    }
                },
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { focusManager.clearFocus() }),
            )
            val open: (String) -> Unit = { key -> focusManager.clearFocus(); nav.openConversation(key) }
            if (state.showsRecent) {
                PullToRefreshBox(refreshing, vm::refresh, Modifier.fillMaxSize().testTag("search-refresh")) {
                    RecentList(state, padding, open, vm::refresh)
                }
            } else {
                ResultsList(state, padding, open, vm::retry, vm::loadMore)
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun RecentList(state: SearchUiState, bottom: PaddingValues, onOpen: (String) -> Unit, onRetry: () -> Unit) {
    val listState = rememberLazyListState()
    if (state.recent.isEmpty() && !state.recentLoading && state.recentError == null) {
        // Outside the list: the empty state scrolls by itself at large text.
        Box(Modifier.fillMaxSize().testTag("search-recent")) {
            EmptyState(
                stringResource(R.string.search_recent_empty_title), Modifier.testTag("search-recent-empty").padding(bottom = bottom.calculateBottomPadding()),
                icon = AppIcons.Clock, body = stringResource(R.string.search_recent_empty_body), tone = StatusTone.Neutral,
            )
        }
        return
    }
    LazyColumn(
        Modifier.fillMaxSize().testTag("search-recent"), listState,
        contentPadding = PaddingValues(bottom = bottom.calculateBottomPadding() + Space.s4),
    ) {
        stickyHeader(key = "h:recent") { PinnedHeader { SectionHeader(stringResource(R.string.search_recent), count = state.recent.size.takeIf { it > 0 }) } }
        state.recentError?.let { error ->
            item(key = "recent-error") {
                Centered(Modifier.padding(horizontal = Layout.gutter, vertical = Space.s1)) {
                    InlineError(errorText(error, R.string.search_recent_error), Modifier.testTag("search-recent-error"), onRetry = onRetry)
                }
            }
        }
        when {
            state.recent.isEmpty() && state.recentLoading -> item(key = "recent-loading") { Centered { SkeletonList(Modifier.testTag("search-loading"), count = 5) } }
            else -> items(state.recent, state.now, onOpen)
        }
    }
}

private fun LazyListScope.items(list: List<ConversationItem>, now: Long, onOpen: (String) -> Unit) {
    list.forEach { item ->
        item(key = "c:" + item.key) {
            Centered(Modifier.padding(horizontal = rowInset), root = Modifier.animateItem()) { ConversationRow(item, now) { onOpen(item.key) } }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ResultsList(state: SearchUiState, bottom: PaddingValues, onOpen: (String) -> Unit, onRetry: () -> Unit, onLoadMore: () -> Unit) {
    val listState = rememberLazyListState()
    // A new query starts at the top.
    LaunchedEffect(state.query) { listState.scrollToItem(0) }
    val messages = state.messages
    val messagesDone = messages is MessagesState.Hits && messages.state.hits.isEmpty() && !messages.state.loading
    val nothing = state.matches.isEmpty() && (messagesDone || messages is MessagesState.Unavailable || messages is MessagesState.TooShort)
    if (nothing) {
        Column(Modifier.fillMaxSize().testTag("search-results")) {
            EmptyState(
                stringResource(R.string.search_nothing_title), Modifier.weight(1f).testTag("search-nothing"),
                icon = AppIcons.Search, body = stringResource(R.string.search_nothing_body, state.query), tone = StatusTone.Neutral,
            )
            messageNote(messages)?.let { note -> Centered(Modifier.padding(horizontal = Layout.gutter).padding(bottom = bottom.calculateBottomPadding() + Space.s4)) { note() } }
        }
        return
    }
    LazyColumn(
        Modifier.fillMaxSize().testTag("search-results"), listState,
        contentPadding = PaddingValues(bottom = bottom.calculateBottomPadding() + Space.s4),
    ) {
        stickyHeader(key = "h:conversations") {
            PinnedHeader { SectionHeader(stringResource(R.string.search_conversations), count = state.matches.size.takeIf { it > 0 }) }
        }
        if (state.matches.isEmpty()) {
            item(key = "no-conversations") { Centered(Modifier.padding(horizontal = Layout.gutter)) { Note(stringResource(R.string.search_no_conversations), Modifier.testTag("search-no-conversations")) } }
        } else items(state.matches, state.now, onOpen)

        stickyHeader(key = "h:messages") {
            val result = (messages as? MessagesState.Hits)?.state
            val count = result?.hits?.size?.takeIf { it > 0 }
            // The server reports no total: while another page exists (or the result was cut) the count is a floor, "2+".
            val more = result != null && (result.nextCursor != null || result.truncated)
            PinnedHeader {
                SectionHeader(
                    stringResource(R.string.search_messages), Modifier.testTag("search-messages-header"), count = count,
                    countLabel = count?.takeIf { more }?.let { stringResource(R.string.search_count_at_least, it) },
                )
            }
        }
        when (messages) {
            is MessagesState.Hits -> {
                val result = messages.state
                if (result.hits.isEmpty()) {
                    item(key = "no-messages") { Centered(Modifier.padding(horizontal = Layout.gutter)) { Note(stringResource(R.string.search_no_messages), Modifier.testTag("search-no-messages")) } }
                }
                result.hits.forEachIndexed { index, hit ->
                    val key = hitKey(hit.scope, hit.conversationKey, hit.conversationId)
                    item(key = "m:${hit.conversationKey}:${hit.eventId ?: hit.eventCursor ?: index}") {
                        Centered(Modifier.padding(horizontal = rowInset)) {
                            HitRow(hit, key?.let { state.targets[it] }, state.now, Modifier.testTag("search-hit:$index"), onClick = key?.let { { onOpen(it) } })
                        }
                    }
                }
                if (result.error != null) {
                    item(key = "more-error") {
                        Centered(Modifier.padding(horizontal = Layout.gutter, vertical = Space.s1)) {
                            InlineError(errorText(result.error, R.string.search_failed), Modifier.testTag("search-more-error"), onRetry = onLoadMore)
                        }
                    }
                }
                // One next step: "Load more" while the server has another page, the narrow-down hint only after the last one.
                if (result.truncated && result.nextCursor == null) item(key = "truncated") { Centered(Modifier.padding(horizontal = Layout.gutter)) { Note(stringResource(R.string.search_truncated), Modifier.testTag("search-truncated")) } }
                if (result.nextCursor != null) {
                    item(key = "more") {
                        Centered(Modifier.padding(horizontal = Layout.gutter, vertical = Space.s2)) {
                            if (result.loading) Progress(stringResource(R.string.search_loading_more), Modifier.testTag("search-loading-more"))
                            else OutlinedButton(onLoadMore, Modifier.heightIn(min = Size.TouchMin).testTag("search-more"), border = outlinedButtonBorder()) { Text(stringResource(R.string.search_load_more)) }
                        }
                    }
                }
            }
            is MessagesState.Failed -> item(key = "messages-error") {
                Centered(Modifier.padding(horizontal = Layout.gutter, vertical = Space.s1)) {
                    InlineError(errorText(messages.error, R.string.search_failed), Modifier.testTag("search-error"), onRetry = onRetry)
                }
            }
            else -> messageNote(messages)?.let { note -> item(key = "messages-note") { Centered(Modifier.padding(horizontal = Layout.gutter)) { note() } } }
        }
    }
}

/** The one-line state of the Messages group when it has no hits to show. */
private fun messageNote(messages: MessagesState): (@Composable () -> Unit)? = when (messages) {
    MessagesState.Unavailable -> { { Note(stringResource(R.string.search_unavailable), Modifier.testTag("search-unavailable")) } }
    MessagesState.TooShort -> { { Note(pluralStringResource(R.plurals.search_too_short, SearchRepository.MIN_QUERY, SearchRepository.MIN_QUERY), Modifier.testTag("search-too-short")) } }
    MessagesState.Searching -> { { Progress(stringResource(R.string.search_searching), Modifier.testTag("search-searching")) } }
    is MessagesState.RateLimited -> { { RateLimitedNote(messages.retryAt) } }
    else -> null
}

/**
 * The rate-limit note: the sentence is a live region announced once; the ticking countdown beside it is not,
 * so a screen reader is not asked to repeat the note every second.
 */
@Composable
private fun RateLimitedNote(retryAt: Long) {
    val now by produceState(Clock.System.now(), retryAt) { while (value < retryAt) { delay(1_000); value = Clock.System.now() } }
    val wait = durationText((retryAt - now).coerceAtLeast(1_000))
    Column(Modifier.fillMaxWidth().testTag("search-rate-limited")) {
        Note(stringResource(R.string.search_rate_limited), tone = StatusTone.Warning)
        Text(
            stringResource(R.string.search_rate_limited_wait, wait), Modifier.padding(bottom = Space.s2).testTag("search-rate-limited-wait"),
            style = MaterialTheme.typography.bodySmall.tabular, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun errorText(error: AppError, fallback: Int): String =
    if (error is AppError.Offline || error is AppError.Timeout) stringResource(R.string.search_offline) else stringResource(fallback)

@Composable
private fun Note(text: String, modifier: Modifier = Modifier, tone: StatusTone = StatusTone.Neutral) {
    val color = if (tone == StatusTone.Neutral) MaterialTheme.colorScheme.onSurfaceVariant else tone.colors().foreground
    if (tone == StatusTone.Neutral) {
        Text(
            text, modifier.fillMaxWidth().padding(vertical = Space.s2).semantics { liveRegion = LiveRegionMode.Polite },
            style = MaterialTheme.typography.bodyMedium, color = color,
        )
        return
    }
    // A status note is glyph + word + colour (PLAN §1.7), not tinted text alone.
    Row(
        modifier.fillMaxWidth().padding(vertical = Space.s2).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
        Icon(if (tone == StatusTone.Error) AppIcons.Error else AppIcons.Warning, null, Modifier.size(Size.IconSmall), tint = color)
        Text(text, style = MaterialTheme.typography.bodyMedium, color = color)
    }
}

@Composable
private fun Progress(text: String, modifier: Modifier = Modifier) {
    Row(
        modifier.fillMaxWidth().heightIn(min = Size.TouchMin).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
        CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp)
        Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun Centered(modifier: Modifier = Modifier, root: Modifier = Modifier, content: @Composable () -> Unit) {
    // Width limit first, then the caller's padding: every inset is measured from the same column edge as the field.
    Box(root.fillMaxWidth(), contentAlignment = Alignment.TopCenter) { Box(Modifier.contentWidth(MaxWidth.List).then(modifier)) { content() } }
}

/** A pinned section header on an opaque backing with air below it, as in the Inbox: rows never show through or touch it. */
@Composable
private fun PinnedHeader(content: @Composable () -> Unit) {
    Centered(Modifier.padding(horizontal = headerInset), root = Modifier.background(MaterialTheme.colorScheme.surface).padding(bottom = Space.s1)) { content() }
}

/** The Inbox's inset rule: row content (avatar) and header text start on the gutter, like the field and the notes. */
private val rowInset: Dp @Composable get() = (Layout.gutter - Space.s3).coerceAtLeast(0.dp)
private val headerInset: Dp @Composable get() = (Layout.gutter - Space.s4).coerceAtLeast(0.dp)

private fun joinLine(vararg parts: String?): String = parts.filterNotNull().filter { it.isNotBlank() }.joinToString(" · ")

/** The last path segment of a working directory ("payment-mobile" of "/srv/payment-mobile"). */
internal fun folderName(cwd: String?): String? = cwd?.trim()?.trimEnd('/')?.substringAfterLast('/')?.takeIf { it.isNotBlank() }

/** A conversation of Recent or of the local matches. Shows the full host and folder, the words it is found by. */
@Composable
private fun ConversationRow(item: ConversationItem, now: Long, onClick: () -> Unit) {
    when (item) {
        is ConversationItem.AgentItem -> {
            val agent = item.agent
            val engine = Engine.of(agent.engine)
            val state = stateWord(item.state)
            val readOnly = item.state == AgentState.Offline || item.state == AgentState.Ended
            val where = joinLine(agent.fqdn?.takeIf { it.isNotBlank() } ?: agentHost(agent), folderName(agent.cwd))
            InboxRow(
                title = agentTitleText(agent),
                titleLead = agentTitleLead(agent),
                // The state is visible text and in the state description; the avatar names the engine only.
                avatar = { PresenceAvatar(engine, presenceOf(item.state), contentDescription = engine.label.ifBlank { null }) },
                modifier = Modifier.testTag("search-agent:${agent.id}"),
                host = hostShortName(agentHost(agent)).takeIf { where.isBlank() },
                time = rowTime(item.lastActivity, now),
                unread = item.unread,
                emphasized = item.unread > 0,
                // The state is the row's visible second line; the state description adds only the unread count.
                stateDescription = item.unread.takeIf { it > 0 }?.let { unreadReplies(it) },
                onClick = onClick,
                supporting = {
                    Column(verticalArrangement = Arrangement.spacedBy(Space.half)) {
                        val tone = stateTone(item.state)
                        // The Inbox rule: Ready and idle states are neutral, only Working, Busy and problems take their tone.
                        val stateColor = if (tone == StatusTone.Ok || tone == StatusTone.Idle) MaterialTheme.colorScheme.onSurfaceVariant else tone.colors().foreground
                        // State and location on separate lines: the state phrase has its own middle dot, and host and
                        // folder (what the row is found by) must not be pushed out by it.
                        Text(
                            joinLine(state, stringResource(R.string.search_read_only).takeIf { readOnly }),
                            style = MaterialTheme.typography.bodyMedium, color = stateColor, maxLines = if (Layout.largeText) 2 else 1, overflow = TextOverflow.Ellipsis,
                        )
                        if (where.isNotBlank()) {
                            // Metadata, one step down from the preview (as HitRow's "in <room>").
                            Text(where, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = if (Layout.largeText) 3 else 1, overflow = TextOverflow.Ellipsis)
                        }
                        agent.preview?.summary?.takeIf { it.isNotBlank() }?.let { RowSupportingText(it, maxLines = if (Layout.largeText) 3 else 1) }
                    }
                },
            )
        }
        is ConversationItem.RoomItem -> {
            val room = item.room
            val title = room.title?.takeIf { it.isNotBlank() } ?: stringResource(R.string.inbox_unnamed_room)
            val closed = room.status != null && room.status !in setOf("open", "adjourning")
            val counts = when {
                closed -> stringResource(R.string.search_room_closed)
                item.online == 0 -> stringResource(R.string.search_room_none_online)
                else -> pluralStringResource(R.plurals.inbox_room_online, item.members, item.online, item.members)
            }
            val unread = room.unread ?: 0
            val last = room.lastEvent?.snippet?.takeIf { it.isNotBlank() }?.let { snippet ->
                room.lastEvent.authorName?.takeIf { it.isNotBlank() }?.let { stringResource(R.string.inbox_room_author, it, snippet) } ?: snippet
            }
            InboxRow(
                title = title,
                avatar = { RoomAvatar(item.online, item.members, false, contentDescription = stringResource(R.string.inbox_room)) },
                modifier = Modifier.testTag("search-room:${room.id}"),
                time = rowTime(item.lastActivity, now),
                unread = unread,
                stateDescription = unread.takeIf { it > 0 }?.let { unreadMessages(it) },
                onClick = onClick,
                supporting = {
                    Column(verticalArrangement = Arrangement.spacedBy(Space.half)) {
                        Text(counts, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (last != null) RowSupportingText(last, maxLines = if (Layout.largeText) 3 else 1)
                    }
                },
            )
        }
    }
}

/** The server's snippet with its highlight ranges in bold on a tinted background. */
@Composable
private fun highlighted(hit: SearchHit): AnnotatedString {
    val snippet = hit.snippet.orEmpty()
    val tint = StatusTone.Info.colors().container
    return buildAnnotatedString {
        append(snippet)
        hit.highlights.forEach { h ->
            val start = h.start.coerceIn(0, snippet.length)
            val end = (h.start + h.length).coerceIn(start, snippet.length)
            if (end > start) addStyle(SpanStyle(fontWeight = FontWeight.SemiBold, background = tint), start, end)
        }
    }
}

/** One message hit: where it is (room or chat), who wrote it, when, and the snippet with the matches marked. */
@Composable
private fun HitRow(hit: SearchHit, target: ConversationItem?, now: Long, modifier: Modifier, onClick: (() -> Unit)?) {
    val title = (if (hit.isRoom) hit.title?.takeIf { it.isNotBlank() } else readableAgentTitle(hit.title)) ?: stringResource(if (hit.isRoom) R.string.inbox_unnamed_room else R.string.inbox_unnamed_session)
    val author = when {
        hit.actor == "operator" -> stringResource(R.string.search_hit_you)
        else -> readableAgentTitle(hit.author)
    }
    val where = stringResource(if (hit.isRoom) R.string.search_in_room else R.string.search_with_agent, title)
    InboxRow(
        title = author ?: title,
        avatar = {
            when {
                target is ConversationItem.RoomItem -> RoomAvatar(target.online, target.members, false, contentDescription = stringResource(R.string.inbox_room))
                hit.isRoom -> RoomAvatar(0, 0, false, contentDescription = stringResource(R.string.inbox_room))
                target is ConversationItem.AgentItem -> PresenceAvatar(Engine.of(target.agent.engine), presenceOf(target.state))
                else -> PresenceAvatar(Engine.of(null), null)
            }
        },
        modifier = modifier,
        time = rowTime(epochMillis(hit.createdAt), now),
        onClick = onClick,
        supporting = {
            Column(verticalArrangement = Arrangement.spacedBy(Space.half)) {
                // A direct chat's own reply is titled with the agent already; "with <agent>" would repeat it.
                if (author != null && author != title) Text(where, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(highlighted(hit), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = if (Layout.largeText) 5 else 3, overflow = TextOverflow.Ellipsis)
            }
        },
    )
}
