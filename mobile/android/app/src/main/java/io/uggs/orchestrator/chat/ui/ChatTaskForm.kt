package io.uggs.orchestrator.chat.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDefaults
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SelectableDates
import androidx.compose.material3.Text
import androidx.compose.material3.TimeInput
import androidx.compose.material3.TimePicker
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.chat.data.Project
import io.uggs.orchestrator.ui.components.AppField
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.FormSheet
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.PrimaryButton
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.Segment
import io.uggs.orchestrator.ui.components.SegmentedControl
import io.uggs.orchestrator.ui.components.SelectField
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/** A task, new or changed: what is sent and when. The server says which times that makes. */
@Composable
internal fun TaskSheet(form: TaskForm, vm: ChatTasksViewModel, projects: List<Project>) {
    val status by vm.status.collectAsState()
    val engines = status.data?.engines.orEmpty()
    var choosing by rememberSaveable { mutableStateOf(false) }
    val free = !form.saving
    val scroll = rememberScrollState()
    // The reason stands at the end of the form, which may be out of sight.
    LaunchedEffect(form.error, scroll.maxValue) { if (form.error != null) scroll.animateScrollTo(scroll.maxValue) }
    FormSheet(stringResource(if (form.id == null) R.string.ichat_p_task_new else R.string.ichat_p_task_edit), vm::close, Modifier.testTag("task-form"), scroll, footer = {
        SecondaryButton(vm::drop, Modifier.testTag("task-cancel"), enabled = free) { Text(stringResource(R.string.action_cancel)) }
        SaveButton(stringResource(if (form.id == null) R.string.ichat_p_task_create else R.string.ichat_save), form.saving, form.input(ZoneId.systemDefault()) != null, "task-save", vm::save)
    }) {
        AppField(form.name, { name -> vm.edit { it.copy(name = name.take(200)) } }, stringResource(R.string.ichat_rename_label), Modifier.fillMaxWidth().testTag("task-name"), singleLine = true, enabled = free, keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences))
        AppField(
            form.prompt, { prompt -> vm.edit { it.copy(prompt = prompt) } }, stringResource(R.string.ichat_p_task_prompt), Modifier.fillMaxWidth().testTag("task-prompt"), hint = stringResource(R.string.ichat_p_task_prompt_hint),
            error = if (form.prompt.length > TASK_CHARS) stringResource(R.string.ichat_p_too_long, TASK_CHARS) else null, minLines = 3, maxLines = 8, enabled = free, keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
        )
        When(form, free) { change -> vm.edit { it.copy(timing = change(it.timing)) } }
        if (projects.isNotEmpty()) SelectField(
            stringResource(R.string.ichat_p_project), listOf("") + projects.map { it.id }, form.project.orEmpty(), { id -> projects.firstOrNull { it.id == id }?.name ?: stringResource(R.string.ichat_move_nowhere) },
            { id -> vm.edit { it.copy(project = id.ifEmpty { null }) } }, Modifier.testTag("task-project"), enabled = free, optionTag = { "task-project:$it" },
        )
        if (engines.isNotEmpty()) Column {
            PickField(stringResource(R.string.ichat_model), form.selection?.let { modelWords(engines, it) } ?: stringResource(R.string.ichat_p_model_default), "task-model", enabled = free) { choosing = true }
            if (form.selection != null) QuietButton({ vm.edit { it.copy(selection = null) } }, Modifier.testTag("task-model-default"), enabled = free, flush = true) { Text(stringResource(R.string.ichat_p_model_use_default)) }
        }
        Column {
            PlaceSwitch(stringResource(R.string.ichat_web_search), stringResource(R.string.ichat_web_search_hint), form.webSearch || form.research, "task-web", enabled = free && !form.research) { on -> vm.edit { it.copy(webSearch = on) } }
            PlaceSwitch(stringResource(R.string.ichat_research), stringResource(R.string.ichat_research_hint), form.research, "task-research", enabled = free) { on -> vm.edit { it.copy(research = on) } }
            PlaceSwitch(stringResource(R.string.ichat_p_task_same), stringResource(R.string.ichat_p_task_same_hint), form.sameChat, "task-same", enabled = free) { on -> vm.edit { it.copy(sameChat = on) } }
            PlaceSwitch(stringResource(R.string.ichat_p_task_on), stringResource(R.string.ichat_p_task_on_hint), form.enabled, "task-enabled", enabled = free) { on -> vm.edit { it.copy(enabled = on) } }
        }
        form.error?.let { Refusal(stringResource(R.string.ichat_not_saved, errorText(it)), "task-error") }
    }
    if (choosing) ModelSheet(engines, form.selection, { selection -> vm.edit { it.copy(selection = selection) } }, { choosing = false })
}

