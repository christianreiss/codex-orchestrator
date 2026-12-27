package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.AccountScope
import io.uggs.orchestrator.core.model.EngineAccounts
import io.uggs.orchestrator.core.model.PaceVerdict
import io.uggs.orchestrator.core.time.RelativeTime
import io.uggs.orchestrator.domain.accountName
import io.uggs.orchestrator.domain.elapsedFraction
import io.uggs.orchestrator.domain.engineHasRoom
import io.uggs.orchestrator.domain.poolLine
import io.uggs.orchestrator.domain.roomNow
import io.uggs.orchestrator.domain.rowWindows
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.PanelTitle
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.WindowClass
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.flushAtLineEdge
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/** What an engine's page can start. */
internal class PageActions(val account: AccountActions, val onRefresh: () -> Unit, val onOpen: (String, Long) -> Unit, val onConsole: () -> Unit, val onHost: ((String) -> Unit)?)

/**
 * One engine's page, in the console's order: its accounts with their bars, whether the quota lasts, and where its sessions
 * run. [named]: the only engine has no tabs, so the heading carries its logo.
 */
@Composable
internal fun EnginePage(engine: EngineAccounts, usage: EngineUsage, state: QuotasUiState, list: LazyListState, actions: PageActions, named: Boolean, bottom: PaddingValues) {
    val now = state.now
    val gutter = Modifier.padding(horizontal = Layout.gutter)
    // A full account whose engine still has another with room is the pool working: its bar stays calm.
    val calm = engineHasRoom(engine)
    LazyColumn(
        Modifier.contentWidth(MaxWidth.List).fillMaxSize().testTag("quotas-list:${engine.engine}"), state = list,
        contentPadding = PaddingValues(top = Space.s3, bottom = Space.s6 + bottom.calculateBottomPadding()),
    ) {
        item(key = "heading") { PoolHeading(engine, usage, state, actions.onRefresh, named, gutter) }
        if (state.refreshError != null) item(key = "refresh-error") {
            InlineError(
                stringResource(R.string.quotas_refresh_failed), gutter.padding(vertical = Space.s2).testTag("quotas-refresh-error"),
                asOf = state.loadedAt?.let { stringResource(R.string.quotas_as_of, clockText(it)) }, onRetry = actions.onRefresh,
            )
        }
        if (engine.accounts.isEmpty()) item(key = "no-accounts") {
            Column(gutter.padding(vertical = Space.s4).testTag("no-accounts:${engine.engine}"), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
                Text(stringResource(R.string.overview_no_accounts) + ". " + stringResource(R.string.quotas_no_accounts_body), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                SecondaryButton(actions.onConsole) { Text(stringResource(R.string.quotas_open_console)) }
            }
        }
        itemsIndexed(engine.accounts, key = { _, account -> "account:" + account.id }) { index, account ->
            Column(Modifier.animateItem()) {
                if (index > 0) RowDivider(gutter)
                AccountRow(engine.engine, account, state, actions.account, calm, onOpen = { actions.onOpen(engine.engine, account.id) }, onConsole = actions.onConsole)
            }
        }
        val ticks = engine.accounts.any { account -> rowWindows(account).toList().any { it != null && elapsedFraction(account, it, now) != null } }
        if (ticks) item(key = "legend") { Legend(gutter.padding(top = Space.s2)) }
        if (hasPace(engine, usage)) item(key = "pace") { PaceSection(engine, usage, now, gutter.padding(top = Space.s8).testTag("pace")) }
        if (engine.scopes.isNotEmpty()) {
            item(key = "scopes") { PanelTitle(stringResource(R.string.quotas_where_run, engineName(engine.engine)), gutter.padding(top = Space.s8)) }
            itemsIndexed(engine.scopes, key = { index, scope -> "scope:" + (scope.id ?: index.toString()) }) { index, scope ->
                if (index > 0) RowDivider(gutter)
                ScopeRow(engine, scope, actions.onHost)
            }
        }
    }
}

/** "Claude accounts", when they were read, and the one thing about all of them that a row cannot say. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PoolHeading(engine: EngineAccounts, usage: EngineUsage, state: QuotasUiState, onRefresh: () -> Unit, named: Boolean, modifier: Modifier) {
    Column(modifier.fillMaxWidth().padding(bottom = Space.s1)) {
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, itemVerticalAlignment = Alignment.CenterVertically) {
            Row(Modifier.padding(end = Space.s2), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                if (named) EngineLogo(Engine.of(engine.engine), size = Size.EngineLogoRow)
                Text(stringResource(R.string.quotas_accounts_of, engineName(engine.engine)), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
            }
            UpdatedButton(state, onRefresh, Modifier.flushAtLineEdge())
        }
        val word = usage.word
        when {
            usage.signIn == SignInState.NoUsable -> Mark(stringResource(R.string.quotas_pool_no_usable), StatusTone.Attention, Modifier.testTag("pool:${engine.engine}"))
            word?.warns == true -> Mark(quotaWordText(word), StatusTone.Attention, Modifier.testTag("pool:${engine.engine}"))
            word != null -> Text(quotaWordText(word), Modifier.testTag("pool:${engine.engine}"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** "As of 14:02 ⟳": when the shown data was read; tap to read it again. A spinner replaces the glyph while reading. */
@Composable
internal fun UpdatedButton(state: QuotasUiState, onRefresh: () -> Unit, modifier: Modifier = Modifier) {
    val at = state.loadedAt?.let { clockText(it) }
    val description = at?.let { stringResource(R.string.quotas_refresh_a11y, it) } ?: stringResource(R.string.quotas_refresh)
    // The button keeps its role, click action and disabled state; only the visible text is replaced by the sentence.
    QuietButton(onRefresh, modifier.testTag("quotas-refresh").semantics { contentDescription = description }, enabled = !state.refreshing, muted = true) {
        if (at != null) Text(stringResource(R.string.quotas_updated_at, at), Modifier.padding(end = Space.s2).clearAndSetSemantics {}, style = MaterialTheme.typography.bodySmall.tabular, maxLines = 1)
        if (state.refreshing) CircularProgressIndicator(Modifier.size(Size.IconInline), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        else Icon(AppIcons.Refresh, null, Modifier.size(Size.IconInline))
    }
}

private fun known(usage: EngineUsage) = usage.pace?.takeIf { it.verdict != PaceVerdict.NoData && it.verdict != PaceVerdict.Unknown }

/** One account without a forecast has said everything in its own bars. */
private fun hasPace(engine: EngineAccounts, usage: EngineUsage) = known(usage) != null || engine.accounts.size > 1

/** Whether the quota lasts: the verdict in bold with its figure, the server's advice, and what the accounts add up to. */
@Composable
private fun PaceSection(engine: EngineAccounts, usage: EngineUsage, now: Long, modifier: Modifier) {
    val pace = known(usage)
    val hot = pace?.verdict == PaceVerdict.TooHot
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(modifier.fillMaxWidth()) {
        PanelTitle(stringResource(R.string.overview_pace))
        if (pace == null) Text(stringResource(R.string.quotas_pace_none), Modifier.testTag("pace:${engine.engine}"), style = MaterialTheme.typography.bodyMedium, color = muted)
        else {
            val detail = pace.detail?.let { paceDetailText(it, now) }
            val strong = SpanStyle(fontWeight = FontWeight.SemiBold, color = if (hot) StatusTone.Attention.colors().foreground else MaterialTheme.colorScheme.onSurface)
            val verdict = stringResource(paceLabel(pace.verdict))
            Text(buildAnnotatedString { withStyle(strong) { append(verdict) }; if (detail != null) append(" · $detail") }, Modifier.testTag("pace:${engine.engine}"), style = MaterialTheme.typography.bodyMedium)
            pace.action?.let { Text(it, Modifier.padding(top = Space.s1).testTag("pace-action:${engine.engine}"), style = MaterialTheme.typography.bodySmall, color = muted) }
        }
        if (engine.accounts.size > 1) Figures(poolFigures(engine, usage, now), Modifier.padding(top = Space.s4).testTag("pool-figures:${engine.engine}"))
    }
}

private class FigureText(val label: String, val value: String?, val notes: List<String>)

@Composable
private fun poolFigures(engine: EngineAccounts, usage: EngineUsage, now: Long): List<FigureText> = buildList {
    (usage.long ?: usage.short)?.let { window ->
        val line = poolLine(engine)
        val least = line?.leastUsedName?.takeIf { it.isNotBlank() }?.let { name -> line.leastUsedPercent?.let { stringResource(R.string.quotas_least_used, name, percentText(it)) } }
        val read = window.takeIf { it.reporting < it.of }?.let { stringResource(R.string.quotas_read_of, it.reporting, it.of) }
        add(FigureText(stringResource(R.string.quotas_average, windowLabelText(window.label)), percentText(window.percent), listOfNotNull(least, read)))
    }
    usage.reset?.let { reset ->
        add(FigureText(
            stringResource(R.string.overview_next_reset), stringResource(R.string.quotas_reset_in, durationText(RelativeTime.between(now, reset.at))),
            listOfNotNull(reset.account?.let { stringResource(R.string.overview_only, it) }, if (reset.short) stringResource(R.string.overview_short_window) else null),
        ))
    }
    roomNow(engine)?.let { (free, of) -> add(FigureText(stringResource(R.string.quotas_room_label), stringResource(R.string.quotas_room_value, free, of), emptyList())) }
}

/** The figures in two columns, on a wide window in one row; below each other at large text. */
@Composable
private fun Figures(figures: List<FigureText>, modifier: Modifier) {
    val columns = when { Layout.largeText -> 1; Layout.windowClass != WindowClass.Compact -> 4; else -> 2 }
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Space.s4)) {
        figures.chunked(columns).forEach { row ->
            Row(horizontalArrangement = Arrangement.spacedBy(Space.s6)) {
                row.forEach { figure -> Figure(figure.label, figure.value, Modifier.weight(1f).semantics(mergeDescendants = true) {}) { figure.notes.forEach { Caption(it) } } }
                repeat(columns - row.size) { Spacer(Modifier.weight(1f)) }
            }
        }
    }
}

