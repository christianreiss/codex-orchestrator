package io.uggs.orchestrator.chat.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.ui.platform.LocalLocale
import androidx.compose.ui.platform.LocalResources
import io.uggs.orchestrator.R
import io.uggs.orchestrator.chat.data.Timing
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.time.format.TextStyle
import java.time.temporal.ChronoUnit
import java.util.Locale

/*
 * A task's times: what the form offers, what the server takes ([Timing]) and the same in words. The console does the same in
 * frontend/src/lib/chat/timing.ts.
 */

internal enum class Repeat { Daily, Weekdays, Weekly, Monthly, Once, Interval, Cron }

/** Every field of the form, also those the chosen [repeat] does not show: changing one's mind loses nothing. */
@Immutable
internal data class TimingForm(
    val repeat: Repeat = Repeat.Daily,
    val time: LocalTime = LocalTime.of(7, 0),
    val weekday: DayOfWeek = DayOfWeek.MONDAY,
    /** Of the month, as typed. */
    val day: String = "1",
    val date: LocalDate,
    val every: String = "6",
    /** [every] counts hours, not minutes. */
    val hours: Boolean = true,
    val cron: String = "0 7 * * *",
)

/** [zone] is this device's: a single moment is picked on its clock. */
internal fun timingForm(timing: Timing?, zone: ZoneId, today: LocalDate): TimingForm {
    val base = TimingForm(date = today.plusDays(1))
    return when (timing?.kind) {
        null -> base
        Timing.ONCE -> momentOf(timing.at)?.atZone(zone)?.let { base.copy(repeat = Repeat.Once, date = it.toLocalDate(), time = it.toLocalTime().truncatedTo(ChronoUnit.MINUTES)) } ?: base.copy(repeat = Repeat.Once)
        Timing.INTERVAL -> (timing.intervalMinutes ?: 360).let { minutes ->
            val hours = minutes % 60 == 0
            base.copy(repeat = Repeat.Interval, every = (if (hours) minutes / 60 else minutes).toString(), hours = hours)
        }
        else -> read(timing.cron.orEmpty(), base.copy(repeat = Repeat.Cron, cron = timing.cron ?: base.cron))
    }
}

/** The plain shapes of a cron expression; anything else stays one. */
private fun read(cron: String, form: TimingForm): TimingForm {
    val fields = cron.trim().split(Regex("\\s+"))
    if (fields.size != 5 || fields[3] != "*") return form
    val (minute, hour, day, _, weekday) = fields
    fun number(value: String, max: Int) = value.takeIf { it.matches(Regex("\\d{1,2}")) }?.toInt()?.takeIf { it <= max }
    val timed = form.copy(time = LocalTime.of(number(hour, 23) ?: return form, number(minute, 59) ?: return form))
    val dayOfWeek = number(weekday, 7)
    val dayOfMonth = number(day, 31)?.takeIf { it > 0 }
    return when {
        day == "*" && weekday == "*" -> timed.copy(repeat = Repeat.Daily)
        day == "*" && weekday == "1-5" -> timed.copy(repeat = Repeat.Weekdays)
        // Sunday is 0 and 7.
        day == "*" && dayOfWeek != null -> timed.copy(repeat = Repeat.Weekly, weekday = DayOfWeek.of(if (dayOfWeek == 0) 7 else dayOfWeek))
        dayOfMonth != null && weekday == "*" -> timed.copy(repeat = Repeat.Monthly, day = dayOfMonth.toString())
        else -> form
    }
}

/** What the server takes; null while the form is not complete. A cron expression follows the clock of [zone], a single moment that of [device]. */
internal fun timingOf(form: TimingForm, zone: String, device: ZoneId): Timing? {
    val clock = "${form.time.minute} ${form.time.hour}"
    fun cron(expression: String) = Timing(Timing.CRON, cron = expression, timeZone = zone)
    return when (form.repeat) {
        Repeat.Daily -> cron("$clock * * *")
        Repeat.Weekdays -> cron("$clock * * 1-5")
        Repeat.Weekly -> cron("$clock * * ${form.weekday.value % 7}")
        Repeat.Monthly -> dayOf(form)?.let { cron("$clock $it * *") }
        Repeat.Once -> Timing(Timing.ONCE, at = form.date.atTime(form.time).atZone(device).toInstant().toString(), timeZone = device.id)
        Repeat.Interval -> minutesOf(form)?.let { Timing(Timing.INTERVAL, intervalMinutes = it, timeZone = zone) }
        Repeat.Cron -> form.cron.trim().takeIf { it.isNotEmpty() }?.let(::cron)
    }
}
internal fun dayOf(form: TimingForm): Int? = form.day.trim().toIntOrNull()?.takeIf { it in 1..31 }
internal fun minutesOf(form: TimingForm): Int? = form.every.trim().toLongOrNull()?.let { if (form.hours) it * 60 else it }?.takeIf { it in MIN_MINUTES..MAX_MINUTES }?.toInt()

/** The text of a resource with its values filled in: the words can be read without a screen. */
internal fun interface Say { fun text(id: Int, vararg args: Any): String }

/** "Every Monday at 07:00"; the zone is named when it is not the reader's. */
internal fun timingWords(timing: Timing, device: ZoneId, locale: Locale, say: Say): String {
    if (timing.kind == Timing.ONCE) return momentOf(timing.at)?.let { say.text(R.string.ichat_p_when_once, timeText(it.toString(), device, locale = locale)) } ?: say.text(R.string.ichat_p_repeat_once)
    val form = timingForm(timing, device, LocalDate.now(device))
    val at = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale).format(form.time)
    val words = when (form.repeat) {
        Repeat.Interval -> return when {
            !form.hours -> say.text(R.string.ichat_p_when_minutes, form.every)
            form.every == "1" -> say.text(R.string.ichat_p_when_hour)
            else -> say.text(R.string.ichat_p_when_hours, form.every)
        }
        Repeat.Daily -> say.text(R.string.ichat_p_when_daily, at)
        Repeat.Weekdays -> say.text(R.string.ichat_p_when_weekdays, at)
        Repeat.Weekly -> say.text(R.string.ichat_p_when_weekly, dayName(form.weekday, locale), at)
        Repeat.Monthly -> say.text(R.string.ichat_p_when_monthly, form.day, at)
        Repeat.Once, Repeat.Cron -> say.text(R.string.ichat_p_when_cron, timing.cron.orEmpty())
    }
    return if (timing.timeZone == device.id) words else say.text(R.string.ichat_p_when_zone, words, timing.timeZone)
}
internal fun dayName(day: DayOfWeek, locale: Locale = Locale.getDefault()): String = day.getDisplayName(TextStyle.FULL, locale)

@Composable
internal fun timingText(timing: Timing): String {
    val resources = LocalResources.current
    return timingWords(timing, ZoneId.systemDefault(), LocalLocale.current.platformLocale) { id, args -> resources.getString(id, *args) }
}

/** The server also takes an offset without its colon, which [parseTime] does not read. */
private fun momentOf(at: String?) = parseTime(at?.replace(Regex("([+-]\\d{2})(\\d{2})$"), "$1:$2"))

/** Closer together the server does not let a task run. */
internal const val MIN_MINUTES = 15L
private const val MAX_MINUTES = 525_600L
