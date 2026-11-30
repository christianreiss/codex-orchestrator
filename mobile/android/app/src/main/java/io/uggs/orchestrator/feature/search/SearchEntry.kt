package io.uggs.orchestrator.feature.search

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.ComingSoon

/* Placeholder owned by AN1 from here on (keep the signature). */

/** Full-screen search; an empty [query] shows Recent. */
@Composable
fun SearchEntry(session: SessionGraph, query: String, nav: AppNavigator, modifier: Modifier = Modifier) {
    AppScaffold(stringResource(R.string.nav_search), modifier.testTag("screen-search"), onBack = nav::back) { ComingSoon(icon = AppIcons.Search) }
}
