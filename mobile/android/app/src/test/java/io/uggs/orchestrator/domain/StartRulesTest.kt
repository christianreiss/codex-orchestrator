package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.model.PermissionModeRequest
import io.uggs.orchestrator.core.model.StartRequest
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.domain.Fixtures.agent
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The start, plan and stop cases of 0.x ToolsModelsTest (workflow, schedule and project cases went with the feature). */
class StartRulesTest {
    private fun host(modes: String) = AppJson.decodeFromString(Host.serializer(),
        """{"host_id":1,"engines":["codex","claude","grok","kimi"],"permission_modes":$modes}""")

    private fun session(mode: String = "plan", status: String = "idle", prompt: String? = null): AgentSession =
        agent("""{"id":"s","daemon_session":true,"permission_mode":"$mode","remote_status":"$status"${prompt?.let { ",\"pending_prompt\":$it" } ?: ""}}""")
    private val manage = setOf("agent_messaging.manage", "agent_portal.manage", "agent_portal.reveal_transcript")

    private fun body(request: StartRequest): JsonObject = AppJson.encodeToJsonElement(StartRequest.serializer(), request).jsonObject

    @Test fun planIsOfferedOnlyWhereTheHostListsIt() {
        val h = host("""{"codex":["default"],"claude":["default","plan"],"grok":["default"],"kimi":["default"]}""")
        assertEquals(PlanAvailability.ENGINE_UNSUPPORTED, planAvailability(h, "codex"))
        assertEquals(PlanAvailability.OFFERED, planAvailability(h, "claude"))
        assertEquals(PlanAvailability.HOST_UNSUPPORTED, planAvailability(h, "grok"))
        // Kimi Code has no plan mode at all (0.x read it as an old daemon).
        assertEquals(PlanAvailability.ENGINE_UNSUPPORTED, planAvailability(h, "kimi"))
        assertEquals(PlanAvailability.HOST_UNSUPPORTED, planAvailability(AppJson.decodeFromString(Host.serializer(), """{"engines":["claude"]}"""), "claude"))
        assertEquals("fleet-view hosts use `id`", 7L, AppJson.decodeFromString(Host.serializer(), """{"id":7,"host_id":1}""").hostId)
    }

    @Test fun planStartNeedsATaskAndOnlyPlanSendsTheMode() {
        assertEquals(StartProblem.PLAN_NEEDS_TASK, planStartProblem(true, "  "))
        assertNull(planStartProblem(true, "do it"))
        assertNull(planStartProblem(false, ""))
        val plan = body(startRequest(1, "claude", " task ", "", "", true, "u"))
        assertEquals("plan", plan.getValue("permission_mode").jsonPrimitive.content)
        assertEquals("task", plan.getValue("task").jsonPrimitive.content)
        assertFalse("an empty cwd is not sent", "cwd" in plan)
        val plain = body(startRequest(1, "codex", "task", "t", " /srv ", false, "u"))
        assertFalse(plain.containsKey("permission_mode"))
        assertEquals("/srv", plain.getValue("cwd").jsonPrimitive.content)
        assertEquals("u", plain.getValue("client_message_id").jsonPrimitive.content)
        assertEquals("1", plain.getValue("host_id").jsonPrimitive.content)
        assertEquals(PlanStartError.ENGINE, planStartError(422, "permission_mode_engine_unsupported"))
        assertEquals(PlanStartError.HOST, planStartError(409, "permission_mode_unsupported"))
        assertNull(planStartError(422, "validation_failed"))
    }

    @Test fun planBannerVisibilityFollowsModeStatusAndPermissions() {
        assertEquals(PlanBanner.HIDDEN, planBanner(null, manage, true))
        assertEquals(PlanBanner.HIDDEN, planBanner(session(mode = "default"), manage, true))
        assertEquals(PlanBanner.HIDDEN, planBanner(session(status = "closed"), manage, true))
        assertEquals(PlanBanner.HIDDEN, planBanner(agent("""{"id":"s","permission_mode":"plan"}"""), manage, true))
        assertEquals(PlanBanner.READY, planBanner(session(), manage, true))
        assertEquals(PlanBanner.READY, planBanner(session(status = "waiting"), manage, true))
        assertEquals(PlanBanner.WORKING, planBanner(session(status = "running"), manage, true))
        assertEquals(PlanBanner.WORKING, planBanner(session(), manage, false))
        assertEquals(PlanBanner.WORKING, planBanner(session(), manage, true, busy = true))
        assertEquals(PlanBanner.WORKING, planBanner(session(), manage - "agent_portal.manage", true))
    }

