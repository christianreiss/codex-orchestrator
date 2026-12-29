package io.uggs.orchestrator.call

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.Notice
import io.uggs.orchestrator.ui.components.Presence
import io.uggs.orchestrator.ui.components.PresenceAvatar
import io.uggs.orchestrator.ui.components.PrimaryButton
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import kotlinx.coroutines.delay

class CallActions(
    val answer: () -> Unit = {},
    val decline: () -> Unit = {},
    val hangUp: () -> Unit = {},
    val mute: (Boolean) -> Unit = {},
    val speaker: (Boolean) -> Unit = {},
    val takeBack: () -> Unit = {},
    val openChat: () -> Unit = {},
    val close: () -> Unit = {},
    val allowMicrophone: () -> Unit = {},
)

private val FACE = 96.dp
/** Found without looking, and not wider than two thumbs on a tablet. */
internal val BUTTON = 56.dp
private val CONTROLS = 420.dp

/** Who calls, what it is about, what is being said, and the way out. [locked]: only who calls; the rest is not for everybody who sees the device. */
@Composable
fun CallScreen(state: CallState, locked: Boolean, microphoneRefused: Boolean, actions: CallActions, modifier: Modifier = Modifier) {
    Surface(modifier.fillMaxSize().testTag("screen-call"), color = MaterialTheme.colorScheme.surface) {
        Box(Modifier.fillMaxSize().safeDrawingPadding().padding(horizontal = Layout.gutter), contentAlignment = Alignment.TopCenter) {
            Column(Modifier.widthIn(max = MaxWidth.Form).fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
                Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(top = Space.s8), horizontalAlignment = Alignment.CenterHorizontally) {
                    PresenceAvatar(Engine.of(state.call.engine), if (state.phase == CallPhase.Working || state.phase == CallPhase.Speaking) Presence.Working else null, size = FACE)
                    Text(state.call.agentName, Modifier.padding(top = Space.s4).semantics { heading() }.testTag("call-agent"), style = MaterialTheme.typography.headlineMedium, textAlign = TextAlign.Center)
                    StatusLine(state)
                    if (!locked && state.call.reason.isNotBlank())
                        Text(state.call.reason, Modifier.padding(top = Space.s4).testTag("call-reason"), style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
                    if (!locked) Words(state)
                    if (microphoneRefused && state.phase == CallPhase.Ringing)
                        Notice(stringResource(R.string.call_microphone_title), StatusTone.Attention, Modifier.padding(top = Space.s6).testTag("call-microphone"), text = stringResource(R.string.call_microphone_body)) {
                            SecondaryButton(actions.allowMicrophone) { Text(stringResource(R.string.call_microphone_allow)) }
                        }
                }
                Controls(state, actions)
            }
        }
    }
}

@Composable
private fun StatusLine(state: CallState) {
    val word = stringResource(when { state.phase == CallPhase.Ended -> endText(state.end); state.held -> R.string.call_held; else -> CallNotifications.phaseText(state.phase) })
    Text(
        listOfNotNull(word, state.answeredAt?.takeIf { state.ongoing }?.let { runningTime(it) }).joinToString(" · "),
        Modifier.padding(top = Space.s1).semantics { liveRegion = LiveRegionMode.Polite; stateDescription = word }.testTag("call-status"),
        style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center,
    )
}

@Composable
private fun runningTime(since: Long): String {
    var now by remember { mutableLongStateOf(System.nanoTime() / 1_000_000) }
    LaunchedEffect(since) { while (true) { now = System.nanoTime() / 1_000_000; delay(1_000 - (now - since).mod(1_000L)) } }
    val seconds = ((now - since) / 1_000).coerceAtLeast(0)
    return "%d:%02d".format(seconds / 60, seconds % 60)
}

/** What is said, for whoever cannot listen just now, and to see whether one was understood. */
@Composable
private fun Words(state: CallState) {
    if (state.phase == CallPhase.Ringing || (state.saying.isBlank() && state.heard.isBlank())) return
    Column(Modifier.fillMaxWidth().padding(top = Space.s7), verticalArrangement = Arrangement.spacedBy(Space.s5)) {
        if (state.saying.isNotBlank()) Said(state.call.agentName, state.saying, "call-saying", strong = true)
        if (state.heard.isNotBlank()) Said(stringResource(R.string.call_you), state.heard, "call-heard", strong = false)
    }
}