/** How often, and at what time: only the fields the choice needs, then the times it makes. */
@Composable
private fun When(form: TaskForm, free: Boolean, onChange: ((TimingForm) -> TimingForm) -> Unit) {
    val timing = form.timing
    val number = KeyboardOptions(keyboardType = KeyboardType.Number)
    var picking by rememberSaveable { mutableStateOf("") }
    Column(verticalArrangement = Arrangement.spacedBy(Space.s4)) {
        SelectField(stringResource(R.string.ichat_p_repeat), Repeat.entries, timing.repeat, { stringResource(repeatName(it)) }, { repeat -> onChange { it.copy(repeat = repeat) } }, Modifier.testTag("task-repeat"), enabled = free, optionTag = { "repeat:$it" })
        when (timing.repeat) {
            Repeat.Weekly -> SelectField(stringResource(R.string.ichat_p_weekday), DayOfWeek.entries, timing.weekday, { dayName(it) }, { day -> onChange { it.copy(weekday = day) } }, Modifier.testTag("task-weekday"), enabled = free, optionTag = { "weekday:$it" })
            Repeat.Monthly -> AppField(
                timing.day, { day -> onChange { it.copy(day = day.filter(Char::isDigit).take(2)) } }, stringResource(R.string.ichat_p_month_day), Modifier.fillMaxWidth().testTag("task-day"), singleLine = true, enabled = free, keyboardOptions = number,
                hint = if ((dayOf(timing) ?: 0) > 28) stringResource(R.string.ichat_p_month_day_missing) else null, error = if (timing.day.isNotEmpty() && dayOf(timing) == null) stringResource(R.string.ichat_p_month_day_wrong) else null,
            )
            Repeat.Once -> PickField(stringResource(R.string.ichat_p_date), DateTimeFormatter.ofLocalizedDate(FormatStyle.FULL).format(timing.date), "task-date", enabled = free) { picking = "date" }
            Repeat.Interval -> Interval(timing, free, number, onChange)
            Repeat.Cron -> AppField(
                timing.cron, { cron -> onChange { it.copy(cron = cron.take(120)) } }, stringResource(R.string.ichat_p_cron), Modifier.fillMaxWidth().testTag("task-cron"), hint = stringResource(R.string.ichat_p_cron_hint), singleLine = true, enabled = free,
                textStyle = MaterialTheme.typography.bodyLarge.monospace, keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Ascii),
            )
            Repeat.Daily, Repeat.Weekdays -> Unit
        }
        if (timing.repeat != Repeat.Interval && timing.repeat != Repeat.Cron)
            PickField(stringResource(R.string.ichat_p_time), DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).format(timing.time), "task-time", enabled = free) { picking = "time" }
        Column(Modifier.testTag("task-preview").semantics { liveRegion = LiveRegionMode.Polite }, verticalArrangement = Arrangement.spacedBy(Space.half)) {
            val impossible = form.impossible
            if (form.timing(ZoneId.systemDefault()) != null) {
                if (impossible != null) Refusal(errorText(impossible), "task-impossible")
                else form.next?.takeIf { it.isNotEmpty() }?.let { next -> PlaceNote(stringResource(R.string.ichat_p_task_next, next.take(3).joinToString(" · ") { timeText(it) }), Modifier.testTag("task-next")) }
            }
            if (timing.repeat != Repeat.Once && form.zone != ZoneId.systemDefault().id) PlaceNote(stringResource(R.string.ichat_p_zone, form.zone))
        }
    }
    when (picking) {
        "date" -> DateDialog(timing.date, { date -> onChange { it.copy(date = date) } }) { picking = "" }
        "time" -> TimeDialog(timing.time, { time -> onChange { it.copy(time = time) } }) { picking = "" }
    }
}

