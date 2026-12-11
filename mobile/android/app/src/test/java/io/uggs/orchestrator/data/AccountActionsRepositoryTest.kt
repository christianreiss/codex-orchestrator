package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.model.QuotaPolicy
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.error
import io.uggs.orchestrator.support.MockApi.Companion.ok
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The account write routes (operator decision 2026-12-11): each one sends its method, path, body and stable
 * `Idempotency-Key`, shows the change at once, and reads the accounts again afterwards.
 */
class AccountActionsRepositoryTest {
    private val api = MockApi()
    @After fun close() = api.close()

    private val manager = Me(capabilities = listOf("admin.read", "auth.read_metadata", "auth.manage"), companionApi = 2, accountsProtocol = 1, accountActionsProtocol = 1)
    private fun list(state4: String = "enabled", drain4: String = "null", drain5: String = "null") =
        ok("""{"engines":[{"engine":"claude","accounts":[{"id":4,"label":"alpha","state":"$state4","drain":$drain4,"drain_max_percent":90,"reserve_configured_percent":5},
            {"id":5,"label":"beta","state":"enabled","drain":$drain5,"drain_max_percent":90}]}]}""")

    private suspend fun repo(): AccountsRepository {
        api.on("GET /accounts", list())
        return AccountsRepository(api.client(), { manager }, { 1L }).also { it.refresh(RefreshReason.Start) }
    }

    private fun reads() = api.calls("GET /accounts").size
    private fun account(repo: AccountsRepository, id: Long) = repo.accounts.value.data!!.snapshot.engines.single().accounts.first { it.id == id }

    @Test fun pauseAndResumePatchTheStateWithTheCallersKey() = runBlocking {
        val repo = repo()
        assertEquals(1, reads())
        api.on("PATCH /accounts/4", ok("""{"status":"ok","state":"paused","state_changed":true,"reserve_percent":5,"reserve_changed":false}"""))
        api.on("GET /accounts", list(state4 = "paused"))
        val result = repo.patch(4, "paused", null, "key-pause")
        assertTrue((result as ApiResult.Ok).value.stateChanged)
        val sent = api.calls("PATCH /accounts/4").single()
        assertEquals("key-pause", sent.getHeader("Idempotency-Key"))
        assertEquals("""{"state":"paused"}""", sent.body.readUtf8())
        assertEquals(2, reads())
        assertEquals("paused", account(repo, 4).state)
        repo.patch(4, "enabled", null, "key-resume")
        assertEquals("""{"state":"enabled"}""", api.calls("PATCH /accounts/4").last().body.readUtf8())
        assertEquals(3, reads())
    }

    @Test fun theReserveIsSentAlone() = runBlocking {
        val repo = repo()
        api.on("PATCH /accounts/4", ok("""{"status":"ok","state":"enabled","state_changed":false,"reserve_percent":15,"reserve_changed":true}"""))
        repo.patch(4, null, 15, "key-reserve")
        assertEquals("""{"reserve_percent":15}""", api.calls("PATCH /accounts/4").single().body.readUtf8())
        assertEquals(2, reads())
    }

    @Test fun startingADrainSendsTargetAndOverdriveAndEndsTheSupersededOne() = runBlocking {
        api.on("GET /accounts", list(drain5 = """{"target_percent":70,"overdrive":false,"phase":"open","started_at":"2026-12-11T10:00:00Z"}"""))
        val repo = AccountsRepository(api.client(), { manager }, { 1L }).also { it.refresh(RefreshReason.Start) }
        assertEquals(70, account(repo, 5).drain!!.targetPercent)
        api.on("POST /accounts/4/drain", ok("""{"account_id":4,"drain":{"target_percent":85,"overdrive":true,"phase":"open","started_at":"2026-12-11T11:00:00Z"},
            "superseded":[{"account_id":5,"account_label":"beta"}]}"""))
        val result = repo.startDrain(4, 85, true, "key-drain") as ApiResult.Ok
        assertEquals(listOf(5L), result.value.superseded.map { it.accountId })
        val sent = api.calls("POST /accounts/4/drain").single()
        assertEquals("key-drain", sent.getHeader("Idempotency-Key"))
        assertEquals("""{"target_percent":85,"overdrive":true}""", sent.body.readUtf8())
        assertEquals(2, reads())
    }

