package io.uggs.orchestrator.data

import io.uggs.orchestrator.core.live.AuthVerdict
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.store.MemoryStore
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.error
import io.uggs.orchestrator.support.MockApi.Companion.ok
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MeRepositoryTest {
    private val api = MockApi()
    private val flags = MemoryStore()
    private var firebase = mutableListOf<String?>()
    private val repo = MeRepository(api.client(), { 1L }, flags) { firebase += it?.toString() }

    @After fun close() = api.close()

    private fun me(api: Int = 2, extra: String = "") =
        ok("""{"device_id":"d1","capabilities":["admin.read"],"companion_api":$api,"push_protocol":1$extra}""")

    @Test fun aSupportedServerIsOk() = runBlocking {
        api.on("GET /me", me())
        repo.refresh(RefreshReason.Start)
        assertEquals(SessionHealth.Ok, repo.health.value)
        assertEquals("d1", repo.current?.deviceId)
        assertTrue(repo.current!!.can("admin.read"))
    }

    @Test fun companionApiBelowTwoIsServerTooOld() = runBlocking {
        api.on("GET /me", me(api = 1))
        repo.refresh(RefreshReason.Start)
        assertEquals(SessionHealth.ServerTooOld, repo.health.value)
    }

    @Test fun anAbsentCompanionApiIsTooOld() = runBlocking {
        api.on("GET /me", ok("""{"device_id":"d1","capabilities":[]}"""))
        repo.refresh(RefreshReason.Start)
        assertEquals(SessionHealth.ServerTooOld, repo.health.value)
    }

    @Test fun revokeNeedsTwoConsecutiveDeviceRevokedAnswers() = runBlocking {
        api.on("GET /me", error(401, "device_revoked"), error(401, "device_revoked"))
        assertEquals(AuthVerdict.Revoked, repo.verify())
        assertEquals(SessionHealth.Revoked, repo.health.value)
        assertEquals(2, api.calls("GET /me").size)
    }

    @Test fun aSingleRevokedAnswerFollowedBySuccessKeepsTheSession() = runBlocking {
        api.on("GET /me", error(401, "device_revoked"), me())
        assertEquals(AuthVerdict.Valid, repo.verify())
        assertEquals(SessionHealth.Ok, repo.health.value)
    }

    @Test fun anotherUnauthorizedIsUnverifiedNotRevoked() = runBlocking {
        api.on("GET /me", error(401, "unauthorized"))
        assertEquals(AuthVerdict.Unverified, repo.verify())
        assertEquals(SessionHealth.Unverified, repo.health.value)
        assertEquals(1, api.calls("GET /me").size)
    }

    @Test fun apiDisabledIsServiceDisabled() = runBlocking {
        api.on("GET /me", error(503, "api_disabled"))
        repo.refresh(RefreshReason.Start)
        assertEquals(SessionHealth.ServiceDisabled, repo.health.value)
    }

    @Test fun aServerErrorKeepsTheLastVerdictAndData() = runBlocking {
        api.on("GET /me", me(), error(500, "internal"))
        repo.refresh(RefreshReason.Start)
        repo.refresh(RefreshReason.Live)
        assertEquals(SessionHealth.Ok, repo.health.value)
        assertNotNull(repo.current)
        assertNotNull(repo.me.value.error)
    }

    @Test fun aFirebaseChangeIsReportedButTheFirstReadIsNot() = runBlocking {
        api.on("GET /me", me(extra = ""","firebase":{"project_id":"a"}"""), me(extra = ""","firebase":{"project_id":"a"}"""), me(extra = ""","firebase":{"project_id":"b"}"""))
        repeat(3) { repo.refresh(RefreshReason.Live) }
        assertEquals(listOf("""{"project_id":"b"}"""), firebase)
    }

    @Test fun pushProtocolFiveIsSentOncePerDevice() = runBlocking {
        api.on("PATCH /device", ok("{}"))
        assertTrue(repo.registerPush("d1", "fcm") is ApiResult.Ok)
        repo.registerPush("d1", "fcm2")
        val bodies = api.calls("PATCH /device").map { it.body.readUtf8() }
        assertTrue(bodies[0].contains("\"push_protocol\":6"))
        assertTrue(!bodies[1].contains("push_protocol"))
        assertTrue(bodies[1].contains("\"fcm_token\":\"fcm2\""))
    }

    @Test fun anOlderServerGetsTheHighestProtocolItKnows() = runBlocking {
        api.on("PATCH /device", error(400, "invalid_push_protocol"), ok("{}"))
        assertTrue(repo.registerPush("d1", "fcm") is ApiResult.Ok)
        assertTrue(api.calls("PATCH /device")[1].body.readUtf8().contains("\"push_protocol\":5"))
        // Not marked as sent: the next registration asks for 6 again (the server may have been updated).
        repo.registerPush("d1", "fcm")
        assertTrue(api.calls("PATCH /device")[2].body.readUtf8().contains("\"push_protocol\":6"))
    }

    @Test fun anInvalidPushProtocolRetriesWithoutIt() = runBlocking {
        api.on("PATCH /device", error(400, "invalid_push_protocol"), error(400, "invalid_push_protocol"), error(400, "invalid_push_protocol"), error(400, "invalid_push_protocol"), error(400, "invalid_push_protocol"), ok("{}"))
        assertTrue(repo.registerPush("d1", "fcm") is ApiResult.Ok)
        assertTrue(!api.calls("PATCH /device")[5].body.readUtf8().contains("push_protocol"))
    }

    @Test fun clearingTheVisibleConversationSendsAnExplicitNull() = runBlocking {
        api.on("PATCH /device", ok("{}"))
        repo.setVisibleConversation(null)
        repo.setVisibleConversation("s1")
        val bodies = api.calls("PATCH /device").map { it.body.readUtf8() }
        assertEquals("""{"visible_session_id":null}""", bodies[0])
        assertEquals("""{"visible_session_id":"s1"}""", bodies[1])
    }

    @Test fun everyWriteCarriesAnIdempotencyKey() = runBlocking {
        api.on("PATCH /device", ok("{}"))
        repo.setVisibleConversation("s1")
        assertNotNull(api.calls("PATCH /device").single().getHeader("Idempotency-Key"))
        assertNull(api.calls("PATCH /device").single().getHeader("X-Unused"))
    }
}
