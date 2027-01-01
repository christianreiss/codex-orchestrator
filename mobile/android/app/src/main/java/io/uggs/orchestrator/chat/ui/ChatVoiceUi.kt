package io.uggs.orchestrator.chat.ui

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.keepScreenOn
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.ChatDrafts
import io.uggs.orchestrator.chat.data.ChatVoice
import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.chat.data.find
import io.uggs.orchestrator.chat.voice.TalkActions
import io.uggs.orchestrator.chat.voice.TalkOrder
import io.uggs.orchestrator.chat.voice.TalkView
import io.uggs.orchestrator.chat.voice.VoiceController
import io.uggs.orchestrator.chat.voice.VoiceMode
import io.uggs.orchestrator.chat.voice.VoicePhase
import io.uggs.orchestrator.chat.voice.VoiceState
import io.uggs.orchestrator.chat.voice.endText
import io.uggs.orchestrator.chat.voice.knownBefore
import io.uggs.orchestrator.data.RefreshReason
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.theme.Size
import kotlinx.coroutines.delay

/** What the microphone in the field is doing. */
internal enum class Dictation(@param:StringRes val hint: Int) {
    Starting(R.string.ichat_v_dictate_starting), Listening(R.string.ichat_v_dictate_listening), Finishing(R.string.ichat_v_dictate_finishing)
}

/** Speaking as the page sees it: what the field offers, what is being read out, and the talk view above everything. */
internal interface ChatVoiceUi {
    /** Starts the dictation into the field, or ends the one that runs. */
    val dictate: (() -> Unit)?
    /** Null while nobody dictates here. */
    val dictation: Dictation?
    val talk: (() -> Unit)?
    /** The answer that is being read out. */
    val reading: String?
    fun readAloud(message: Message)
    @Composable fun Overlay(actions: ChatActions)
}

@Composable
internal fun rememberChatVoice(session: SessionGraph, ui: ChatUi, vm: ChatViewModel, navigator: AppNavigator, project: String?, say: (String) -> Unit): ChatVoiceUi {
    val context = LocalContext.current
    val activity = LocalActivity.current
    val resources = LocalResources.current
    val focus = LocalFocusManager.current
    val voice = remember { OrchestratorApp.from(context).graph.voice }
    val hears = remember { context.packageManager.hasSystemFeature(PackageManager.FEATURE_MICROPHONE) }
    val running by voice.state.collectAsState()
    /** What waits for the microphone permission; a turned device must not forget it. */
    var asked by rememberSaveable { mutableStateOf<VoiceMode?>(null) }
    var refused by rememberSaveable { mutableStateOf(false) }
    var setup by rememberSaveable { mutableStateOf(false) }
    /** The conversation the talk made here, while its own page slides in over this one. */
    var moved by remember { mutableStateOf<String?>(null) }

    val server = ui.server?.voice ?: ChatVoice()
    val here = running?.takeIf { it.conversation == vm.id }
    val dictating = here?.takeIf { it.mode == VoiceMode.Dictate && !it.over }
    val talking = running?.takeIf { it.mode == VoiceMode.Talk && (it.conversation == (vm.id ?: moved) || (vm.id == null && (it.conversation == null || it.fresh))) }

    // These run later, also from a row that was drawn long ago: they ask for what is true then.
    fun start(mode: VoiceMode) {
        val now = vm.ui.value
        if (mode == VoiceMode.Dictate) return voice.dictate(vm.id, session.chatDrafts.current(vm.id ?: ChatDrafts.NEW).text, now.server?.limits?.textChars ?: Int.MAX_VALUE, vm::setText)
        val selection = now.selection ?: return
        focus.clearFocus()
        voice.talk(TalkOrder(
            vm.id, selection, now.webSearch && now.server?.engine(selection.engine)?.webSearch == true, session.chatPrefs.voice.value,
            project, now.temporary, now.fleetAdmin, knownBefore(now.thread?.messages.orEmpty()), now.memoryOff,
        ))
    }
    fun ready() = (vm.ui.value.server?.voice?.ready == true).also { if (!it) setup = true }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val mode = asked
        asked = null
        when {
            granted -> mode?.let(::start)
            activity != null && ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.RECORD_AUDIO) -> say(resources.getString(R.string.ichat_v_microphone_refused))
            // Android does not ask a second time: only its settings can change it.
            else -> refused = true
        }
    }
    fun begin(mode: VoiceMode) {
        if (!ready()) return
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) return start(mode)
        asked = mode
        permission.launch(Manifest.permission.RECORD_AUDIO)
    }

    PageOfVoice(voice, vm.id, activity)
    // Whoever types or sends meanwhile takes the field over: the next words heard would write back what stood there before.
    LaunchedEffect(ui.draft.text) {
        val now = voice.state.value?.takeIf { it.mode == VoiceMode.Dictate && !it.over && it.conversation == vm.id } ?: return@LaunchedEffect
        if (session.chatDrafts.current(vm.id ?: ChatDrafts.NEW).text != now.written) voice.stop()
    }
    val made = running?.takeIf { vm.id == null && it.mode == VoiceMode.Talk && it.fresh }?.conversation
    LaunchedEffect(made) {
        if (made == null) return@LaunchedEffect
        moved = made
        // They belonged to the conversation that has just begun, not to the next one.
        vm.setTemporary(false)
        vm.setFleetAdmin(false)
        vm.setMemoryOff(false)
        navigator.openChatConversation(made)
    }
    // A talk shows its end itself; for the others there is one sentence, and nothing to come back to.
    val ended = here?.takeIf { it.mode != VoiceMode.Talk }?.end?.let { endText(it) }
    LaunchedEffect(ended) { if (ended != null) { voice.stop(); say(ended) } }

    val offered = server.offered
    return object : ChatVoiceUi {
        override val dictate: (() -> Unit)? = if (!offered || !hears) null else { -> if (dictating != null) voice.finish() else begin(VoiceMode.Dictate) }
        override val dictation = dictating?.let { if (it.finishing) Dictation.Finishing else if (it.phase == VoicePhase.Connecting) Dictation.Starting else Dictation.Listening }
        override val talk: (() -> Unit)? = if (!offered || !hears || !ui.canWrite) null else { -> begin(VoiceMode.Talk) }
        override val reading = here?.takeIf { it.mode == VoiceMode.Read && !it.over }?.message
        override fun readAloud(message: Message) {
            val now = voice.state.value
            if (now?.mode == VoiceMode.Read && !now.over && now.message == message.id) return voice.stop()
            if (vm.id != null && ready()) voice.read(vm.id, message.id, session.chatPrefs.voice.value)
        }
        @Composable override fun Overlay(actions: ChatActions) {
            // Nobody touches the screen while speaking or listening, so it would go dark in the middle of a sentence.
            if (running?.over == false) Spacer(Modifier.keepScreenOn())
            if (setup) SetupDialog(session, server, { setup = false; navigator.openChatSettings() }) { setup = false }
            if (refused) MicrophoneDialog(context) { refused = false }
            if (talking != null) TalkView(
                talking, ui.server?.engines?.find(ui.selection), ui.thread?.messages.orEmpty(), RowContext(deciding = ui.deciding, undecided = ui.undecided), actions,
                TalkActions(voice::mute, voice::interrupt, voice::takeBack, voice::again, voice::stop),
            )
        }
    }
}

