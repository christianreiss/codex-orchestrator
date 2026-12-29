package io.uggs.orchestrator.chat

import io.uggs.orchestrator.R
import io.uggs.orchestrator.chat.data.Timing
import io.uggs.orchestrator.chat.ui.Repeat
import io.uggs.orchestrator.chat.ui.Say
import io.uggs.orchestrator.chat.ui.TimingForm
import io.uggs.orchestrator.chat.ui.timingForm
import io.uggs.orchestrator.chat.ui.timingOf
import io.uggs.orchestrator.chat.ui.timingWords
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.util.Locale

/** A task's times: from the form to the server, back into the form, and in words of both languages. */
class ChatTimingTest {
    private val berlin = ZoneId.of("Europe/Berlin")
    private val today = LocalDate.of(2026, 12, 29)
    private val form = TimingForm(time = LocalTime.of(8, 5), date = LocalDate.of(2027, 1, 4), weekday = DayOfWeek.SUNDAY, day = "15")
    private fun cron(expression: String) = Timing(Timing.CRON, cron = expression, timeZone = berlin.id)
    private fun back(timing: Timing) = timingForm(timing, berlin, today)

    @Test fun everyChoiceBecomesWhatTheServerTakes() {
        fun of(repeat: Repeat, change: TimingForm.() -> TimingForm = { this }) = timingOf(form.copy(repeat = repeat).change(), berlin.id, berlin)
        assertEquals(cron("5 8 * * *"), of(Repeat.Daily))
        assertEquals(cron("5 8 * * 1-5"), of(Repeat.Weekdays))
        assertEquals("Sunday is 0 in a cron expression", cron("5 8 * * 0"), of(Repeat.Weekly))
        assertEquals(cron("5 8 15 * *"), of(Repeat.Monthly))
        assertEquals("a moment is an instant", Timing(Timing.ONCE, at = "2027-01-04T07:05:00Z", timeZone = berlin.id), of(Repeat.Once))
        assertEquals(Timing(Timing.INTERVAL, intervalMinutes = 360, timeZone = berlin.id), of(Repeat.Interval))
        assertEquals(Timing(Timing.INTERVAL, intervalMinutes = 45, timeZone = berlin.id), of(Repeat.Interval) { copy(every = "45", hours = false) })
        assertEquals(cron("0 9 1,15 * *"), of(Repeat.Cron) { copy(cron = " 0 9 1,15 * * ") })
    }

    @Test fun whatIsNotCompleteOrTooOftenIsNoTiming() {
        fun of(form: TimingForm) = timingOf(form, berlin.id, berlin)
        assertNull(of(form.copy(repeat = Repeat.Interval, every = "14", hours = false)))
        assertNull(of(form.copy(repeat = Repeat.Interval, every = "")))
        assertNull("longer than a year", of(form.copy(repeat = Repeat.Interval, every = "8761")))
        assertNull(of(form.copy(repeat = Repeat.Monthly, day = "32")))
        assertNull(of(form.copy(repeat = Repeat.Monthly, day = "0")))
        assertNull(of(form.copy(repeat = Repeat.Cron, cron = "  ")))
    }

    @Test fun whatTheServerStoredFillsTheFormAgain() {
        for (repeat in Repeat.entries) {
            val timing = timingOf(form.copy(repeat = repeat), berlin.id, berlin)!!
            assertEquals("$repeat comes back as itself", repeat, if (repeat == Repeat.Cron) back(cron("*/20 8-18 * * 1-5")).repeat else back(timing).repeat)
            assertEquals("$repeat changes nothing", timing, timingOf(back(timing), berlin.id, berlin))
        }
        assertEquals("7 is Sunday too", DayOfWeek.SUNDAY, back(cron("0 9 * * 7")).weekday)
        for (odd in listOf("0 9 1,15 * *", "0 9 * 1 *", "0 9 1 * 1", "61 9 * * *", "0 9 * * 1 2027", "@daily")) assertEquals(odd, Repeat.Cron, back(cron(odd)).repeat)
        assertEquals("90", back(Timing(Timing.INTERVAL, intervalMinutes = 90)).every)
        assertEquals("the server also takes an offset without its colon", LocalTime.of(10, 30), back(Timing(Timing.ONCE, at = "2027-01-04T10:30+0100")).time)
        assertEquals("a new task runs once not before tomorrow", today.plusDays(1), timingForm(null, berlin, today).date)
    }

    /** The texts of the app itself, so that a missing or swapped value shows here. */
    private fun say(folder: String): Say {
        val file = listOf(File("src/main/res"), File("app/src/main/res")).first { it.isDirectory }.resolve("$folder/strings_iris_chat_places.xml").readText()
        val texts = Regex("<string name=\"([^\"]+)\">(.*?)</string>").findAll(file).associate { R.string::class.java.getField(it.groupValues[1]).getInt(null) to it.groupValues[2] }
        return Say { id, args -> String.format(Locale.ROOT, texts.getValue(id), *args) }
    }

    @Test fun timesAreSaidInWords() {
        val german = say("values-de")
        val english = say("values")
        fun de(timing: Timing) = timingWords(timing, berlin, Locale.GERMANY, german)
        fun en(timing: Timing) = timingWords(timing, berlin, Locale.UK, english)
        assertEquals("Jeden Tag um 07:00", de(cron("0 7 * * *")))
        assertEquals("Montag bis Freitag um 07:00", de(cron("0 7 * * 1-5")))
        assertEquals("Jeden Montag um 07:30", de(cron("30 7 * * 1")))
        assertEquals("Jeden Monat am 5. um 07:00", de(cron("0 7 5 * *")))
        assertEquals("Every Sunday at 21:15", en(cron("15 21 * * 0")))
        assertEquals("Every month on day 5 at 07:00", en(cron("0 7 5 * *")))
        assertEquals("Cron */20 8-18 * * *", en(cron("*/20 8-18 * * *")))
        assertEquals("Every hour", en(Timing(Timing.INTERVAL, intervalMinutes = 60)))
        assertEquals("Alle 6 Stunden", de(Timing(Timing.INTERVAL, intervalMinutes = 360)))
        assertEquals("Alle 90 Minuten", de(Timing(Timing.INTERVAL, intervalMinutes = 90)))
        assertTrue(de(Timing(Timing.ONCE, at = "2027-01-04T07:05:00Z")).let { it.startsWith("Einmal, ") && it.endsWith("08:05") })
        assertEquals("a clock elsewhere is named", "Every day at 07:00 (Asia/Tokyo)", en(cron("0 7 * * *").copy(timeZone = "Asia/Tokyo")))
    }
}
