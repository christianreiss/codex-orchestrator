package io.uggs.orchestrator.feature.pairing

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Carried from 0.x `PairingTest` (3 cases) plus the error reasons and pasted whitespace. */
class PairingTest {
    private val token = "a".repeat(64)
    private fun code(server: String) = """{"version":1,"server":"$server","token":"$token"}"""
    private fun reason(raw: String) = runCatching { PairingCode.parse(raw) }.exceptionOrNull().let { (it as? PairingCodeException)?.reason }

    @Test fun acceptsHttpsOrigin() {
        assertEquals(PairingCode("https://fleet.example:8443", token), PairingCode.parse(code("https://fleet.example:8443")))
    }

    @Test fun rejectsUnsafeAddresses() {
        listOf("http://fleet.example", "https://user:pass@fleet.example", "https://fleet.example/path", "https://fleet.example#token", "https://fleet.example?x=1").forEach { url ->
            assertTrue(url, runCatching { PairingCode.parse(code(url)) }.isFailure)
            assertEquals(url, PairingCodeError.UnsafeServer, reason(code(url)))
        }
    }

    @Test fun rejectsMalformedOrFutureCodes() {
        listOf("not json", code("https://fleet.example").replace("\"version\":1", "\"version\":2"), code("https://fleet.example").replace(token, "x")).forEach {
            assertTrue(runCatching { PairingCode.parse(it) }.isFailure)
        }
    }

    @Test fun reasonsTellExpiredFormatsFromBrokenText() {
        assertEquals(PairingCodeError.NotACode, reason("not json"))
        assertEquals(PairingCodeError.NotACode, reason(""))
        assertEquals(PairingCodeError.NotACode, reason("x".repeat(PairingCode.MAX_LENGTH)))
        assertEquals(PairingCodeError.Unsupported, reason(code("https://fleet.example").replace("\"version\":1", "\"version\":2")))
        assertEquals(PairingCodeError.InvalidToken, reason(code("https://fleet.example").replace(token, "A".repeat(64))))
    }

    @Test fun pastedWhitespaceIsIgnoredAndTheHostIsShown() {
        val parsed = PairingCode.parse("\n  " + code("https://orchestrator.example.org/") + "\n")
        assertEquals("https://orchestrator.example.org", parsed.server)
        assertEquals("orchestrator.example.org", parsed.host)
        assertTrue("the token never appears in logs", token !in parsed.toString())
    }
}
