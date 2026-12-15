package io.uggs.orchestrator.feature.quotas

import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.res.stringResource
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.VerifyResponse
import io.uggs.orchestrator.core.network.AppError

/** The server's 409 codes of the drain route, each with its own sentence. */
private val DRAIN_ERRORS = mapOf(
    "account_drain_unsupported_engine" to R.string.quotas_error_drain_unsupported_engine,
    "account_drain_unavailable" to R.string.quotas_error_drain_unavailable,
    "account_drain_reserve" to R.string.quotas_error_drain_reserve,
    "account_drain_unsupported_period" to R.string.quotas_error_drain_unsupported_period,
    "account_drain_no_reading" to R.string.quotas_error_drain_no_reading,
    "account_drain_at_target" to R.string.quotas_error_drain_at_target,
    "account_drain_target_unproven" to R.string.quotas_error_drain_target_unproven,
    "account_drain_exists" to R.string.quotas_error_drain_exists,
    "account_drain_changed" to R.string.quotas_error_drain_changed,
    // The provider refused the account at its weekly limit; nothing was started or ended (2026-12-15).
    "account_drain_provider_limit" to R.string.quotas_error_drain_provider_limit,
)

/** The sentence for a failed account action (pure, so the code table is unit tested). */
@StringRes fun accountActionErrorRes(error: AppError): Int = when {
    error is AppError.Offline || error is AppError.Tls -> R.string.quotas_error_offline
    error is AppError.Timeout -> R.string.quotas_error_timeout
    error is AppError.Forbidden -> R.string.quotas_error_forbidden
    error is AppError.NotFound -> R.string.quotas_error_not_found
    error is AppError.RateLimited -> R.string.quotas_error_rate_limited
    error is AppError.Conflict -> DRAIN_ERRORS[error.errorCode] ?: R.string.quotas_error_conflict
    error is AppError.Rejected && error.status == 422 -> R.string.quotas_error_range
    (error.httpStatus ?: 0) >= 500 || error is AppError.Local -> R.string.quotas_error_server
    else -> R.string.quotas_error_other
}

@Composable @ReadOnlyComposable
fun accountActionErrorText(error: AppError): String = stringResource(accountActionErrorRes(error))

/** What a verification said: [ok], else the server's [reason] (its own words, best effort). */
data class VerifyOutcome(val ok: Boolean, val reason: String?)

fun verifyOutcome(result: VerifyResponse): VerifyOutcome {
    val ok = result.liveCheck?.ok ?: (result.verificationState?.lowercase() in setOf("ok", "verified", "valid"))
    val reason = listOf(result.liveCheck?.reason, result.reason, result.usage?.reason).firstOrNull { !it.isNullOrBlank() }
    return VerifyOutcome(ok, if (ok) null else reason)
}
