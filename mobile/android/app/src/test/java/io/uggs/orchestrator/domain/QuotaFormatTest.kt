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
        // A window past its reset no longer carries its old figure (shown as "—", "reset passed").
        assertEquals(WindowReading.ResetPassed(40.0), windowReading(window("""{"used_percent":40,"resets_at":"2026-10-26T07:00:00Z"}"""), now))
        assertEquals(WindowReading.ResetPassed(5.0), windowReading(window("""{"used_percent":5,"reset_passed":true,"stale":true}"""), now))
        // Without the server's reading_age the device clock ages the reading (43 h).
        val stale = windowReading(window("""{"used_percent":40,"stale":true,"observed_at":"2026-10-24T13:00:00Z"}"""), now) as WindowReading.Stale
        assertEquals(ReadingAgeValue(43, AgeUnit.Hours), stale.age)
        // The server's reading_age wins 1:1 (server time, not the phone's clock).
        val server = windowReading(window("""{"used_percent":40,"stale":true,"observed_at":"2026-10-24T13:00:00Z","reading_age":{"value":4,"unit":"days"}}"""), now) as WindowReading.Stale
        assertEquals(ReadingAgeValue(4, AgeUnit.Days), server.age)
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

    @Test fun rowWindowsAreShortThenLong() {
        val snapshot = AppJson.decodeFromString(AccountsSnapshot.serializer(), """{"engines":[{"engine":"claude","accounts":[{"id":1,
            "windows":[{"slot":"long","kind":"weekly"},{"slot":"extra","kind":"month_total"},{"slot":"short","kind":"five_hour"}]}]}]}""")
        val (short, long) = rowWindows(snapshot.engines.single().accounts.single())
        assertEquals("five_hour", short!!.kind)
        assertEquals("weekly", long!!.kind)
    }

    private fun snapshot(json: String) = AppJson.decodeFromString(AccountsSnapshot.serializer(), json)

    @Test fun badgeIsRedForSignInsAndNoUsableAndAbsentForWhatResolvesByItself() {
        assertEquals(QuotaAlert.None, quotaAlert(null))
        assertEquals(QuotaAlert.None, quotaAlert(snapshot("""{"attention":{"level":"none"},"engines":[{"engine":"codex","pool":{"code":"ok"},"accounts":[{"id":1,"login":{"code":"ok"}}]}]}""")))
        assertEquals(QuotaAlert.Danger, quotaAlert(snapshot("""{"attention":{"level":"critical","count":1},"engines":[]}""")))
        // A sign-in is red even when an older server sends no attention level.
        assertEquals(QuotaAlert.Danger, quotaAlert(snapshot("""{"engines":[{"engine":"claude","pool":{"code":"ok"},"accounts":[{"id":1,"login":{"code":"rejected","sign_in":true}}]}]}""")))
        assertEquals(QuotaAlert.Danger, quotaAlert(snapshot("""{"engines":[{"engine":"grok","pool":{"code":"no_usable"}}]}""")))
        // Near quota, a hot pace and the server's own "warning" level resolve by themselves: no badge (operator rule C1).
        assertEquals(QuotaAlert.None, quotaAlert(snapshot("""{"attention":{"level":"warning","count":1},"engines":[{"engine":"claude","pool":{"code":"pool_near_quota"}}]}""")))
        assertEquals(QuotaAlert.None, quotaAlert(snapshot("""{"engines":[{"engine":"claude","pool":{"code":"ok"},"pace":{"verdict":"too_hot"}}]}""")))
        assertEquals(QuotaAlert.None, quotaAlert(snapshot("""{"engines":[{"engine":"claude","pool":{"code":"ok"},"accounts":[{"id":1,"login":{"code":"ok"},"usage":{"code":"cooldown_refused"}}]}]}""")))
    }

    @Test fun anUnknownPoolCodeStaysQuiet() {
        // A pool code this app does not know is neutral and raises nothing by itself.
        val unknown = snapshot("""{"engines":[{"engine":"claude","pool":{"code":"brand_new_state"},"pace":{"verdict":"room"}}]}""")
        assertFalse(engineNeedsYou(unknown.engines.single()))
        assertEquals(QuotaAlert.None, quotaAlert(unknown))
    }

    @Test fun accountNameNeverPrintsARawId() {
        val account = snapshot("""{"engines":[{"engine":"claude","accounts":[{"id":7}]}]}""").engines.single().accounts.single()
        assertEquals("Unnamed", accountName(account, "Unnamed"))
    }

    @Test fun anAccountIsAsFullAsItsFullerWindow() {
        val now = 1_000_000_000_000L
        fun account(windows: String) = snapshot("""{"engines":[{"engine":"claude","accounts":[{"id":1,"windows":[$windows]}]}]}""").engines.single().accounts.single()
        fun window(slot: String, percent: String, more: String = "") = """{"slot":"$slot","used_percent":$percent$more}"""
        assertEquals(100.0, occupancy(account(window("short", "100") + "," + window("long", "71")), now)!!.percent, 0.0)
        assertEquals(45.0, occupancy(account(window("short", "36") + "," + window("long", "45")), now)!!.percent, 0.0)
        // Nothing read is not 0 %, and a reading from before the reset does not count.
        assertNull(occupancy(account(window("short", "null")), now))
        assertEquals(20.0, occupancy(account(window("short", "95", ""","reset_passed":true""") + "," + window("long", "20")), now)!!.percent, 0.0)
        // Month totals stay in the sheet; an old reading says so.
        assertNull(occupancy(account(window("extra", "80")), now))
        assertEquals(true, occupancy(account(window("long", "80", ""","stale":true""")), now)!!.stale)
    }

    @Test fun resetsReadRelativeAndPassedAfter() {
        val soon = (resetDisplay(window("""{"used_percent":3,"resets_at":"2026-10-26T09:20:00Z"}"""), now) as ResetDisplay.In).time
        assertEquals(listOf(0L, 1L, 20L), listOf(soon.days, soon.hours, soon.minutes))
        val later = (resetDisplay(window("""{"resets_at":"2026-10-28T09:20:00Z"}"""), now) as ResetDisplay.In).time
        assertEquals(listOf(2L, 1L), listOf(later.days, later.hours))
        assertEquals(ResetDisplay.Passed, resetDisplay(window("""{"resets_at":"2026-10-26T07:00:00Z"}"""), now))
        assertEquals(ResetDisplay.Passed, resetDisplay(window("""{"reset_passed":true}"""), now))
        assertNull(resetDisplay(window("""{}"""), now))
    }

    @Test fun barLevelIsTheServerLevelOnlyWhileTheReadingApplies() {
        assertEquals(io.uggs.orchestrator.core.model.UsageLevel.Critical, barLevel(window("""{"used_percent":97,"level":"critical","resets_at":"2026-10-27T08:00:00Z"}"""), now))
        assertEquals(io.uggs.orchestrator.core.model.UsageLevel.Warn, barLevel(window("""{"used_percent":85,"level":"warn","stale":true}"""), now))
        assertEquals(io.uggs.orchestrator.core.model.UsageLevel.None, barLevel(window("""{"used_percent":97,"level":"critical","reset_passed":true}"""), now))
        assertEquals(io.uggs.orchestrator.core.model.UsageLevel.None, barLevel(window("""{"used_percent":null,"level":"none"}"""), now))
    }

    @Test fun unknownCodesReadNeutralNeverAsAProblem() {
        val accounts = snapshot("""{"engines":[{"engine":"claude","pool":{"code":"brand_new"},"accounts":[{"id":1,"login":{"code":"brand_new"},"usage":{"code":"brand_new"}}]}]}""").engines.single()
        assertEquals(QuotaTone.Neutral, loginTone(accounts.accounts.single().login))
        assertEquals(QuotaTone.Danger, loginTone(snapshot("""{"engines":[{"engine":"c","accounts":[{"id":1,"login":{"code":"failed"}}]}]}""").engines.single().accounts.single().login))
    }

    @Test fun deepLinksFindTheirAccount() {
        val data = snapshot("""{"engines":[{"engine":"codex","accounts":[{"id":4}]},{"engine":"claude","accounts":[{"id":5,"name":"alpha"}]}]}""")
        assertEquals("claude", findAccount(data, "claude", "5")!!.first.engine)
        assertEquals(5L, findAccount(data, null, "5")!!.second.id)
        assertNull(findAccount(data, "codex", "5"))
        assertNull(findAccount(data, "claude", "x"))
    }

    @Test fun barsTakeWarningOrDangerOnlyWhenNoAccountOfTheEngineHasRoom() {
        // Console quota_colour: a full account whose engine has another with room is the pool working.
        assertTrue(engineHasRoom(snapshot("""{"engines":[{"engine":"claude","pool":{"code":"ok"}}]}""").engines.single()))
        assertTrue(engineHasRoom(snapshot("""{"engines":[{"engine":"claude","pool":{"code":"logins_unchecked"}}]}""").engines.single()))
        listOf("near_quota", "pool_near_quota", "no_usable").forEach { code ->
            assertFalse(code, engineHasRoom(snapshot("""{"engines":[{"engine":"claude","pool":{"code":"$code"}}]}""").engines.single()))
        }
        val full = window("""{"used_percent":100,"level":"critical","resets_at":"2026-10-26T09:20:00Z"}""")
        assertEquals(io.uggs.orchestrator.ui.components.UsageLevel.Ok, io.uggs.orchestrator.feature.quotas.meterLevel(full, now, calm = true))
        assertEquals(io.uggs.orchestrator.ui.components.UsageLevel.Danger, io.uggs.orchestrator.feature.quotas.meterLevel(full, now, calm = false))
    }
}
