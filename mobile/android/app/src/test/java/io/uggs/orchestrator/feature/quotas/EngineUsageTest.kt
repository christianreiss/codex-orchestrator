package io.uggs.orchestrator.feature.quotas

import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.PaceVerdict
import io.uggs.orchestrator.domain.WindowLabel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/** What an engine's accounts add up to, by the console's rules (`verdict/quota.ts`): Overview's usage and the Accounts page. */
class EngineUsageTest {
    private val now = Instant.parse("2026-11-30T10:00:00Z").toEpochMilli()

    private fun usage(engine: String): EngineUsage =
        engineUsage(AppJson.decodeFromString(AccountsSnapshot.serializer(), """{"engines":[$engine]}""").engines.single(), now)

    private fun account(id: Int, name: String, long: Int?, short: Int? = null, more: String = "", resets: String = "2026-12-03T10:00:00Z", window: String = "") =
        """{"id":$id,"name":"$name","state":"enabled","usable":true,"login":{"code":"ok"},"windows":[
            {"slot":"short","kind":"five_hour","label_hours":5,"used_percent":$short,"resets_at":"2026-11-30T12:00:00Z"},
            {"slot":"long","kind":"weekly","used_percent":$long,"resets_at":"$resets"$window}]${if (more.isEmpty()) "" else ",$more"}}"""

    private fun engine(accounts: String, pool: String = """{"code":"ok","with_headroom":1}""", pace: String = "null") =
        """{"engine":"claude","pool":$pool,"pace":$pace,"accounts":[$accounts]}"""

    @Test fun aWindowIsTheMeanOfTheAccountsThatReportIt() {
        val claude = usage(engine(account(1, "Build", 90, 40) + "," + account(2, "Reviews", 30, 20)))
        val long = claude.long!!
        assertEquals(60.0, long.percent, 0.0)
        assertEquals(WindowLabel.Days(7), long.label)
        assertEquals(30.0, claude.short!!.percent, 0.0)
        // A mean hides the account that is nearly full, so it is named.
        assertEquals(Coverage.Average(2, 2, "Build" to 90), coverage(long))
        // Three of five hours are over on both.
        assertEquals(0.6f, claude.short!!.elapsed!!, 0.001f)
    }

    @Test fun anAccountWithoutAReadingIsNeverZeroPercent() {
        val claude = usage(engine(account(1, "Build", 90) + "," + account(2, "Reviews", null)))
        assertEquals(90.0, claude.long!!.percent, 0.0)
        assertEquals(Coverage.OneRead(2), coverage(claude.long!!))
        assertNull("nobody reports the short window", claude.short)
        // One account, or all of them alike: nothing to add.
        assertNull(coverage(usage(engine(account(1, "Build", 90))).long!!))
        assertNull(coverage(usage(engine(account(1, "Build", 40) + "," + account(2, "Reviews", 40))).long!!))
    }

    @Test fun onlyAccountsThatCanWorkCount() {
        val paused = account(2, "Paused", 100).replace("\"usable\":true", "\"usable\":false")
        val claude = usage(engine(account(1, "Build", 40) + "," + paused))
        assertEquals(40.0, claude.long!!.percent, 0.0)
        assertEquals(2, claude.accounts)
        assertEquals(NoUsage.NoUsableAccount, usage(engine(paused, pool = """{"code":"no_usable"}""")).noUsage)
    }

    @Test fun aWindowPastItsResetIsLeftOut() {
        val claude = usage(engine(account(1, "Build", 90, resets = "2026-11-30T09:00:00Z")))
        assertNull(claude.long)
        assertEquals(NoUsage.SinceReset, claude.noUsage)
        assertEquals(NoUsage.NoReading, usage(engine(account(1, "Build", null))).noUsage)
        assertEquals(NoUsage.NotReported, usage(engine(account(1, "Build", null, more = "\"note\":\"unsupported\""))).noUsage)
    }

