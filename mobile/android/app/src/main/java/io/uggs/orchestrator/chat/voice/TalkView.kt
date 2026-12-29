package io.uggs.orchestrator.chat.voice

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.call.BUTTON
import io.uggs.orchestrator.call.Halves
import io.uggs.orchestrator.call.Named
import io.uggs.orchestrator.call.Said
import io.uggs.orchestrator.chat.data.ChatAction
import io.uggs.orchestrator.chat.data.Chosen
import io.uggs.orchestrator.chat.data.DocumentRef
import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.chat.data.MessageError
import io.uggs.orchestrator.chat.data.Part
import io.uggs.orchestrator.chat.ui.ActionCard
import io.uggs.orchestrator.chat.ui.CardRow
import io.uggs.orchestrator.chat.ui.ChatActions
import io.uggs.orchestrator.chat.ui.RowContext
import io.uggs.orchestrator.chat.ui.documentKind
import io.uggs.orchestrator.chat.ui.endingText
import io.uggs.orchestrator.chat.ui.errorText
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.PrimaryButton
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.rememberAnimationsEnabled
import io.uggs.orchestrator.ui.theme.rememberHaptics
import kotlinx.coroutines.delay

internal class TalkActions(
    val mute: (Boolean) -> Unit = {},
    val interrupt: () -> Unit = {},
    val takeBack: () -> Unit = {},
    val again: () -> Unit = {},
    val end: () -> Unit = {},
)

// ---- What the talk has to show of its conversation ----

private fun over(action: ChatAction) = action.state != "pending" && action.state != "running"
private fun key(document: DocumentRef) = "${document.id}:${document.version}"
private inline fun <reified P : Part> List<Message>.all(): List<P> = flatMap { it.parts }.filterIsInstance<P>()

/** What was decided or written before a talk begins, for [VoiceState.known]. */
internal fun knownBefore(messages: List<Message>): Set<String> =
    messages.all<Part.Action>().map { it.action }.filter(::over).mapTo(mutableSetOf()) { it.id } + messages.all<Part.Document>().map { key(it.document) }

/** The cards that wait, run or were decided a moment ago. */
internal fun talkCards(messages: List<Message>, gone: Set<String>): List<ChatAction> = messages.all<Part.Action>().map { it.action }.filter { it.id !in gone }.distinctBy { it.id }

/** The newest version of each document the talk wrote or changed. */
internal fun talkDocuments(messages: List<Message>, known: Set<String>): List<DocumentRef> =
    messages.all<Part.Document>().map { it.document }.filter { key(it) !in known }.associateBy { it.id }.values.toList()

/** How long a decided card stays to say what became of it. */
private const val STAYS_MS = 8_000L
private val SHAPE = 136.dp
private val SHAPE_SMALL = 72.dp
private val CONTROLS = 420.dp
/** A phone on its side: the words need the height more than the shape does. */
private val LOW = 520.dp

/**
 * A conversation by voice, over the page whose messages arrive beneath as always: one shape that shows what happens, what
 * was understood and what is being said, what waits for a tap, and the way out, which never moves.
 */
