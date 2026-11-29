package io.uggs.orchestrator.feature.hosts

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.navigation.HostsRoute
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.ComingSoon
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf

/* Placeholder owned by AN4 from here on (keep the signatures). */

/**
 * Hosts. [route].host is the selected host: a sheet on phones, the right pane at ≥ 840 dp (the entry lays
 * out its own list and detail with `navigation.ListDetail`).
 */
@Composable
fun HostsEntry(session: SessionGraph, route: HostsRoute, nav: AppNavigator, modifier: Modifier = Modifier) {
    AppScaffold(stringResource(R.string.nav_hosts), modifier.testTag("screen-hosts")) { ComingSoon(icon = AppIcons.Hosts) }
}

/** The Hosts badge: the number of hosts with a problem (PLAN §1.2). */
fun hostsBadge(session: SessionGraph): Flow<NavBadge> = flowOf(NavBadge.None)