/** A host with the account its sessions use, and the switch that waits there. The row opens the host. */
@Composable
private fun ScopeRow(engine: EngineAccounts, scope: AccountScope, onHost: ((String) -> Unit)?) {
    val unnamed = stringResource(R.string.quotas_account_unnamed)
    val other = stringResource(R.string.quotas_account_other)
    val name = { id: Long? -> engine.accounts.firstOrNull { it.id == id }?.let { accountName(it, unnamed) } ?: other }
    val how = boundReason(scope.boundReason)?.let { stringResource(it) } ?: stringResource(R.string.quotas_bound_other)
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val host = scope.hostId?.toString()
    val press = if (host != null && onHost != null) Modifier.clickable(role = Role.Button) { onHost(host) } else Modifier
    Row(
        Modifier.fillMaxWidth().testTag("scope:${scope.id}").then(press).heightIn(min = 56.dp).padding(horizontal = Layout.gutter, vertical = Space.s3).semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Space.half)) {
            Text(scope.hostShortName ?: stringResource(R.string.quotas_host_unknown), style = MaterialTheme.typography.titleSmall)
            Text("${name(scope.accountId)} · $how", style = MaterialTheme.typography.bodySmall, color = muted)
            scope.pendingSwitchAccountId?.let { Text(stringResource(R.string.quotas_scope_next, name(it)), style = MaterialTheme.typography.bodySmall) }
        }
        if (host != null && onHost != null) Icon(AppIcons.Chevron, null, Modifier.size(Size.IconSmall), tint = muted)
    }
}