/** Tells the voice which page is on the screen. A device that is only turned leaves nothing. */
@Composable
private fun PageOfVoice(voice: VoiceController, conversation: String?, activity: Activity?) {
    val host by rememberUpdatedState(activity)
    LaunchedEffect(conversation) { voice.entered(conversation) }
    DisposableEffect(conversation) { onDispose { if (host?.isChangingConfigurations != true) voice.left(conversation) } }
}

/** The microphone in the field: lit while it hears, and out with a tap. */
@Composable
internal fun DictateButton(dictation: Dictation?, onClick: () -> Unit) {
    val hint = dictation?.let { stringResource(it.hint) }
    val on = dictation != null
    IconButton(onClick, Modifier.size(Size.TouchMin).testTag("chat-dictate").semantics { if (hint != null) stateDescription = hint }, enabled = dictation != Dictation.Finishing) {
        Box(Modifier.size(36.dp).then(if (on) Modifier.background(MaterialTheme.colorScheme.secondaryContainer, CircleShape) else Modifier), contentAlignment = Alignment.Center) {
            Icon(AppIcons.Mic, stringResource(if (on) R.string.ichat_v_dictate_stop else R.string.ichat_dictate), Modifier.size(20.dp), tint = if (on) MaterialTheme.colorScheme.onSecondaryContainer else MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** The first use of speaking: what it needs, how far that is, and where it is started. It goes by itself once the voice is there. */
@Composable
private fun SetupDialog(session: SessionGraph, voice: ChatVoice, onSettings: () -> Unit, onDismiss: () -> Unit) {
    // A download sends no events.
    LaunchedEffect(Unit) { while (true) { session.chat.refreshStatus(RefreshReason.Action); delay(LOOK_AGAIN_MS) } }
    LaunchedEffect(voice.ready) { if (voice.ready) onDismiss() }
    val done = if (voice.bytes > 0) (voice.done * 100 / voice.bytes).toInt().coerceIn(0, 100) else 0
    ConfirmDialog(
        stringResource(R.string.ichat_v_setup_title), if (voice.state == "downloading") stringResource(R.string.ichat_v_setup_loading, done) else stringResource(R.string.ichat_v_setup_body),
        stringResource(R.string.ichat_v_setup_open), onSettings, onDismiss,
    )
}
private const val LOOK_AGAIN_MS = 2_000L

@Composable
private fun MicrophoneDialog(context: Context, onDismiss: () -> Unit) = ConfirmDialog(
    stringResource(R.string.call_microphone_title), stringResource(R.string.ichat_v_microphone_blocked), stringResource(R.string.call_microphone_allow),
    { onDismiss(); context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))) }, onDismiss,
)