    @Test fun theQuotaIsSaidInWordsAndOnlyALimitBeforeTheResetWarns() {
        val full = account(1, "Build", 100, more = "\"score\":100")
        assertEquals(QuotaWord.AtLimit, usage(engine(full, pool = """{"code":"near_quota"}""")).word)
        assertEquals(QuotaWord.NoRoom, usage(engine(full + "," + account(2, "Reviews", 100, more = "\"score\":100"), pool = """{"code":"pool_near_quota"}""")).word)
        val near = engine(account(1, "Build", 92, more = "\"score\":92"), pool = """{"code":"near_quota"}""", pace = """{"verdict":"too_hot"}""")
        assertEquals(QuotaWord.RunsOut, usage(near).word)
        assertEquals(QuotaWord.Near, usage(near.replace("too_hot", "on_course")).word)
        assertEquals(listOf(true, true, true, false), listOf(QuotaWord.NoRoom, QuotaWord.AtLimit, QuotaWord.RunsOut, QuotaWord.Near).map { it.warns })
        assertNull(usage(engine(account(1, "Build", 40))).word)
    }

    @Test fun theNextResetNamesTheAccountThatGetsQuotaBack() {
        val several = usage(engine(account(1, "Build", 90, resets = "2026-12-01T04:00:00Z") + "," + account(2, "Reviews", 30))).reset!!
        assertEquals(NextReset(Instant.parse("2026-12-01T04:00:00Z").toEpochMilli(), short = false, account = "Build"), several)
        assertNull("the only account needs no name", usage(engine(account(1, "Build", 90))).reset!!.account)
    }

    @Test fun thePaceCarriesItsFigure() {
        val two = account(1, "Build", 90) + "," + account(2, "Reviews", 30)
        val hot = usage(engine(two, pace = """{"verdict":"too_hot","dry_from":"2026-12-01T19:00:00Z","paced_accounts":2,"action":"The pool lasts with about 1 fewer agent."}""")).pace!!
        assertEquals(PaceDetail.Full(Instant.parse("2026-12-01T19:00:00Z").toEpochMilli(), pooled = true), hot.detail)
        assertEquals("The pool lasts with about 1 fewer agent.", hot.action)
        val room = usage(engine(two, pace = """{"verdict":"room","unused_points":52,"paced_accounts":1,"action":"52 points expire at reset."}""")).pace!!
        assertEquals(PaceDetail.Unused(52, pooled = false), room.detail)
        assertNull("advice belongs to a hot pace", room.action)
        assertNull(usage(engine(two)).pace)
    }

    @Test fun advicePointsReadAsPercent() {
        assertEquals("Slow down to 2% per hour.", inPercent("Slow down to 2 points/h."))
        assertEquals("14% will go unused.", inPercent("14 points expire at reset."))
    }

    @Test fun aTabSaysTheFirstThingSomebodyHasToKnow() {
        val hot = """{"verdict":"too_hot"}"""
        val one = account(1, "Build", 40)
        fun word(pool: String, pace: String = "null", accounts: String = one) = tabWord(usage(engine(accounts, pool, pace)))
        assertEquals(TabWord.SignIns(2), word("""{"code":"logins_attention","count":2}""", hot))
        assertEquals(TabWord.NoAccount, word("""{"code":"no_usable"}"""))
        assertEquals(TabWord.Pace(PaceVerdict.TooHot), word("""{"code":"ok"}""", hot))
        assertEquals(TabWord.Quota(QuotaWord.Near), word("""{"code":"near_quota"}""", """{"verdict":"on_course"}"""))
        assertEquals(TabWord.Pace(PaceVerdict.OnCourse), word("""{"code":"ok"}""", """{"verdict":"on_course"}"""))
        // Without a forecast there is nothing to say, and a code this app does not know is never a problem.
        assertNull(word("""{"code":"ok"}""", """{"verdict":"no_data"}"""))
        assertNull(word("""{"code":"brand_new"}""", """{"verdict":"brand_new"}"""))
        // Only what a person can act on is loud.
        assertTrue(listOf(TabWord.SignIns(1), TabWord.NoAccount, TabWord.Quota(QuotaWord.RunsOut), TabWord.Pace(PaceVerdict.TooHot)).all { it.loud })
        assertTrue(listOf(TabWord.Quota(QuotaWord.Near), TabWord.Pace(PaceVerdict.Tight), TabWord.Pace(PaceVerdict.Room)).none { it.loud })
    }

    @Test fun aStaleReadingKeepsItsBarAndItsAge() {
        val stale = usage(engine(account(1, "Build", 40, window = ""","stale":true,"reading_age":{"value":43,"unit":"h"}""")))
        assertNotNull(stale.stale)
        assertEquals(40.0, stale.long!!.percent, 0.0)
        // The last known figure has no place on the way through the period.
        assertNull(stale.long!!.elapsed)
    }
}
