package io.uggs.orchestrator

import androidx.compose.foundation.layout.Box
import org.junit.Assert
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.harness.touchTargets
import androidx.compose.ui.platform.testTag
import androidx.compose.material3.IconButton
import androidx.compose.material3.Icon
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.ui.components.SettingsAvatarButton
import io.uggs.orchestrator.ui.theme.OrchestratorTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Shared components whose states the feature fakes can't reach (Android owns the notification permission). */
@RunWith(AndroidJUnit4::class)
class ComponentsUiTest {
    @get:Rule val compose = createComposeRule()
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    @Test fun theSettingsAvatarSaysWhyItIsFlagged() {
        compose.setContent {
            OrchestratorTheme {
                Surface(color = MaterialTheme.colorScheme.surface) {
                    Box(Modifier.padding(24.dp)) { SettingsAvatarButton({}, "C", attention = true) }
                }
            }
        }
        // AN7 R1-19: the badge carries "!" and the button names the reason, never a coloured dot alone.
        compose.onNodeWithTag("settings-avatar").assertContentDescriptionEquals(context.getString(R.string.settings_title_attention))
        compose.onNodeWithTag("settings-avatar-badge", useUnmergedTree = true).assertExists()
        compose.screenshot("settings-avatar-attention")
    }

    @Test fun anUnflaggedAvatarIsJustSettings() {
        compose.setContent { OrchestratorTheme { SettingsAvatarButton({}, "C") } }
        compose.onNodeWithTag("settings-avatar").assertContentDescriptionEquals(context.getString(R.string.settings_title))
        compose.onNodeWithTag("settings-avatar-badge", useUnmergedTree = true).assertDoesNotExist()
    }

    /** Must-fix 9: the capture-time measurement finds a control under 48 dp and passes one with Material's padding. */
    @Test fun theTouchTargetMeasurementFindsASmallControl() {
        compose.setContent {
            OrchestratorTheme {
                Column {
                    Box(Modifier.size(24.dp).clickable {}.testTag("tiny"))
                    IconButton({}, Modifier.testTag("icon")) { Icon(AppIcons.Close, "Close") }
                }
            }
        }
        val (checked, small) = compose.touchTargets()
        Assert.assertEquals(2, checked)
        Assert.assertEquals(listOf("tiny 24.0 x 24.0 dp"), small)
    }
}
