package io.uggs.orchestrator.feature.quotas

import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.LoginCode
import io.uggs.orchestrator.core.model.PaceVerdict
import io.uggs.orchestrator.core.model.PoolCode
import io.uggs.orchestrator.core.model.UsageCode
import io.uggs.orchestrator.core.network.AppError
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * Every server code the Quotas tab shows has a word in English and German (AN3): the code enums are
 * enumerated, each label resource is looked up by name in `values/` and `values-de/strings_quotas.xml`.
 */
class QuotaTextTest {
    private fun resDir(): File = listOf(File("src/main/res"), File("app/src/main/res")).first { it.isDirectory }

    /** Names of `<string>` and `<plurals>` in one strings file. */
    private fun names(folder: String): Set<String> {
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File(resDir(), "$folder/strings_quotas.xml"))
        return listOf("string", "plurals").flatMap { tag ->
            val nodes = doc.getElementsByTagName(tag)
            (0 until nodes.length).map { nodes.item(it).attributes.getNamedItem("name").nodeValue }
        }.toSet()
    }

    private val english by lazy { names("values") }
    private val german by lazy { names("values-de") }

    private fun stringName(id: Int): String = R.string::class.java.fields.first { it.getInt(null) == id }.name
    private fun pluralsName(id: Int): String = R.plurals::class.java.fields.first { it.getInt(null) == id }.name

    private fun assertWorded(what: String, name: String) {
        assertTrue("$what → $name missing in values/strings_quotas.xml", name in english)
        assertTrue("$what → $name missing in values-de/strings_quotas.xml", name in german)
    }

    @Test fun everyLoginCodeHasALabelAndADetailInBothLanguages() {
        for (code in LoginCode.entries) {
            assertWorded("login $code", stringName(loginLabel(code)))
            if (code != LoginCode.Unknown) assertWorded("login detail $code", stringName(assertNotNullRes(loginDetail(code), "login detail $code")))
        }
        // The eleven console outcomes, each with its own word (no two codes read the same, except OK).
        assertEquals(11, LoginCode.entries.filter { it != LoginCode.Unknown }.map { loginLabel(it) }.toSet().size)
    }

    @Test fun everyUsageCodeHasALabelAndADetailInBothLanguages() {
        for (code in UsageCode.entries) {
            assertWorded("usage $code", stringName(usageLabel(code)))
            if (code != UsageCode.Unknown) assertWorded("usage detail $code", stringName(assertNotNullRes(usageDetail(code), "usage detail $code")))
        }
    }

    @Test fun everyPoolCodeAndPaceVerdictIsWorded() {
        for (code in PoolCode.entries) when (val text = poolLabel(code)) {
            is PoolText.Plain -> assertWorded("pool $code", stringName(text.res))
            is PoolText.Counted -> assertWorded("pool $code", pluralsName(text.res))
        }
        for (verdict in PaceVerdict.entries) assertWorded("pace $verdict", stringName(paceLabel(verdict)))
    }

    @Test fun proofGapsBoundReasonsAndNotesAreWorded() {
        for (gap in PROOF_GAP_CODES + listOf(null, "new_gap")) assertWorded("proof gap $gap", stringName(proofGapText(gap)))
        for (reason in BOUND_REASONS + listOf(null)) assertWorded("bound $reason", stringName(assertNotNullRes(boundReason(reason), "bound $reason")))
        for (note in NOTE_CODES) assertWorded("note $note", stringName(assertNotNullRes(noteText(note), "note $note")))
        // Distinct proof-gap words for the known codes.
        assertEquals(PROOF_GAP_CODES.size, PROOF_GAP_CODES.map { proofGapText(it) }.toSet().size)
    }

    @Test fun everyAccountActionErrorHasASentenceInBothLanguages() {
        val errors = listOf(
            AppError.Offline, AppError.Tls, AppError.Timeout, AppError.Forbidden("forbidden"), AppError.NotFound(null), AppError.RateLimited(5),
            AppError.Rejected(422, "validation_error"), AppError.Rejected(400, null), AppError.Server(503, null), AppError.Local(IllegalStateException()),
            AppError.Conflict(null), AppError.Conflict("something_new"),
        ) + DRAIN_CODES.map { AppError.Conflict(it) }
        errors.forEach { assertWorded("error $it", stringName(accountActionErrorRes(it))) }
        // Each drain code reads differently from the generic conflict and from the others.
        val drain = DRAIN_CODES.map { accountActionErrorRes(AppError.Conflict(it)) }
        assertEquals(DRAIN_CODES.size, drain.toSet().size)
        assertTrue(drain.none { it == accountActionErrorRes(AppError.Conflict("other")) })
        assertEquals(R.string.quotas_error_range, accountActionErrorRes(AppError.Rejected(422, null)))
        assertEquals(R.string.quotas_error_forbidden, accountActionErrorRes(AppError.Forbidden(null)))
    }

    @Test fun aVerificationIsOkOnTheLiveCheckAndOtherwiseCarriesTheServersReason() {
        fun result(json: String) = io.uggs.orchestrator.core.model.AppJson.decodeFromString(io.uggs.orchestrator.core.model.VerifyResponse.serializer(), json)
        assertEquals(VerifyOutcome(true, null), verifyOutcome(result("""{"account_id":1,"live_check":{"ok":true,"reason":"fine"}}""")))
        assertEquals(VerifyOutcome(false, "token rejected"), verifyOutcome(result("""{"account_id":1,"live_check":{"ok":false,"reason":"token rejected"},"reason":"x"}""")))
        assertEquals(VerifyOutcome(false, "x"), verifyOutcome(result("""{"account_id":1,"verification_state":"fail","reason":"x"}""")))
        assertEquals(VerifyOutcome(true, null), verifyOutcome(result("""{"account_id":1,"verification_state":"ok"}""")))
        assertEquals(VerifyOutcome(false, null), verifyOutcome(result("""{"account_id":1}""")))
    }

    @Test fun englishAndGermanDefineTheSameStrings() {
        assertEquals(english - german, emptySet<String>())
        assertEquals(german - english, emptySet<String>())
    }

    private fun assertNotNullRes(id: Int?, what: String): Int { assertNotNull("$what has no resource", id); return id!! }

    @Test fun aResetBeyondSixDaysShowsItsDateNotAWeekday() {
        val zone = java.time.ZoneId.of("Europe/Berlin")
        val now = java.time.Instant.parse("2026-11-30T13:00:00Z").toEpochMilli()
        val inThreeDays = now + 3 * 86_400_000L
        val inNineteenDays = now + 19 * 86_400_000L
        assertEquals(QuotaTimes.weekdayTime(inThreeDays, java.util.Locale.GERMANY, zone), QuotaTimes.resetAt(inThreeDays, now, java.util.Locale.GERMANY, zone))
        assertEquals("19.12.2026", QuotaTimes.resetAt(inNineteenDays, now, java.util.Locale.GERMANY, zone))
    }

    private companion object {
        val DRAIN_CODES = listOf(
            "account_drain_unsupported_engine", "account_drain_unavailable", "account_drain_reserve", "account_drain_unsupported_period", "account_drain_no_reading",
            "account_drain_at_target", "account_drain_target_unproven", "account_drain_exists", "account_drain_changed", "account_drain_provider_limit",
        )
    }
}
