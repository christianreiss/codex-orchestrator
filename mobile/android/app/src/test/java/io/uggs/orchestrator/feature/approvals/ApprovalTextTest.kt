package io.uggs.orchestrator.feature.approvals

import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.network.AppError
import org.junit.Assert.assertEquals
import org.junit.Test
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

class ApprovalTextTest {
    @Test fun eightHoursIsTheDefaultAndOneOfTheChoices() {
        // One access default on every surface: the console allows for 8 hours too (review 2, P1-10).
        assertEquals(480, APPROVAL_DEFAULT_MINUTES)
        assertEquals(listOf(15, 60, 480), APPROVAL_DURATIONS)
        assertEquals(true, APPROVAL_DEFAULT_MINUTES in APPROVAL_DURATIONS)
    }

    @Test fun theHostWaitsWholeMinutesNeverSeconds() {
        // "Waits 10 more minutes", never "9m 59s" or a "0s" (slop review A-6).
        assertEquals(10, waitMinutes(10 * 60_000L))
        assertEquals(10, waitMinutes(9 * 60_000L + 59_000L))
        assertEquals(9, waitMinutes(9 * 60_000L - 1_000L))
        assertEquals(1, waitMinutes(59_000L))
        assertEquals(1, waitMinutes(1L))
        assertEquals(1, waitMinutes(0L))
        assertEquals(90, waitMinutes(90 * 60_000L))
    }

    @Test fun theDefaultIsTheContractValue() {
        // When the shared contract is in the tree, it is the source: `access.allow.default_minutes`.
        val file = generateSequence(java.io.File(System.getProperty("user.dir")).absoluteFile) { it.parentFile }
            .map { java.io.File(it, "docs/contracts/status-terms.json") }.firstOrNull { it.isFile } ?: return
        val allow = kotlinx.serialization.json.Json.parseToJsonElement(file.readText()).jsonObject
            .getValue("groups").jsonObject.getValue("access").jsonObject.getValue("allow").jsonObject
        assertEquals(APPROVAL_DEFAULT_MINUTES, allow.getValue("default_minutes").jsonPrimitive.int)
    }

    @Test fun everyFailureKindGetsItsOwnCompleteSentence() {
        assertEquals(R.string.approval_error_offline, approvalErrorRes(AppError.Offline))
        assertEquals(R.string.approval_error_offline, approvalErrorRes(AppError.Tls))
        assertEquals(R.string.approval_error_timeout, approvalErrorRes(AppError.Timeout))
        assertEquals(R.string.approval_error_forbidden, approvalErrorRes(AppError.Forbidden("forbidden")))
        assertEquals(R.string.approval_error_forbidden, approvalErrorRes(AppError.Unauthorized(null)))
        assertEquals(R.string.approval_error_rate_limited, approvalErrorRes(AppError.RateLimited(null)))
        assertEquals(R.string.approval_error_server, approvalErrorRes(AppError.Server(503, null)))
        assertEquals(R.string.approval_error_other, approvalErrorRes(AppError.Rejected(422, "invalid")))
        assertEquals(R.string.approval_error_other, approvalErrorRes(AppError.Local(IllegalStateException())))
    }
}