@Composable
internal fun Said(who: String, text: String, tag: String, strong: Boolean) = Column(verticalArrangement = Arrangement.spacedBy(Space.half)) {
    Text(who, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    Text(text, Modifier.testTag(tag), style = if (strong) MaterialTheme.typography.titleLarge else MaterialTheme.typography.bodyLarge, color = if (strong) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant)
}

/** The way out never moves: it has a line of its own, and the two switches above it share theirs in halves. */
@Composable
private fun Controls(state: CallState, actions: CallActions) {
    val haptics = LocalHapticFeedback.current
    val reject = { act: () -> Unit -> { haptics.performHapticFeedback(HapticFeedbackType.Reject); act() } }
    Column(Modifier.widthIn(max = CONTROLS).fillMaxWidth().padding(vertical = Space.s6).testTag("call-controls"), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
        when {
            state.phase == CallPhase.Ringing -> Halves(
                { SecondaryButton(reject(actions.decline), it.testTag("call-decline"), danger = true) { Named(AppIcons.HangUp, stringResource(R.string.call_decline)) } },
                { PrimaryButton({ haptics.performHapticFeedback(HapticFeedbackType.Confirm); actions.answer() }, it.testTag("call-answer")) { Named(AppIcons.Call, stringResource(R.string.call_answer)) } },
            )
            state.phase == CallPhase.Ended -> Halves(
                { SecondaryButton(actions.close, it.testTag("call-close")) { Text(stringResource(R.string.call_close)) } },
                { PrimaryButton(actions.openChat, it.testTag("call-chat")) { Text(stringResource(R.string.call_open_chat)) } },
            )
            else -> {
                if (state.held) SecondaryButton(actions.takeBack, Modifier.fillMaxWidth().heightIn(min = BUTTON).testTag("call-take-back")) { Text(stringResource(R.string.call_take_back)) }
                else Halves(
                    { SecondaryButton({ actions.mute(!state.muted) }, it.testTag("call-mute")) { Named(if (state.muted) AppIcons.MicOff else AppIcons.Mic, stringResource(if (state.muted) R.string.call_unmute else R.string.call_mute)) } },
                    { SecondaryButton({ actions.speaker(!state.speaker) }, it.testTag("call-speaker")) { Named(if (state.speaker) AppIcons.Earpiece else AppIcons.Loudspeaker, stringResource(if (state.speaker) R.string.call_speaker_off else R.string.call_speaker_on)) } },
                )
                PrimaryButton(reject(actions.hangUp), Modifier.fillMaxWidth().heightIn(min = BUTTON).testTag("call-hang-up"), danger = true) { Named(AppIcons.HangUp, stringResource(R.string.call_hang_up)) }
            }
        }
    }
}

/** Two buttons side by side, one under the other at large text. */
@Composable
internal fun Halves(first: @Composable (Modifier) -> Unit, second: @Composable (Modifier) -> Unit) {
    val tall = Modifier.heightIn(min = BUTTON)
    if (Layout.largeText) { first(tall.fillMaxWidth()); second(tall.fillMaxWidth()) }
    else Row(horizontalArrangement = Arrangement.spacedBy(Space.s3)) { first(tall.weight(1f)); second(tall.weight(1f)) }
}

@Composable
internal fun Named(icon: ImageVector, text: String) {
    Icon(icon, null, Modifier.padding(end = Space.s2).size(Size.IconSmall))
    Text(text)
}

private fun endText(end: CallEnd?): Int = when (end) {
    CallEnd.Missed -> R.string.call_end_missed
    CallEnd.Declined -> R.string.call_end_declined
    CallEnd.AnsweredElsewhere -> R.string.call_end_elsewhere
    CallEnd.AgentHungUp -> R.string.call_end_agent
    CallEnd.AgentSilent -> R.string.call_end_silent
    CallEnd.ConnectionLost -> R.string.call_end_lost
    CallEnd.TooLong -> R.string.call_end_long
    CallEnd.VoiceFailed -> R.string.call_end_voice
    CallEnd.Stopped -> R.string.call_end_stopped
    else -> R.string.call_ended
}