    @Test fun planPromptIsAnsweredOnlyWhenItOffersApprove() {
        val plan = """{"id":"p1","question":"Plan?","choices":[{"label":"Approve","value":"approve"},{"label":"Reject","value":"reject"}]}"""
        assertEquals("p1", planPromptId(session(prompt = plan)))
        assertEquals("p3", planPromptId(session(prompt = """{"id":"p3","options":["Approve","Reject"]}""")))
        assertNull(planPromptId(session(prompt = """{"id":"p2","choices":[{"label":"Yes","value":"yes"}]}""")))
        assertNull(planPromptId(session()))
        val request = planApprovalRequest("uuid", "p1")
        assertEquals(PermissionModeRequest(mode = "default", clientMessageId = "uuid", promptId = "p1"), request)
        val encoded = AppJson.encodeToJsonElement(PermissionModeRequest.serializer(), request).jsonObject
        assertEquals("p1", encoded.getValue("prompt_id").jsonPrimitive.content)
        assertEquals("uuid", encoded.getValue("client_message_id").jsonPrimitive.content)
        assertFalse(AppJson.encodeToJsonElement(PermissionModeRequest.serializer(), planApprovalRequest("uuid", null)).jsonObject.containsKey("prompt_id"))
    }

    @Test fun planApprovalIdIsStablePerTapAndDroppedAfterADefiniteAnswer() {
        var n = 0
        val approvals = PlanApprovals { "id-${++n}" }
        assertEquals("id-1", approvals.idFor("s"))
        assertEquals("id-1", approvals.idFor("s"))
        approvals.settle("s", null)
        assertEquals("id-1", approvals.idFor("s"))
        approvals.settle("s", 503)
        assertEquals("id-1", approvals.idFor("s"))
        approvals.settle("s", 409)
        assertEquals("id-2", approvals.idFor("s"))
        approvals.done("s")
        assertEquals("id-3", approvals.idFor("s"))
        assertEquals(PlanApprovalError.CONFLICT, planApprovalError(409))
        assertEquals(PlanApprovalError.REJECTED, planApprovalError(422))
        assertEquals(PlanApprovalError.FORBIDDEN, planApprovalError(403))
        assertEquals(PlanApprovalError.GONE, planApprovalError(404))
        assertNull(planApprovalError(500))
    }

    @Test fun stopIsOfferedForLiveOwnRemoteSessions() {
        assertTrue(canStopSession(session(status = "running"), true, manage, true))
        assertTrue(canStopSession(session(status = "queued"), true, manage, true))
        assertFalse(canStopSession(session(status = "closed"), true, manage, true))
        assertFalse(canStopSession(session(status = "stopping"), true, manage, true))
        assertFalse(canStopSession(session(), false, manage, true))
        assertFalse(canStopSession(session(), true, emptySet(), true))
        assertFalse(canStopSession(session(), true, manage, false))
        assertFalse(canStopSession(agent("""{"id":"s","remote_status":"idle"}"""), true, manage, true))
        assertFalse(canStopSession(null, true, manage, true))
    }

    @Test fun startOutcomeSeparatesDefinitiveRefusalsFromUnknownResults() {
        for (error in listOf(AppError.Rejected(400, "validation_failed"), AppError.Forbidden("agent_portal.manage"), AppError.NotFound("host_not_found"),
            AppError.Conflict("no_free_slot"), AppError.Rejected(422, "permission_mode_engine_unsupported"), AppError.Unauthorized("device_revoked"))) {
            assertEquals(error.toString(), StartOutcome.DEFINITIVE, startOutcome(error))
        }
        for (error in listOf(AppError.Rejected(408, null), AppError.RateLimited(5), AppError.Server(503, "api_disabled"), AppError.Server(500, null),
            AppError.Offline, AppError.Timeout, AppError.Tls, AppError.Local(IllegalStateException("no body")))) {
            assertEquals(error.toString(), StartOutcome.UNKNOWN, startOutcome(error))
        }
    }

    @Test fun spawningNeedsMessagingAndAllPortalPermissions() {
        val all = manage + "agent_portal.read"
        assertTrue(canSpawn(all))
        for (missing in all) assertFalse(missing, canSpawn(all - missing))
        assertTrue(isPlanSession(session(status = "waiting")))
        assertFalse(isPlanSession(session(status = "failed")))
    }
}