/** A number and its unit. */
@Composable
private fun Interval(timing: TimingForm, free: Boolean, number: KeyboardOptions, onChange: ((TimingForm) -> TimingForm) -> Unit) {
    val every = @Composable { place: Modifier ->
        AppField(
            timing.every, { every -> onChange { it.copy(every = every.filter(Char::isDigit).take(6)) } }, stringResource(R.string.ichat_p_every), place.fillMaxWidth().testTag("task-every"), singleLine = true, enabled = free, keyboardOptions = number,
            error = if (timing.every.isNotEmpty() && minutesOf(timing) == null) stringResource(R.string.ichat_p_every_least, MIN_MINUTES.toInt()) else null,
        )
    }
    val unit = @Composable { place: Modifier ->
        SegmentedControl(listOf(Segment(stringResource(R.string.ichat_p_minutes), "every-minutes"), Segment(stringResource(R.string.ichat_p_hours), "every-hours")), if (timing.hours) 1 else 0, { at -> onChange { it.copy(hours = at == 1) } }, place, role = Role.RadioButton, enabled = free)
    }
    if (Layout.largeText) Column(verticalArrangement = Arrangement.spacedBy(Space.s3)) { every(Modifier); unit(Modifier) }
    else Row(horizontalArrangement = Arrangement.spacedBy(Space.s3), verticalAlignment = Alignment.Top) {
        Column(Modifier.weight(1f)) { every(Modifier) }
        // Beside the field, not beside its label.
        val label = with(LocalDensity.current) { MaterialTheme.typography.labelLarge.lineHeight.toDp() } + 6.dp
        Column(Modifier.weight(1.4f).padding(top = label)) { unit(Modifier) }
    }
}

private fun repeatName(repeat: Repeat): Int = when (repeat) {
    Repeat.Daily -> R.string.ichat_p_repeat_daily
    Repeat.Weekdays -> R.string.ichat_p_repeat_weekdays
    Repeat.Weekly -> R.string.ichat_p_repeat_weekly
    Repeat.Monthly -> R.string.ichat_p_repeat_monthly
    Repeat.Once -> R.string.ichat_p_repeat_once
    Repeat.Interval -> R.string.ichat_p_repeat_interval
    Repeat.Cron -> R.string.ichat_p_repeat_cron
}

/** The calendar speaks of days as midnights in UTC. */
@Composable
private fun DateDialog(date: LocalDate, onPick: (LocalDate) -> Unit, onDismiss: () -> Unit) {
    fun day(millis: Long) = Instant.ofEpochMilli(millis).atZone(ZoneOffset.UTC).toLocalDate()
    val state = rememberDatePickerState(date.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli(), selectableDates = object : SelectableDates {
        private val today = LocalDate.now()
        override fun isSelectableDate(utcTimeMillis: Long) = !day(utcTimeMillis).isBefore(today)
        override fun isSelectableYear(year: Int) = year >= today.year
    })
    val colors = DatePickerDefaults.colors(containerColor = MaterialTheme.colorScheme.surface)
    DatePickerDialog(
        onDismiss,
        confirmButton = { PrimaryButton({ state.selectedDateMillis?.let { onPick(day(it)) }; onDismiss() }, Modifier.testTag("date-pick"), enabled = state.selectedDateMillis != null) { Text(stringResource(R.string.ichat_p_pick)) } },
        dismissButton = { QuietButton(onDismiss, muted = true) { Text(stringResource(R.string.action_cancel)) } }, shape = AppShape.Panel, tonalElevation = 0.dp, colors = colors,
    ) {
        // On its side a phone has no height for a whole month.
        DatePicker(state, Modifier.verticalScroll(rememberScrollState()), colors = colors)
    }
}

@Composable
private fun TimeDialog(time: LocalTime, onPick: (LocalTime) -> Unit, onDismiss: () -> Unit) {
    val state = rememberTimePickerState(time.hour, time.minute)
    ConfirmDialog(stringResource(R.string.ichat_p_time), "", stringResource(R.string.ichat_p_pick), { onPick(LocalTime.of(state.hour, state.minute)); onDismiss() }, onDismiss, extra = {
        // The numbers of a clock face do not grow with the text; two fields do.
        val place = Modifier.padding(top = Space.s2).align(Alignment.CenterHorizontally).testTag("time-picker")
        if (Layout.largeText) TimeInput(state, place) else TimePicker(state, place)
    })
}
