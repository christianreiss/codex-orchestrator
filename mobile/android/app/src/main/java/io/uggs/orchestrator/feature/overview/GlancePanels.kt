package io.uggs.orchestrator.feature.overview

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import io.uggs.orchestrator.R
import io.uggs.orchestrator.domain.InboxEntry
import io.uggs.orchestrator.domain.agentHost
import io.uggs.orchestrator.domain.hostShortName
import io.uggs.orchestrator.feature.inbox.AgentPanelRow
import io.uggs.orchestrator.feature.inbox.secondsClock
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.Panel
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.Share
import io.uggs.orchestrator.ui.components.ShareLabel
import io.uggs.orchestrator.ui.components.StackBar
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.tabular

/** Who works right now and what each said last (its task until it says something), the longest running first. */
@Composable
internal fun WorkingPanel(rows: List<InboxEntry.AgentRow>, nav: AppNavigator, modifier: Modifier = Modifier) {
    val now = secondsClock()
    Panel(modifier.testTag("working-now")) {
        rows.take(WORKING_SHOWN).forEachIndexed { index, row ->
            key(row.key) {
                if (index > 0) RowDivider()
                AgentPanelRow(
                    row.agent, row.state, needsYou = false, now, onClick = { nav.openConversation(row.agent.id) },
                    Modifier.testTag("working:${row.agent.id}"), host = hostShortName(agentHost(row.agent)),
                )
            }
        }
        val rest = rows.size - WORKING_SHOWN
        if (rest > 0) {
            RowDivider()
            Row(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = nav::openInbox).heightIn(min = Size.TouchMin).padding(horizontal = Space.s4), verticalAlignment = Alignment.CenterVertically) {
                Text(pluralStringResource(R.plurals.overview_more, rest, rest), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

private const val WORKING_SHOWN = 6

/** Hosts, agents and accounts, each a number out of all and the page behind it. */
@Composable
internal fun GlancePanel(hosts: Part<HostCounts>, agents: AgentCounts?, accounts: Part<AccountCounts>, nav: AppNavigator, onRetry: () -> Unit, modifier: Modifier = Modifier) {
    val scheme = MaterialTheme.colorScheme
    val status = AppTheme.status
    val gone = scheme.onSurfaceVariant.copy(alpha = 0.55f)
    val idle = scheme.onSurfaceVariant.copy(alpha = 0.28f)
    if (hosts is Part.Failed) InlineError(stringResource(R.string.overview_hosts_failed), Modifier.padding(bottom = Space.s2).testTag("glance-hosts-failed"), onRetry = onRetry)
    Panel(modifier.testTag("glance")) {
        val rows = buildList<@Composable () -> Unit> {
            hosts.data?.let { count ->
                add {
                    CountRow(
                        stringResource(R.string.overview_hosts), stringResource(R.string.overview_of, count.online, count.total), "glance-hosts", nav::openHosts,
                        listOf(Share(count.online, scheme.primary), Share(count.offline, gone), Share(count.notInstalled, idle)),
                    ) {
                        if (count.offline > 0) ShareLabel(pluralStringResource(R.plurals.overview_offline, count.offline, count.offline), gone)
                        if (count.notInstalled > 0) ShareLabel(pluralStringResource(R.plurals.overview_not_installed, count.notInstalled, count.notInstalled), idle)
                    }
                }
            }
            agents?.let { count ->
                add {
                    if (count.live == 0) CountRow(stringResource(R.string.overview_agents_plain), stringResource(R.string.overview_none_online), "glance-agents", nav::openInbox)
                    else CountRow(
                        stringResource(R.string.overview_agents), stringResource(R.string.overview_of, count.working, count.live), "glance-agents", nav::openInbox,
                        listOf(Share(count.working, scheme.primary), Share(count.waiting, status.attentionMark), Share(count.ready, idle)),
                    ) {
                        if (count.waiting > 0) ShareLabel(pluralStringResource(R.plurals.overview_need_you, count.waiting, count.waiting), status.attentionMark, ink = status.attention)
                        if (count.ready > 0) ShareLabel(pluralStringResource(R.plurals.overview_ready, count.ready, count.ready), idle)
                    }
                }
            }
            accounts.data?.let { count ->
                add { CountRow(stringResource(R.string.overview_accounts_usable), stringResource(R.string.overview_of, count.usable, count.total), "glance-accounts", { nav.openQuotas() }) }
            }
        }
        rows.forEachIndexed { index, row -> if (index > 0) RowDivider(); row() }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CountRow(label: String, value: String, tag: String, onClick: () -> Unit, shares: List<Share> = emptyList(), labels: (@Composable () -> Unit)? = null) {
    Column(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).testTag(tag).heightIn(min = Size.TouchMin).padding(horizontal = Space.s4, vertical = Space.s3),
        verticalArrangement = Arrangement.spacedBy(Space.s2, Alignment.CenterVertically),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
            Text(label, Modifier.weight(1f).alignByBaseline(), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(value, Modifier.alignByBaseline(), style = MaterialTheme.typography.titleSmall.tabular)
        }
        if (shares.isNotEmpty()) StackBar(shares)
        if (labels != null) FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s3)) { labels() }
    }
}
