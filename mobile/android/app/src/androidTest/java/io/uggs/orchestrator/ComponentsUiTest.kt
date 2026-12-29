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
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.clickable
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.ui.theme.OrchestratorTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Shared components whose states the feature fakes can't reach (Android owns the notification permission). */
@RunWith(AndroidJUnit4::class)
class ComponentsUiTest {
    @get:Rule val compose = createComposeRule()
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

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

    @Test fun whatLiesUnderALayerOrScrollsAwayIsNotCrowded() {
        var layer by mutableStateOf(false)
        compose.setContent {
            OrchestratorTheme {
                Box(Modifier.size(300.dp)) {
                    Column(Modifier.size(300.dp).verticalScroll(rememberScrollState())) { Box(Modifier.size(40.dp).clickable {}.testTag("in-list")); Box(Modifier.size(900.dp)) }
                    // Floats above the list, 30 dp from its button: the list can be scrolled, the button not.
                    Box(Modifier.offset(x = 30.dp).size(40.dp).clickable {}.testTag("floating"))
                    if (layer) { Box(Modifier.size(300.dp).clickable {}.testTag("scrim")); Box(Modifier.size(200.dp, 48.dp).clickable {}.testTag("on-top")) }
                }
            }
        }
        Assert.assertEquals(2 to listOf("floating 40.0 x 40.0 dp, crowded by in-list"), compose.touchTargets())
        layer = true
        compose.waitForIdle()
        Assert.assertEquals(2 to emptyList<String>(), compose.touchTargets())
    }
}
