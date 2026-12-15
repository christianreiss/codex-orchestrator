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
        // Only grok (no usable account) needs the operator; claude's hot pace is plain information (C1); kimi's
        // unknown pool code is neutral.
        assertEquals(listOf("grok"), summary.needsYou)
        // Too hot carries an action, so it is attention (warning tone), not a plain notice (D-17).
        assertEquals(emptyList<String>(), summary.notices)
        assertEquals(listOf("claude"), summary.hotEngines)
        assertEquals(listOf("grok", "claude"), summary.attention)
        assertEquals("grok", summary.firstProblemEngine)
        assertTrue(quotaSummary(AccountsSnapshot()).allOk)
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

    @Test fun noUsableIsRedAndAnUnknownPoolCodeStaysQuiet() {
        // The most severe pool state is red on the chip, as on the summary strip and the badge.
        assertEquals(QuotaTone.Danger, poolTone(io.uggs.orchestrator.core.model.PoolCode.NoUsable))
        // A pool code this app does not know is neutral and raises nothing by itself.
        val unknown = snapshot("""{"engines":[{"engine":"claude","pool":{"code":"brand_new_state"},"pace":{"verdict":"room"}}]}""")
        assertFalse(engineNeedsYou(unknown.engines.single()))
        assertFalse(engineNotice(unknown.engines.single()))
        assertEquals(QuotaAlert.None, quotaAlert(unknown))
        assertTrue(quotaSummary(unknown).allOk)
    }

    @Test fun summaryStripAndBadgeAgree() {
        // A server "warning" alone names nothing the operator can do: plain strip, no badge.
        val serverOnly = snapshot("""{"attention":{"level":"warning","count":1},"engines":[{"engine":"codex","pool":{"code":"ok"}}]}""")
        assertTrue(quotaSummary(serverOnly).allOk)
        assertEquals(QuotaAlert.None, summaryAlert(serverOnly))
        assertEquals(QuotaAlert.Danger, summaryAlert(snapshot("""{"attention":{"level":"critical"},"engines":[]}""")))
        // A login that needs a sign-in under an OK pool names its engine and is red.
        val signIn = snapshot("""{"engines":[{"engine":"claude","pool":{"code":"ok"},"accounts":[{"id":1,"login":{"code":"rejected","sign_in":true}}]}]}""")
        assertTrue(engineNeedsYou(signIn.engines.single()))
        assertEquals(QuotaAlert.Danger, summaryAlert(signIn))
        // The strip and the badge agree on every fixture shape.
        listOf(serverOnly, signIn, snapshot("""{"engines":[{"engine":"claude","pool":{"code":"ok"},"pace":{"verdict":"too_hot"}}]}"""), AccountsSnapshot())
            .forEach { assertEquals(quotaAlert(it), summaryAlert(it)) }
    }

    @Test fun accountNameNeverPrintsARawId() {
        val account = snapshot("""{"engines":[{"engine":"claude","accounts":[{"id":7}]}]}""").engines.single().accounts.single()
        assertEquals("Unnamed", accountName(account, "Unnamed"))
    }

    @Test fun roomNowNeedsACountedAccountWithAFiveHourReading() {
        val read = snapshot("""{"engines":[{"engine":"claude","pace":{"verdict":"room","with_room":2,"counted":3},
            "accounts":[{"id":1,"windows":[{"slot":"short","used_percent":20},{"slot":"long","used_percent":40}]}]}]}""").engines.single()
        assertEquals(2 to 3, roomNow(read))
        // The server counts accounts without a 5-hour value as having room: hidden then, never "2 of 2".
        val unread = snapshot("""{"engines":[{"engine":"claude","pace":{"verdict":"room","with_room":2,"counted":2},
            "accounts":[{"id":1,"windows":[{"slot":"short","used_percent":null},{"slot":"long","used_percent":40}]}]}]}""").engines.single()
        assertNull(roomNow(unread))
        assertNull(roomNow(snapshot("""{"engines":[{"engine":"claude","pace":{"verdict":"no_data","with_room":0,"counted":0},"accounts":[{"id":1,"windows":[{"slot":"short","used_percent":5}]}]}]}""").engines.single()))
        assertNull(roomNow(snapshot("""{"engines":[{"engine":"claude","pace":null}]}""").engines.single()))
    }

    @Test fun resetsReadRelativeWithinADayAbsoluteBeyondAndPassedAfter() {
        assertTrue(resetDisplay(window("""{"used_percent":3,"resets_at":"2026-10-26T09:20:00Z"}"""), now) is ResetDisplay.In)
        assertEquals(ResetDisplay.At(Instant.parse("2026-10-28T09:20:00Z").toEpochMilli()), resetDisplay(window("""{"resets_at":"2026-10-28T09:20:00Z"}"""), now))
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
        assertEquals(QuotaTone.Neutral, poolTone(accounts.pool!!.code))
        assertEquals(QuotaTone.Neutral, loginTone(accounts.accounts.single().login))
        assertEquals(QuotaTone.Neutral, usageTone(accounts.accounts.single().usage!!.code))
        assertEquals(QuotaTone.Danger, loginTone(snapshot("""{"engines":[{"engine":"c","accounts":[{"id":1,"login":{"code":"failed"}}]}]}""").engines.single().accounts.single().login))
    }

    @Test fun poolLineNamesLeastUsedAndUnreadAccounts() {
        val engine = snapshot("""{"engines":[{"engine":"claude","pool":{"code":"ok","accounts":3,"usable":2,
            "usage_line":{"window":"weekly","percent":60,"reporting":1,"of":2,"least_used":{"account_id":5,"percent":15},
              "unread":[{"account_id":6,"reason":"reset_passed"},{"account_id":7,"reason":"never_read"}]}},
            "accounts":[{"id":5,"name":"alpha"},{"id":6,"name":"beta"},{"id":7,"name":"","label":"gamma"}]}]}""").engines.single()
        val line = poolLine(engine)!!
        assertEquals("weekly", line.window); assertEquals(60.0, line.percent!!, 0.0)
        assertEquals("alpha", line.leastUsedName); assertEquals(listOf("beta"), line.unreadSinceReset); assertEquals(listOf("gamma"), line.neverRead)
        assertEquals(2, line.usable); assertEquals(3, line.accounts)
        // One account and no usage line: nothing to say.
        assertNull(poolLine(snapshot("""{"engines":[{"engine":"codex","pool":{"code":"ok","accounts":1,"usable":1},"accounts":[{"id":1}]}]}""").engines.single()))
    }

    @Test fun deepLinksFindTheirAccount() {
        val data = snapshot("""{"engines":[{"engine":"codex","accounts":[{"id":4}]},{"engine":"claude","accounts":[{"id":5,"name":"alpha"}]}]}""")
        assertEquals("claude", findAccount(data, "claude", "5")!!.first.engine)
        assertEquals(5L, findAccount(data, null, "5")!!.second.id)
        assertNull(findAccount(data, "codex", "5"))
        assertNull(findAccount(data, "claude", "x"))
    }

    /** D-17: Too hot is the one warning pace; Tight resolves by itself and stays plain words. */
    @Test fun tooHotIsTheWarningPaceAndTightIsPlain() {
        assertEquals(QuotaTone.Warning, paceTone(io.uggs.orchestrator.core.model.PaceVerdict.TooHot))
        assertEquals(QuotaTone.Neutral, paceTone(io.uggs.orchestrator.core.model.PaceVerdict.Tight))
        val tight = snapshot("""{"engines":[{"engine":"claude","pool":{"code":"ok"},"pace":{"verdict":"tight","action":"Run about 1 fewer agent."}}]}""")
        val pace = tight.engines.single().pace!!
        assertEquals(io.uggs.orchestrator.core.model.PaceVerdict.Tight, pace.verdict)
        assertEquals("Run about 1 fewer agent.", pace.action)
        assertEquals(emptyList<String>(), quotaSummary(tight).hotEngines)
        assertEquals(emptyList<String>(), quotaSummary(tight).notices)
    }

    @Test fun aTooHotPaceCountsAsAttentionAndTightDoesNot() {
        val hot = quotaSummary(snapshot("""{"engines":[{"engine":"claude","pool":{"code":"ok"},"pace":{"verdict":"too_hot"}},{"engine":"codex","pool":{"code":"ok"},"pace":{"verdict":"tight"}}]}"""))
        assertEquals(listOf("claude"), hot.attention)
        assertEquals("claude", hot.firstProblemEngine)
        assertTrue(hot.needsYou.isEmpty())
        assertEquals(false, hot.allOk)
        // The red badge is for sign-ins and no usable account only: a pace never raises it.
        assertEquals(QuotaAlert.None, quotaAlert(snapshot("""{"engines":[{"engine":"claude","pool":{"code":"ok"},"pace":{"verdict":"too_hot"}}]}""")))
        assertTrue(quotaSummary(snapshot("""{"engines":[{"engine":"codex","pool":{"code":"ok"},"pace":{"verdict":"tight"}}]}""")).allOk)
        // An engine that needs a sign-in and runs hot is named once.
        val both = quotaSummary(snapshot("""{"engines":[{"engine":"claude","pool":{"code":"no_usable"},"pace":{"verdict":"too_hot"}}]}"""))
        assertEquals(listOf("claude"), both.attention)
    }

    @Test fun aCooldownIsPlainInformation() {
        assertEquals(QuotaTone.Neutral, usageTone(io.uggs.orchestrator.core.model.UsageCode.CooldownRefused))
        assertEquals(QuotaTone.Neutral, usageTone(io.uggs.orchestrator.core.model.UsageCode.CooldownCeiling))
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
