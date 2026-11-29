package io.uggs.orchestrator.feature.quotas

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.navigation.QuotasRoute
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.ComingSoon
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf

/* Placeholder owned by AN3 from here on (keep the signatures). */

/** Quotas; [route] carries the engine to scroll to and the account whose sheet to open (deep links). */
@Composable
fun QuotasEntry(session: SessionGraph, route: QuotasRoute, nav: AppNavigator, modifier: Modifier = Modifier) {
    AppScaffold(stringResource(R.string.nav_quotas), modifier.testTag("screen-quotas")) { ComingSoon(icon = AppIcons.Quotas) }
}

/** The Quotas badge: a red or amber dot (PLAN §1.2). */
fun quotasBadge(session: SessionGraph): Flow<NavBadge> = flowOf(NavBadge.None)
