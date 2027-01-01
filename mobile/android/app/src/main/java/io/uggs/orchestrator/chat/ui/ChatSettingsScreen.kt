package io.uggs.orchestrator.chat.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import io.uggs.orchestrator.R
import io.uggs.orchestrator.chat.data.ChatMemory
import io.uggs.orchestrator.chat.data.ChatPrefs
import io.uggs.orchestrator.chat.data.ChatRecap
import io.uggs.orchestrator.chat.data.ChatSettings
import io.uggs.orchestrator.chat.data.ChatVoice
import io.uggs.orchestrator.chat.data.resolveSelection
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.ErrorState
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.SelectField
import io.uggs.orchestrator.ui.components.SkeletonList
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Space
import java.text.NumberFormat

/** The chat's settings: instructions, memory, the first model and the voice. What only a browser or an administrator needs stays in the console. */
@Composable
internal fun ChatSettingsScreen(vm: ChatSettingsViewModel, onOpen: (String) -> Unit, onList: (() -> Unit)?) {
    val ui by vm.ui.collectAsState()
    val status by vm.status.collectAsState()
    val voice by vm.voice.collectAsState()
    var allMemories by rememberSaveable { mutableStateOf(false) }
    var allRecaps by rememberSaveable { mutableStateOf(false) }
    var dropping by remember { mutableStateOf<ChatRecap?>(null) }
    var forgetting by remember { mutableStateOf<ChatMemory?>(null) }
    var choosing by rememberSaveable { mutableStateOf(false) }
    val settings = ui.settings
    val memories = ui.memories
    val engines = status.data?.engines.orEmpty()
    val selection = status.data?.let { resolveSelection(it, settings?.selection) }
    AppScaffold(stringResource(R.string.ichat_settings), Modifier.testTag("screen-chat-settings"), leading = listButton(onList), contentMaxWidth = MaxWidth.Form) { padding ->
        when {
            (settings == null || memories == null) && ui.error != null -> ErrorState(stringResource(R.string.ichat_p_settings_failed), body = ui.error?.let { errorText(it) }, onRetry = vm::refresh)
            settings == null || memories == null -> SkeletonList(count = 5)
            else -> LazyColumn(Modifier.fillMaxSize().testTag("chat-settings-page"), contentPadding = PaddingValues(bottom = padding.calculateBottomPadding() + Space.s6)) {
                if (ui.error != null) item("error") { Column(Modifier.placeWidth()) { InlineError(stringResource(R.string.ichat_p_settings_failed), onRetry = vm::refresh) } }
                item("instructions") { OwnInstructions(vm, settings) }
                item("memory-title") {
                    PlacePart(stringResource(R.string.ichat_p_memory_about_you), action = { SecondaryButton({ vm.memory.open("") }, Modifier.testTag("memory-add")) { Text(stringResource(R.string.ichat_add)) } }) {
                        PlaceSwitch(stringResource(R.string.ichat_p_memory_use), stringResource(if (settings.memoryEnabled) R.string.ichat_p_memory_on else R.string.ichat_p_memory_off), settings.memoryEnabled, "memory-switch", onChange = vm::setMemory)
                        ProblemOf(ui.problem, "memory")
                        if (memories.isEmpty()) PlaceNote(stringResource(R.string.ichat_p_memory_none))
                    }
                }
                memoryRows(memories, allMemories, { allMemories = it }, { vm.memory.open(it.text, of = it.id) }, { forgetting = it })
                settings.recapsEnabled?.let { on ->
                    item("recaps-title") {
                        PlacePart(stringResource(R.string.ichat_p_recaps)) {
                            PlaceSwitch(stringResource(R.string.ichat_p_recaps_use), stringResource(if (settings.memoryEnabled) R.string.ichat_p_recaps_hint else R.string.ichat_p_recaps_needs), on && settings.memoryEnabled, "recaps-switch", enabled = settings.memoryEnabled, onChange = vm::setRecaps)
                            ProblemOf(ui.problem, "recaps")
                            if (ui.recaps?.isEmpty() == true) PlaceNote(stringResource(R.string.ichat_p_memory_none))
                        }
                    }
                    recapRows(ui.recaps.orEmpty(), allRecaps, { allRecaps = it }, { onOpen(it.conversationId) }, { dropping = it })
                }
                if (selection != null) item("model") {
                    PlacePart(stringResource(R.string.ichat_p_model_first)) {
                        PickField(stringResource(R.string.ichat_model), modelWords(engines, selection), "settings-model") { choosing = true }
                        ProblemOf(ui.problem, "model")
                    }
                }
                status.data?.voice?.takeIf { it.offered }?.let { server ->
                    item("voice") {
                        PlacePart(stringResource(R.string.ichat_p_voice), Modifier.testTag("settings-voice")) {
                            Column(verticalArrangement = Arrangement.spacedBy(Space.s4)) {
                                if (!server.ready) VoiceDownload(server, ui, vm::prepareVoice)
                                VoiceChoice(server.voices, voice, vm::setVoice)
                            }
                        }
                    }
                }
            }
        }
    }
    WritingSheet(vm.instructions, stringResource(R.string.ichat_p_own_instructions), stringResource(R.string.ichat_p_own_instructions_label), OWN_INSTRUCTIONS, "instructions-sheet", blank = true)
    MemorySheet(vm.memory)
    forgetting?.let { memory -> ForgetDialog(memory, { vm.forget(memory) }) { forgetting = null } }
    dropping?.let { recap -> DropRecapDialog(recap, { vm.forget(recap) }) { dropping = null } }
    if (choosing) ModelSheet(engines, selection, vm::setModel, { choosing = false }, stringResource(R.string.ichat_p_model_first))
}

