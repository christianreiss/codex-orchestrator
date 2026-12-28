package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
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
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.EngineAccounts
import io.uggs.orchestrator.domain.engineHasRoom
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/** What the page can start. */
internal class PageActions(val account: AccountActions, val onRefresh: () -> Unit, val onOpen: (String, Long) -> Unit, val onConsole: () -> Unit)

/**
 * Every account of every engine in one list, for one look on the road: how full is each, and where is room. Pace, averages
 * and where sessions run are on the console (operator decision 2026-12-28).
 */
@Composable
internal fun AccountsPage(snapshot: AccountsSnapshot, usages: List<EngineUsage>, state: QuotasUiState, list: LazyListState, actions: PageActions, bottom: PaddingValues) {
    LazyColumn(
        Modifier.contentWidth(MaxWidth.List).fillMaxSize().testTag("quotas-list"), state = list,
        contentPadding = PaddingValues(top = Space.s2, bottom = Space.s6 + bottom.calculateBottomPadding()),
    ) {
        if (state.refreshError != null) item(key = REFRESH_ERROR) {
            InlineError(
                stringResource(R.string.quotas_refresh_failed), Modifier.padding(horizontal = Layout.gutter, vertical = Space.s2).testTag("quotas-refresh-error"),
                asOf = state.loadedAt?.let { stringResource(R.string.quotas_as_of, clockText(it)) }, onRetry = actions.onRefresh,
            )
        }
        snapshot.engines.forEachIndexed { index, engine ->
            // A full account whose engine still has another with room is the pool working: its bar stays calm.
            val calm = engineHasRoom(engine)
            item(key = "engine:" + engine.engine) { EngineHeading(engine, usages.getOrNull(index), first = index == 0) }
            itemsIndexed(engine.accounts, key = { _, account -> "account:" + account.id }) { _, account ->
                AccountRow(account, state, actions.account, calm, onOpen = { actions.onOpen(engine.engine, account.id) }, modifier = Modifier.animateItem())
            }
        }
    }
}

private const val REFRESH_ERROR = "refresh-error"

/** Where an engine's heading stands in the list, for a link that names the engine. */
internal fun headingIndex(snapshot: AccountsSnapshot, engine: String?, refreshError: Boolean): Int? {
    val at = snapshot.engines.indexOfFirst { it.engine == engine }.takeIf { it >= 0 } ?: return null
    return snapshot.engines.take(at).sumOf { 1 + it.accounts.size } + if (refreshError) 1 else 0
}

/** The engine, and beside it only what no single row can say: that none of its accounts can work, or that the quota ends early. */
@Composable
private fun EngineHeading(engine: EngineAccounts, usage: EngineUsage?, first: Boolean) {
    val warns = when {
        usage?.signIn == SignInState.NoUsable -> stringResource(R.string.quotas_pool_no_usable)
        usage?.word?.warns == true -> quotaWordText(usage.word)
        else -> null
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = Layout.gutter).padding(top = if (first) Space.s2 else Space.s6, bottom = Space.s1).testTag("engine:${engine.engine}")) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            EngineLogo(Engine.of(engine.engine), size = Size.EngineLogoRow)
            Text(engineName(engine.engine), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
        }
        if (warns != null) Mark(warns, StatusTone.Attention, Modifier.testTag("pool:${engine.engine}"))
        if (engine.accounts.isEmpty()) Text(stringResource(R.string.overview_no_accounts), Modifier.testTag("no-accounts:${engine.engine}"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** "Updated 14:02 ⟳": when the shown data was read; tap to read it again. A spinner replaces the glyph while reading. */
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
