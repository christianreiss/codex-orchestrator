package io.uggs.orchestrator.feature.conversation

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

/*
 * Placeholder owned by AN2 from here on (keep the signature; the shell calls it on phones and in the
 * detail pane of the Inbox at ≥ 840 dp).
 */

/**
 * A conversation: [key] is an agent session id or `room:<id>`. [inPane] is true in the detail pane of a
 * two-pane window: no back arrow (the list stays visible), its own top bar.
 */
@Composable
fun ConversationEntry(session: SessionGraph, key: String, nav: AppNavigator, inPane: Boolean, modifier: Modifier = Modifier) {
    AppScaffold(stringResource(R.string.stub_conversation_title), modifier.testTag("screen-conversation"), onBack = if (inPane) null else nav::back, showSettings = false, showBanner = !inPane) {
        ComingSoon(icon = AppIcons.Room)
    }
}