@Composable
private fun OwnInstructions(vm: ChatSettingsViewModel, settings: ChatSettings) {
    val writing by vm.instructions.writing.collectAsState()
    val unsaved = writing?.let { !it.open && it.changed } == true
    PlacePart(stringResource(R.string.ichat_p_own_instructions), action = {
        SecondaryButton({ vm.instructions.open(settings.instructions) }, Modifier.testTag("own-instructions-edit")) { Text(stringResource(if (unsaved) R.string.action_continue else R.string.ichat_edit)) }
    }) {
        if (unsaved) PlaceNote(stringResource(R.string.ichat_p_unsaved))
        if (settings.instructions.isBlank()) PlaceNote(stringResource(R.string.ichat_p_own_instructions_none))
        else Text(settings.instructions, Modifier.testTag("own-instructions"), style = MaterialTheme.typography.bodyMedium, maxLines = 6, overflow = TextOverflow.Ellipsis)
    }
}

/** Which voice speaks and reads out, and how fast. It is this device's choice, like in a browser. */
@Composable
private fun VoiceChoice(voices: List<String>, chosen: ChatPrefs.Voice, onChoose: (ChatPrefs.Voice) -> Unit) {
    val number = remember { NumberFormat.getNumberInstance() }
    val name = @Composable { place: Modifier ->
        SelectField(stringResource(R.string.ichat_p_voice_name), voices, chosen.name.takeIf { it in voices }, { voiceName(it) }, { onChoose(chosen.copy(name = it)) }, place.testTag("voice-name"), optionTag = { "voice:$it" })
    }
    val speed = @Composable { place: Modifier ->
        // A speed that is not on offer, from an older version, still shows.
        SelectField(stringResource(R.string.ichat_p_voice_speed), (SPEEDS + chosen.speed).distinct().sorted(), chosen.speed, { number.format(it) + "×" }, { onChoose(chosen.copy(speed = it)) }, place.testTag("voice-speed"), optionTag = { "speed:$it" })
    }
    if (Layout.largeText) Column(verticalArrangement = Arrangement.spacedBy(Space.s4)) { if (voices.isNotEmpty()) name(Modifier); speed(Modifier) }
    else Row(horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
        if (voices.isNotEmpty()) Column(Modifier.weight(1f)) { name(Modifier) }
        Column(Modifier.weight(1f)) { speed(Modifier) }
    }
}

/** F1 to F5 are female voices, M1 to M5 male ones; a kind this app does not know keeps its name. */
@Composable
private fun voiceName(id: String): String = when {
    id.matches(Regex("F\\d+")) -> stringResource(R.string.ichat_p_voice_female, id.drop(1))
    id.matches(Regex("M\\d+")) -> stringResource(R.string.ichat_p_voice_male, id.drop(1))
    else -> id
}

/** Speaking needs models that are not part of Iris: whose they are, how large, and how far their download is. */
@Composable
private fun VoiceDownload(voice: ChatVoice, ui: SettingsUi, onStart: () -> Unit) = Column(Modifier.fillMaxWidth().testTag("voice-download"), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Text(stringResource(R.string.ichat_p_voice_setup), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
    PlaceNote(stringResource(R.string.ichat_p_voice_setup_body))
    Column { VOICE_MODELS.forEach { Text(it, style = MaterialTheme.typography.bodySmall, color = muted) } }
    if (voice.state == ChatSettingsViewModel.DOWNLOADING) {
        LinearProgressIndicator(progress = { if (voice.bytes <= 0) 0f else (voice.done.toFloat() / voice.bytes).coerceIn(0f, 1f) }, modifier = Modifier.fillMaxWidth().padding(top = Space.s1).clearAndSetSemantics {})
        PlaceNote(stringResource(R.string.ichat_p_voice_progress, fileSize(voice.done), fileSize(voice.bytes)), Modifier.testTag("voice-progress"))
    } else {
        voice.error?.let { Refusal(stringResource(R.string.ichat_p_voice_failed, it), "voice-error") }
        SecondaryButton(onStart, Modifier.testTag("voice-prepare"), enabled = !ui.preparing) { Text(stringResource(if (voice.error == null) R.string.ichat_p_voice_start else R.string.ichat_try_again)) }
    }
    ProblemOf(ui.problem, "voice")
}

private const val OWN_INSTRUCTIONS = 8_000
private val SPEEDS = listOf(0.7, 0.8, 0.9, 1.0, 1.05, 1.1, 1.2, 1.3, 1.4, 1.5)
/** Names and licences, the same in every language. */
private val VOICE_MODELS = listOf("Parakeet TDT 0.6B v3 · NVIDIA · CC BY 4.0", "Supertonic 3 · Supertone · OpenRAIL-M", "Silero VAD · MIT")
