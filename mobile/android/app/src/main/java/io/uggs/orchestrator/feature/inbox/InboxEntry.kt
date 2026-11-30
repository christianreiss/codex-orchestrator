package io.uggs.orchestrator.feature.inbox

import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.ComingSoon
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf

/*
 * Placeholder owned by AN1 from here on. The shell calls exactly these signatures; keep them (or ask the
 * AN0b owner) so the NavHost and the two-pane layout keep compiling.
 */

/**
 * The Inbox list. [selectedKey] is the conversation open in the detail pane of a two-pane window (null on
 * phones and when none is open); the list highlights it. [canStart] shows the "Start agent" FAB.
 */
@Composable
fun InboxEntry(session: SessionGraph, nav: AppNavigator, selectedKey: String?, canStart: Boolean, modifier: Modifier = Modifier) {
    AppScaffold(
        stringResource(R.string.nav_inbox), modifier.testTag("screen-inbox"),
        actions = { IconButton({ nav.openSearch() }, Modifier.testTag("inbox-search")) { Icon(AppIcons.Search, stringResource(R.string.nav_search)) } },
        floatingActionButton = {
            if (canStart) ExtendedFloatingActionButton(
                text = { Text(stringResource(R.string.stub_start_title)) },
                icon = { Icon(AppIcons.Add, null) },
                onClick = { nav.startAgent() },
                modifier = Modifier.testTag("start-agent"),
            )
        },
    ) { ComingSoon(icon = AppIcons.Inbox) }
}

/** The Inbox badge: the number of "Needs you" items (PLAN §1.2). */
fun inboxBadge(session: SessionGraph): Flow<NavBadge> = flowOf(NavBadge.None)