    @Test fun stoppingADrainIsADeleteWithItsKey() = runBlocking {
        val repo = repo()
        api.on("DELETE /accounts/4/drain", ok("""{"account_id":4,"drain":null}"""))
        val result = repo.stopDrain(4, "key-stop") as ApiResult.Ok
        assertNull(result.value.drain)
        assertEquals("key-stop", api.calls("DELETE /accounts/4/drain").single().getHeader("Idempotency-Key"))
        assertEquals(2, reads())
    }

    @Test fun verifyPostsAnEmptyBodyAndDecodesTheCheck() = runBlocking {
        val repo = repo()
        api.on("POST /accounts/4/verify", ok("""{"account_id":4,"verification_state":"ok","reason":null,"probe":{"ok":true},
            "live_check":{"ok":true,"code":"ok","reason":null},"usage":{"outcome":"read","reason":null}}"""))
        val result = repo.verify(4, "key-verify") as ApiResult.Ok
        assertTrue(result.value.liveCheck!!.ok)
        assertEquals("read", result.value.usage!!.outcome)
        val sent = api.calls("POST /accounts/4/verify").single()
        assertEquals("key-verify", sent.getHeader("Idempotency-Key"))
        assertEquals("{}", sent.body.readUtf8())
        assertEquals(2, reads())
    }

    @Test fun theQuotaPolicyIsReadAndWrittenWithExplicitNulls() = runBlocking {
        val repo = repo()
        val policy = """{"defaults":{"unlimited":false,"short_warn_percent":80,"long_warn_percent":90,"short_auto_resume":true,"long_auto_resume":false},
            "override":null,"effective":{"unlimited":false,"short_warn_percent":80,"long_warn_percent":90,"short_auto_resume":true,"long_auto_resume":false}}"""
        api.on("GET /accounts/4/quota-policy", ok(policy))
        val read = (repo.quotaPolicy(4) as ApiResult.Ok).value
        assertNull(read.override)
        assertEquals(80, read.defaults.shortWarnPercent)
        assertEquals(1, reads())

        api.on("PUT /accounts/4/quota-policy", ok(policy))
        repo.setQuotaPolicy(4, null, "key-defaults")
        val toDefaults = api.calls("PUT /accounts/4/quota-policy").single()
        assertEquals("key-defaults", toDefaults.getHeader("Idempotency-Key"))
        assertEquals("""{"policy":null}""", toDefaults.body.readUtf8())

        repo.setQuotaPolicy(4, QuotaPolicy(unlimited = false, shortWarnPercent = null, longWarnPercent = 95, shortAutoResume = true, longAutoResume = false), "key-set")
        assertEquals("""{"policy":{"unlimited":false,"short_warn_percent":null,"long_warn_percent":95,"short_auto_resume":true,"long_auto_resume":false}}""",
            api.calls("PUT /accounts/4/quota-policy").last().body.readUtf8())
        assertEquals(3, reads())
    }

    @Test fun aRefusedWriteIsReportedAndStillReadsAgain() = runBlocking {
        val repo = repo()
        api.on("POST /accounts/4/drain", error(409, "account_drain_reserve"))
        val failure = (repo.startDrain(4, 80, false, "key-x") as ApiResult.Err).error
        assertTrue(failure is AppError.Conflict)
        assertEquals("account_drain_reserve", failure.errorCode)
        assertEquals(2, reads())
        api.on("PATCH /accounts/4", error(403, "forbidden"))
        assertTrue((repo.patch(4, "paused", null, "key-y") as ApiResult.Err).error is AppError.Forbidden)
        assertFalse(account(repo, 4).state == "paused")
    }
}
