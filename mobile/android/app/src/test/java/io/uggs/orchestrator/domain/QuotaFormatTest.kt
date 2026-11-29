package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.UsageWindow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/** Replaces 0.x QuotasTest for the S9 accounts snapshot. */
class QuotaFormatTest {
    private val now = Instant.parse("2026-10-26T08:00:00Z").toEpochMilli()
    private fun window(json: String) = AppJson.decodeFromString(UsageWindow.serializer(), json)

    @Test fun distinguishesZeroUsageFromNoReadingAndStaleReadings() {
        assertEquals(WindowReading.Current(0.0), windowReading(window("""{"used_percent":0,"resets_at":"2026-11-01T08:00:00Z"}"""), now))
        assertEquals(WindowReading.NoReading, windowReading(window("""{"used_percent":null}"""), now))
        assertTrue(windowReading(window("""{"used_percent":40,"stale":true,"observed_at":"2026-10-24T13:00:00Z"}"""), now) is WindowReading.Stale)
        val passed = windowReading(window("""{"used_percent":40,"resets_at":"2026-10-26T07:00:00Z"}"""), now) as WindowReading.Stale
        assertNull(passed.age)
        val stale = windowReading(window("""{"used_percent":40,"stale":true,"observed_at":"2026-10-24T13:00:00Z"}"""), now) as WindowReading.Stale
        assertEquals(1L, stale.age!!.days); assertEquals(19L, stale.age!!.hours); assertTrue(stale.age!!.past)
        assertTrue(windowReading(window("""{"used_percent":5,"reset_passed":true}"""), now) is WindowReading.Stale)
    }

    @Test fun preservesProviderWindowMeaning() {
        assertEquals(WindowLabel.Hours(5), windowLabel(window("""{"kind":"five_hour","label_hours":5}""")))
        assertEquals(WindowLabel.Days(7), windowLabel(window("""{"kind":"weekly","label_hours":168}""")))
        assertEquals(WindowLabel.Monthly, windowLabel(window("""{"kind":"monthly"}""")))
        assertEquals(WindowLabel.Period, windowLabel(window("""{"kind":"period"}""")))
        assertEquals(WindowLabel.Emulated(8), windowLabel(window("""{"kind":"emulated","label_hours":8,"emulated":true}""")))
        assertEquals(WindowLabel.MonthTotal, windowLabel(window("""{"kind":"month_total"}""")))
        assertEquals(WindowLabel.Hours(3), windowLabel(window("""{"kind":"new_kind","label_hours":3}""")))
        assertEquals(WindowLabel.Current, windowLabel(window("""{"kind":"new_kind"}""")))
    }

    @Test fun resetsAreRelative() {
        val reset = resetIn(window("""{"resets_at":"2026-10-26T09:20:00Z"}"""), now)!!
        assertFalse(reset.past); assertEquals(1L, reset.hours); assertEquals(20L, reset.minutes); assertFalse(reset.beyondADay)
        assertTrue(resetIn(window("""{"resets_at":"2026-10-28T09:20:00Z"}"""), now)!!.beyondADay)
        assertNull(resetIn(window("""{}"""), now))
    }

    @Test fun summaryCountsEnginesNeedingAttention() {
        val snapshot = AppJson.decodeFromString(AccountsSnapshot.serializer(), """{"engines":[
            {"engine":"codex","pool":{"code":"ok"},"pace":{"verdict":"on_course"}},
            {"engine":"claude","pool":{"code":"ok"},"pace":{"verdict":"too_hot"}},
            {"engine":"grok","pool":{"code":"no_usable"}},
            {"engine":"kimi","pool":{"code":"something_new"}}]}""")
        val summary = quotaSummary(snapshot)
        assertEquals(3, summary.attention)
        assertEquals(listOf("claude"), summary.hotEngines)
        assertEquals("claude", summary.firstProblemEngine)
        assertTrue(quotaSummary(AccountsSnapshot()).allOk)
    }

    @Test fun rowWindowsAreShortThenLong() {
        val snapshot = AppJson.decodeFromString(AccountsSnapshot.serializer(), """{"engines":[{"engine":"claude","accounts":[{"id":1,
            "windows":[{"slot":"long","kind":"weekly"},{"slot":"extra","kind":"month_total"},{"slot":"short","kind":"five_hour"}]}]}]}""")
        val (short, long) = rowWindows(snapshot.engines.single().accounts.single())
        assertEquals("five_hour", short!!.kind)
        assertEquals("weekly", long!!.kind)
    }
}
