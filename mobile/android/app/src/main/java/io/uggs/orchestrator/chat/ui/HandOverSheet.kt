package io.uggs.orchestrator.chat.ui

import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.ChatDocument
import io.uggs.orchestrator.chat.data.ChatRepository
import io.uggs.orchestrator.chat.data.Recipient
import io.uggs.orchestrator.chat.data.Takers
import io.uggs.orchestrator.chat.data.handOver
import io.uggs.orchestrator.chat.data.takers
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.Idempotency
import io.uggs.orchestrator.ui.components.AppField
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.FormSheet
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.PrimaryButton
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.SelectField
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Who can take a document, and the one click that gives it away. It runs in the session's [scope]: closing the sheet does not take it back. */
@Stable
internal class HandOver(private val chat: ChatRepository, private val scope: CoroutineScope, private val conversation: String, private val document: ChatDocument) {
    var takers by mutableStateOf<Takers?>(null); private set
    var unread by mutableStateOf<AppError?>(null); private set
    var sending by mutableStateOf(false); private set
    /** Why it was not handed over: the server's refusal, or what the card says. */
    var refused by mutableStateOf<AppError?>(null); private set
    var failed by mutableStateOf<String?>(null); private set
    /** A send that may or may not have arrived: the same choice goes again under the same id. */
    private var click: Pair<List<Any>, String>? = null

    suspend fun load() {
        unread = null
        when (val answer = chat.api.takers()) { is ApiResult.Ok -> takers = answer.value; is ApiResult.Err -> unread = answer.error }
    }
    fun give(to: Recipient, task: String, onDone: () -> Unit) {
        if (sending) return
        val choice = listOf(to, task)
        val id = (click?.takeIf { it.first == choice } ?: (choice to Idempotency.newKey()).also { click = it }).second
        sending = true; refused = null; failed = null
        scope.launch {
            when (val card = chat.api.handOver(document.id, document.version, id, task, to)) {
                is ApiResult.Err -> refused = card.error
                // This card is closed for good: another tap is another try.
                is ApiResult.Ok -> if (card.value.state == "failed") { click = null; failed = card.value.result.orEmpty() } else { withContext(Dispatchers.Main) { onDone() }; if (conversation.isNotBlank()) chat.load(conversation) }
            }
            sending = false
        }
    }
}

