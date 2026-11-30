package io.uggs.orchestrator.feature.approvals

import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.network.AppError
import org.junit.Assert.assertEquals
import org.junit.Test

class ApprovalTextTest {
    @Test fun countdownShowsMinutesAndSeconds() {
        assertEquals("0:00", countdown(-5_000))
        assertEquals("0:42", countdown(42_400))
        assertEquals("4:05", countdown(245_000))
        assertEquals("1:02:05", countdown(3_725_000))
    }

    @Test fun oneHourIsTheDefaultAndOneOfTheChoices() {
        assertEquals(60, APPROVAL_DEFAULT_MINUTES)
        assertEquals(listOf(15, 60, 480), APPROVAL_DURATIONS)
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
