package io.uggs.orchestrator.feature.approvals

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.ComingSoon
import io.uggs.orchestrator.ui.theme.Space

/* Placeholder owned by AN4 from here on (keep the signature). */

/** The approval sheet for access request [id] (Inbox › Needs you, Hosts, a notification). */
@Composable
fun ApprovalSheetEntry(session: SessionGraph, id: Long, nav: AppNavigator, onDismiss: () -> Unit) {
    AppSheet(onDismiss, Modifier.testTag("sheet-approval")) {
        Column(Modifier.padding(horizontal = Space.s6)) {
            Text(stringResource(R.string.stub_approval_title), style = MaterialTheme.typography.titleLarge)
            ComingSoon(Modifier.heightIn(min = 240.dp, max = 320.dp), icon = AppIcons.Shield)
        }
    }
}