/** Gives a document to an agent: who, and what should happen with it. The tap here is the approval; the card in the conversation shows what became of it. */
@Composable
internal fun HandOverSheet(session: SessionGraph, conversation: String, document: ChatDocument, say: (String) -> Unit, onDismiss: () -> Unit) {
    val form = remember(document.id, document.version) { HandOver(session.chat, session.scope, conversation, document) }
    LaunchedEffect(form) { form.load() }
    val words = LocalResources.current
    val suggestion = stringResource(R.string.ichat_f_give_task)
    var task by rememberSaveable { mutableStateOf(suggestion) }
    // An agent's id; [NEW] starts one.
    var who by rememberSaveable { mutableStateOf<String?>(null) }
    var hostId by rememberSaveable { mutableStateOf<Long?>(null) }
    var picked by rememberSaveable { mutableStateOf<String?>(null) }
    var directory by rememberSaveable { mutableStateOf("") }
    val agents = form.takers?.agents.orEmpty()
    val hosts = form.takers?.hosts.orEmpty()
    val choices = agents.map { it.id } + if (hosts.isEmpty()) emptyList() else listOf(NEW)
    val chosen = who?.takeIf { it in choices } ?: NEW.takeIf { agents.isEmpty() && hosts.isNotEmpty() }
    val host = hosts.firstOrNull { it.id == hostId } ?: hosts.firstOrNull()
    val engine = picked?.takeIf { it in host?.engines.orEmpty() } ?: host?.engines?.firstOrNull()
    val relative = directory.isNotBlank() && !directory.trim().startsWith("/")
    val to = when {
        chosen == null || relative -> null
        chosen != NEW -> Recipient.Running(chosen)
        host != null && engine != null -> Recipient.New(host.id, engine, document.title.take(120).ifBlank { suggestion.take(120) }, (directory.trim().ifEmpty { host.directory })?.takeIf { it.isNotBlank() })
        else -> null
    }
    val starts = stringResource(R.string.ichat_f_give_new)
    val name: (String) -> String = { id -> if (id == NEW) starts else agents.firstOrNull { it.id == id }?.name.orEmpty() }

    FormSheet(
        stringResource(R.string.ichat_f_give), onDismiss, Modifier.testTag("sheet-give"),
        footer = if (choices.isEmpty()) null else ({
            SecondaryButton(onDismiss) { Text(stringResource(R.string.action_cancel)) }
            PrimaryButton({
                val target = to ?: return@PrimaryButton
                val done = if (target is Recipient.New) words.getString(R.string.ichat_f_given_new) else words.getString(R.string.ichat_f_given, name(chosen.orEmpty()))
                form.give(target, task.trim()) { say(done); onDismiss() }
            }, Modifier.testTag("give-confirm"), enabled = to != null && task.isNotBlank() && !form.sending) {
                if (form.sending) CircularProgressIndicator(Modifier.padding(end = Space.s2).size(Size.IconInline), strokeWidth = 2.dp)
                Text(stringResource(if (chosen == NEW) R.string.start_confirm else R.string.ichat_f_give_confirm))
            }
        }),
    ) {
        val muted = MaterialTheme.colorScheme.onSurfaceVariant
        val unread = form.unread
        when {
            unread != null -> InlineError(stringResource(R.string.ichat_f_give_failed, errorText(unread)), onRetry = { session.scope.launch { form.load() } })
            form.takers == null -> CircularProgressIndicator(Modifier.size(Size.Icon), strokeWidth = 2.dp)
            choices.isEmpty() -> Text(stringResource(R.string.ichat_f_give_nobody), style = MaterialTheme.typography.bodyMedium, color = muted)
            else -> {
                SelectField(
                    stringResource(R.string.ichat_f_give_who), choices, chosen, { name(it) }, { who = it }, Modifier.testTag("give-who"), enabled = !form.sending, optionTag = { "give-to-$it" },
                    leading = { id -> agents.firstOrNull { it.id == id }?.let { EngineLogo(Engine.of(it.engine), size = Size.IconSmall, tint = MaterialTheme.colorScheme.onSurface) } ?: Icon(AppIcons.Add, null, Modifier.size(Size.IconSmall)) },
                    note = { id -> agents.firstOrNull { it.id == id }?.let { listOfNotNull(it.host, it.task).filter(String::isNotBlank).joinToString(" · ") }?.ifEmpty { null } },
                )
                if (chosen == NEW && host != null) {
                    SelectField(stringResource(R.string.start_host), hosts, host, { it.name }, { hostId = it.id; directory = "" }, Modifier.testTag("give-host"), enabled = !form.sending)
                    SelectField(stringResource(R.string.start_engine), host.engines, engine, { Engine.of(it).label.ifEmpty { it } }, { picked = it }, Modifier.testTag("give-engine"), enabled = !form.sending)
                    AppField(directory, { directory = it.take(1024) }, stringResource(R.string.start_folder), Modifier.testTag("give-folder"), placeholder = host.directory, enabled = !form.sending, singleLine = true,
                        error = if (relative) stringResource(R.string.start_folder_not_absolute) else null, textStyle = MaterialTheme.typography.bodyLarge.monospace)
                }
                AppField(task, { task = it }, stringResource(R.string.ichat_f_give_what), Modifier.testTag("give-task"), hint = stringResource(R.string.ichat_f_give_goes, document.title, document.version), enabled = !form.sending, minLines = 2, maxLines = 8)
                form.refused?.let { InlineError(stringResource(R.string.ichat_f_give_refused, errorText(it))) }
                form.failed?.let { InlineError(it.ifBlank { stringResource(R.string.ichat_card_failed) }) }
            }
        }
    }
}
private const val NEW = "new"