@Composable
internal fun TalkView(talk: VoiceState, model: Chosen?, messages: List<Message>, context: RowContext, rows: ChatActions, actions: TalkActions, modifier: Modifier = Modifier) {
    BackHandler(onBack = actions.end)
    val title = stringResource(R.string.ichat_v_title)
    var gone by remember { mutableStateOf(talk.known) }
    val cards = remember(messages, gone) { talkCards(messages, gone) }
    val documents = remember(messages, talk.known) { talkDocuments(messages, talk.known) }
    Surface(modifier.fillMaxSize().semantics { paneTitle = title }.testTag("talk"), color = MaterialTheme.colorScheme.surface) {
        BoxWithConstraints(Modifier.fillMaxSize().safeDrawingPadding().padding(horizontal = Layout.gutter), contentAlignment = Alignment.TopCenter) {
            val low = maxHeight < LOW
            Column(Modifier.widthIn(max = MaxWidth.Form).fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
                val scroll = rememberScrollState()
                val waiting = cards.filterNot(::over).map { it.id }
                // A card that asks for a tap must not wait below the edge.
                LaunchedEffect(waiting) { if (waiting.isNotEmpty()) { delay(SETTLE_MS); scroll.animateScrollTo(scroll.maxValue) } }
                Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(scroll).padding(vertical = Space.s4), horizontalAlignment = Alignment.CenterHorizontally) {
                    model?.let { ModelLine(it) }
                    val size by animateDpAsState(if (low || cards.isNotEmpty() || documents.isNotEmpty()) SHAPE_SMALL else SHAPE, label = "shape")
                    TalkShape(talk, size, Modifier.padding(top = if (low) Space.s3 else Space.s7))
                    Text(
                        stringResource(stateText(talk)), Modifier.padding(top = Space.s4).semantics { heading(); liveRegion = LiveRegionMode.Polite }.testTag("talk-state"),
                        style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center,
                    )
                    val reason = talk.end?.let { endText(it) } ?: talk.trouble?.let { troubleText(it) }
                    if (reason != null) Text(reason, Modifier.padding(top = Space.s2).semantics { liveRegion = LiveRegionMode.Polite }.testTag("talk-reason"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error, textAlign = TextAlign.Center)
                    Column(Modifier.fillMaxWidth().padding(top = Space.s6), verticalArrangement = Arrangement.spacedBy(Space.s5)) {
                        if (talk.heard.isNotBlank()) Said(stringResource(R.string.ichat_you), talk.heard, "talk-heard", strong = false)
                        if (talk.saying.isNotBlank()) Said(stringResource(R.string.ichat_v_iris), talk.saying, "talk-saying", strong = true)
                        documents.forEach { document ->
                            key(document.id) { CardRow(if (document.kind == "code") AppIcons.Code else AppIcons.File, document.title, stringResource(documentKind(document.kind)), "talk-document") { rows.openDocument(document) } }
                        }
                        cards.forEach { card ->
                            key(card.id) {
                                if (over(card)) LaunchedEffect(Unit) { delay(STAYS_MS); gone = gone + card.id }
                                ActionCard(card, context, rows)
                            }
                        }
                    }
                }
                Controls(talk, actions)
            }
        }
    }
}
private const val SETTLE_MS = 100L

/** Who answers, small: it was chosen before the talk and does not change in it. */
@Composable
private fun ModelLine(model: Chosen) = Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val engine = Engine.of(model.engine.engine)
    EngineLogo(engine, tint = muted, contentDescription = engine.label)
    Text(model.model.label, Modifier.testTag("talk-model"), style = MaterialTheme.typography.labelMedium, color = muted)
}

/** Says without a word what happens: it breathes while it listens, faster while it speaks, a ring turns while it thinks. The word below carries the meaning. */
@Composable
private fun TalkShape(talk: VoiceState, size: Dp, modifier: Modifier) {
    val animate = rememberAnimationsEnabled()
    val silent = talk.over || talk.held || (talk.muted && talk.phase != VoicePhase.Speaking)
    val busy = !silent && (talk.phase == VoicePhase.Connecting || talk.phase == VoicePhase.Thinking)
    val colors = MaterialTheme.colorScheme
    val scale = if (!animate || silent || busy) null else {
        val breath = rememberInfiniteTransition(label = "breath")
        key(talk.phase) { breath.animateFloat(BREATH_LOW, 1f, infiniteRepeatable(tween(if (talk.phase == VoicePhase.Speaking) SPEAK_MS else BREATH_MS, easing = BREATH), RepeatMode.Reverse), label = "scale") }
    }
    Box(modifier.size(size).clearAndSetSemantics { }, contentAlignment = Alignment.Center) {
        Box(Modifier.fillMaxSize().graphicsLayer { val by = scale?.value ?: 1f; scaleX = by; scaleY = by }.background(if (silent) colors.surfaceContainer else colors.secondaryContainer, CircleShape))
        if (busy) {
            if (animate) CircularProgressIndicator(Modifier.fillMaxSize().padding(Space.s1), strokeWidth = 2.dp) else Box(Modifier.fillMaxSize().padding(Space.s1).border(2.dp, colors.primary, CircleShape))
        }
        Icon(
            when { silent -> AppIcons.MicOff; talk.phase == VoicePhase.Listening || talk.phase == VoicePhase.Connecting -> AppIcons.Mic; else -> AppIcons.Talk }, null,
            Modifier.size(size / 4), tint = if (silent) colors.onSurfaceVariant else colors.onSecondaryContainer,
        )
    }
}
private const val BREATH_LOW = 0.86f
private const val BREATH_MS = 1_600
private const val SPEAK_MS = 550
private val BREATH = CubicBezierEasing(0.42f, 0f, 0.58f, 1f)

