package io.uggs.orchestrator.ui.theme

import android.os.Build
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.view.View
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.Easing
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView

/**
 * Motion tokens (PLAN §1.7): fade-through between tabs, shared-axis X (250 ms, emphasised decelerate) for
 * list → detail on phones, a 2 s Working pulse, crossfading delivery glyphs. Compose already scales every
 * finite animation by the system animator duration scale; infinite ones (the pulse) check
 * [rememberAnimationsEnabled] and show their static state when animations are off.
 */
object Motion {
    val EmphasizedDecelerate: Easing = CubicBezierEasing(0.05f, 0.7f, 0.1f, 1f)
    val EmphasizedAccelerate: Easing = CubicBezierEasing(0.3f, 0f, 0.8f, 0.15f)
    val Standard: Easing = FastOutSlowInEasing
    const val SHARED_AXIS_MS = 250
    const val FADE_THROUGH_MS = 200
    const val CROSSFADE_MS = 180
    const val PULSE_MS = 2_000
    const val BAR_MS = 450
    /** The horizontal travel of a shared-axis X transition. */
    const val SHARED_AXIS_OFFSET_DP = 30
}

/** False when the operator switched animations off (developer options or accessibility "Remove animations"). */
@Composable
fun rememberAnimationsEnabled(): Boolean {
    val context = LocalContext.current
    return remember(context) {
        runCatching { Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) }.getOrDefault(1f) > 0f
    }
}

/** Haptics (PLAN §1.7): Confirm on Allow and Send, Reject on Deny and Stop. */
@Stable
class AppHaptics(private val view: View) {
    fun confirm() {
        view.performHapticFeedback(if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.VIRTUAL_KEY)
    }
    fun reject() {
        view.performHapticFeedback(if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.REJECT else HapticFeedbackConstants.LONG_PRESS)
    }
    fun tick() { view.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK) }
}

@Composable
fun rememberHaptics(): AppHaptics {
    val view = LocalView.current
    return remember(view) { AppHaptics(view) }
}
