package io.uggs.orchestrator.chat.ui

import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.ui.components.AppField
import io.uggs.orchestrator.ui.components.FormSheet
import io.uggs.orchestrator.ui.components.Notice
import io.uggs.orchestrator.ui.components.PrimaryButton
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** What somebody else wrote in the same place meanwhile. */
@Immutable
internal data class Theirs(val text: String, val version: String)

/** A text on its way: instructions, or something to remember. */
@Immutable
internal data class Writing(
    val text: String,
    /** What stood there when it was begun. */
    val began: String = text,
    /** Which entry it changes; null for a new one, or where there is only one. */
    val of: String? = null,
    /** The state it was begun on, where the server tells states apart. */
    val version: String = "",
    val open: Boolean = true,
    val saving: Boolean = false,
    val error: AppError? = null,
    val theirs: Theirs? = null,
) {
    val changed: Boolean get() = text != began

    /** The same text, now that [now] is known to stand there: an untouched one follows, a changed one asks. */
    fun against(now: Theirs): Writing = when {
        saving -> this
        version == now.version -> copy(theirs = null)
        !changed || text == now.text -> copy(text = now.text, began = now.text, version = now.version, theirs = null)
        else -> copy(theirs = now)
    }
}

/**
 * The text of one sheet. Swiping the sheet away keeps what was typed until the page is left, Cancel drops it. [store] sends
 * it and answers with what is left to do: null, or the text with the reason.
 */
internal class Writer(private val scope: CoroutineScope, private val store: suspend (Writing) -> Writing?) {
    private val state = MutableStateFlow<Writing?>(null)
    val writing: StateFlow<Writing?> = state.asStateFlow()

    fun open(text: String, of: String? = null, version: String = "") = state.update { held ->
        if (held != null && held.of == of && (held.changed || held.saving)) held.copy(open = true) else Writing(text, of = of, version = version)
    }
    fun set(text: String) = change { it.copy(text = text, error = null) }
    fun change(change: (Writing) -> Writing) = state.update { it?.let(change) }
    fun close() = state.update { it?.takeIf { held -> held.changed || held.saving }?.copy(open = false) }
    fun drop() { state.value = null }

    fun save() {
        val now = state.value?.takeIf { !it.saving } ?: return
        state.value = now.copy(saving = true, error = null)
        scope.launch {
            val left = store(now)
            state.update { held -> left?.copy(open = held?.open ?: true, saving = false) }
        }
    }
    /** Mine counts, whatever stands there now. */
    fun insist() { change { it.copy(version = it.theirs?.version ?: it.version, theirs = null) }; save() }
}

/** The sheet of a [Writer]. [notice] stands above the field; [blank] says whether nothing is a text too. */
@Composable
internal fun WritingSheet(writer: Writer, title: String, label: String, most: Int, tag: String, blank: Boolean, hint: String? = null, minLines: Int = 6, notice: (@Composable (Writing) -> Unit)? = null) {
    val held by writer.writing.collectAsState()
    val now = held?.takeIf { it.open } ?: return
    // Never cut: a text from elsewhere may be longer than what may be written here.
    val long = now.text.length > most
    FormSheet(title, writer::close, Modifier.testTag(tag), footer = {
        SecondaryButton(writer::drop, enabled = !now.saving) { Text(stringResource(R.string.action_cancel)) }
        SaveButton(stringResource(R.string.ichat_save), now.saving, now.changed && now.theirs == null && !long && (blank || now.text.isNotBlank()), "$tag-save", writer::save)
    }) {
        if (notice != null) notice(now)
        AppField(
            now.text, writer::set, label, Modifier.fillMaxWidth().testTag("$tag-field"), hint = hint, error = if (long) stringResource(R.string.ichat_p_too_long, most) else null,
            enabled = !now.saving, minLines = minLines, maxLines = 14, keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
        )
        now.error?.let { Refusal(stringResource(R.string.ichat_not_saved, errorText(it)), "$tag-error") }
    }
}

/** The one filled button of a form, which shows that it is at work. */
@Composable
internal fun SaveButton(label: String, busy: Boolean, enabled: Boolean, tag: String, onClick: () -> Unit) = PrimaryButton(onClick, Modifier.testTag(tag), enabled = enabled && !busy) {
    if (busy) CircularProgressIndicator(Modifier.padding(end = Space.s2).size(Size.IconInline), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onSurfaceVariant)
    Text(label)
}

/** Why something was not done, where it was asked for. */
@Composable
internal fun Refusal(text: String, tag: String, modifier: Modifier = Modifier) =
    Text(text, modifier.testTag(tag).semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)

/** The instructions have changed while they were being written: what stands there now, and the two ways on. */
@Composable
internal fun ChangedMeanwhile(theirs: Theirs, onTake: () -> Unit, onInsist: () -> Unit) = Column(Modifier.testTag("writing-changed"), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
    Notice(stringResource(R.string.ichat_p_changed_title), StatusTone.Warning, text = stringResource(R.string.ichat_p_changed_now)) {
        SecondaryButton(onTake, Modifier.testTag("writing-take")) { Text(stringResource(R.string.ichat_p_changed_take)) }
        SecondaryButton(onInsist, Modifier.testTag("writing-insist")) { Text(stringResource(R.string.ichat_p_changed_insist)) }
    }
    // It may be long; the own text stays within reach below it.
    Text(
        theirs.text.ifBlank { stringResource(R.string.ichat_p_changed_empty) },
        Modifier.fillMaxWidth().heightIn(max = 200.dp).border(1.dp, MaterialTheme.colorScheme.outlineVariant, AppShape.Control).verticalScroll(rememberScrollState()).padding(Space.s3).testTag("writing-theirs"),
        style = MaterialTheme.typography.bodyMedium,
    )
}
