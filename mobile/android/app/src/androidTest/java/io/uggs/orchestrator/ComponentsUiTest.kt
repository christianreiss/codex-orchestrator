package io.uggs.orchestrator

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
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

    /** Must-fix 9: the capture-time measurement finds crowded 24 dp controls and passes Material buttons side by side. */
    @Test fun theTouchTargetMeasurementFindsASmallControl() {
        compose.setContent {
            OrchestratorTheme {
                Column {
                    // Two 24 dp controls side by side: neither gets a whole 48 dp target.
                    Row {
                        Box(Modifier.size(24.dp).clickable {}.testTag("tiny-a"))
                        Box(Modifier.size(24.dp).clickable {}.testTag("tiny-b"))
                    }
                    // Material buttons keep their 48 dp, also next to each other.
                    Row {
                        IconButton({}, Modifier.testTag("icon-a")) { Icon(AppIcons.Close, "Close") }
                        IconButton({}, Modifier.testTag("icon-b")) { Icon(AppIcons.Copy, "Copy") }
                    }
                }
            }
        }
        val (checked, small) = compose.touchTargets()
        Assert.assertEquals(4, checked)
        Assert.assertEquals(listOf("tiny-a 24.0 x 24.0 dp, crowded by tiny-b", "tiny-b 24.0 x 24.0 dp, crowded by tiny-a"), small.sorted())
    }
}