private fun stateText(talk: VoiceState): Int = when {
    talk.over -> R.string.ichat_v_over
    talk.held -> R.string.call_held
    talk.phase == VoicePhase.Speaking -> R.string.call_speaking
    talk.muted -> R.string.call_muted
    talk.phase == VoicePhase.Connecting -> R.string.call_connecting
    talk.phase == VoicePhase.Thinking -> R.string.call_working
    else -> R.string.call_listening
}

/** The way out has a line of its own and never moves. What cannot be done right now is pale, so nothing jumps under the finger. */
@Composable
private fun Controls(talk: VoiceState, actions: TalkActions) {
    val haptics = rememberHaptics()
    Column(Modifier.widthIn(max = CONTROLS).fillMaxWidth().padding(top = Space.s3, bottom = Space.s4).testTag("talk-controls"), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
        val whole = Modifier.fillMaxWidth().heightIn(min = BUTTON)
        when {
            talk.over -> SecondaryButton(actions.end, whole.testTag("talk-end")) { Text(stringResource(R.string.action_close)) }
            talk.held -> SecondaryButton(actions.takeBack, whole.testTag("talk-take-back")) { Text(stringResource(R.string.ichat_v_continue)) }
            else -> Halves(
                { SecondaryButton({ actions.mute(!talk.muted) }, it.testTag("talk-mute")) { Named(if (talk.muted) AppIcons.MicOff else AppIcons.Mic, stringResource(if (talk.muted) R.string.call_unmute else R.string.call_mute)) } },
                { SecondaryButton(actions.interrupt, it.testTag("talk-interrupt"), enabled = talk.phase == VoicePhase.Speaking) { Named(AppIcons.StopFilled, stringResource(R.string.ichat_v_interrupt)) } },
            )
        }
        if (talk.over) PrimaryButton(actions.again, whole.testTag("talk-again")) { Text(stringResource(R.string.ichat_v_continue)) }
        else PrimaryButton({ haptics.reject(); actions.end() }, whole.testTag("talk-end")) { Text(stringResource(R.string.ichat_v_end)) }
    }
}

// ---- Words ----

/** An answer that failed, in the words it has in the conversation. */
@Composable
private fun troubleText(error: MessageError): String = endingText(Message(id = "", status = "failed", error = error)).orEmpty()

@Composable
internal fun endText(end: VoiceEnd): String = when (end) {
    VoiceEnd.Lost -> stringResource(R.string.ichat_v_end_lost)
    VoiceEnd.SignedOut -> stringResource(R.string.ichat_v_end_signed_out)
    VoiceEnd.NotSetUp -> stringResource(R.string.ichat_v_end_not_set_up)
    VoiceEnd.Unreachable -> stringResource(R.string.ichat_v_end_unreachable)
    VoiceEnd.SwitchedOff -> stringResource(R.string.ichat_v_end_off)
    VoiceEnd.Busy -> stringResource(R.string.ichat_v_end_busy)
    VoiceEnd.Refused -> stringResource(R.string.ichat_v_end_refused)
    VoiceEnd.Call -> stringResource(R.string.ichat_v_end_call)
    VoiceEnd.Away -> stringResource(R.string.ichat_v_end_away)
    is VoiceEnd.NotMade -> stringResource(R.string.ichat_v_end_not_made, errorText(end.error))
    is VoiceEnd.Failed -> troubleText(end.error)
}
