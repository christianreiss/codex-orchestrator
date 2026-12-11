package io.uggs.orchestrator.core.model

import androidx.compose.runtime.Immutable
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * The account write routes (`/companion/v1/accounts/{id}…`, `auth.manage`, `/me.account_actions_protocol` 1).
 * Every request field is optional on the wire: [AppJson] omits nulls, so only what the operator changed is sent.
 */

/** `PATCH /accounts/{id}`: `state` is `enabled` or `paused`, `reserve_percent` 0..50. */
@Immutable
@Serializable
data class AccountPatchRequest(
    val state: String? = null,
    @SerialName("reserve_percent") val reservePercent: Int? = null,
)

@Immutable
@Serializable
data class AccountPatchResponse(
    val status: String? = null,
    val state: String? = null,
    @SerialName("state_changed") val stateChanged: Boolean = false,
    @SerialName("reserve_percent") val reservePercent: Int? = null,
    @SerialName("reserve_changed") val reserveChanged: Boolean = false,
)

/** `POST /accounts/{id}/drain`. */
@Immutable
@Serializable
data class DrainRequest(
    @SerialName("target_percent") val targetPercent: Int? = null,
    val overdrive: Boolean? = null,
)

@Immutable
@Serializable
data class SupersededDrain(
    @SerialName("account_id") val accountId: Long = 0,
    @SerialName("account_label") val accountLabel: String? = null,
)

/** `POST` and `DELETE /accounts/{id}/drain`: [drain] is null after a stop. */
@Immutable
@Serializable
data class DrainResponse(
    @SerialName("account_id") val accountId: Long = 0,
    val drain: AccountDrain? = null,
    val superseded: List<SupersededDrain> = emptyList(),
)

@Immutable
@Serializable
data class LiveCheck(val ok: Boolean = false, val code: String? = null, val reason: String? = null)

@Immutable
@Serializable
data class VerifyUsage(val outcome: String? = null, val reason: String? = null)

/** `POST /accounts/{id}/verify`. */
@Immutable
@Serializable
data class VerifyResponse(
    @SerialName("account_id") val accountId: Long = 0,
    @SerialName("verification_state") val verificationState: String? = null,
    val reason: String? = null,
    val probe: JsonElement? = null,
    @SerialName("live_check") val liveCheck: LiveCheck? = null,
    val usage: VerifyUsage? = null,
)

/** One account's quota policy; `null` warn percents mean "no warning" for that window. */
@Immutable
@Serializable
data class QuotaPolicy(
    val unlimited: Boolean = false,
    @SerialName("short_warn_percent") val shortWarnPercent: Int? = null,
    @SerialName("long_warn_percent") val longWarnPercent: Int? = null,
    @SerialName("short_auto_resume") val shortAutoResume: Boolean = false,
    @SerialName("long_auto_resume") val longAutoResume: Boolean = false,
)

/** `GET` and `PUT /accounts/{id}/quota-policy`: [override] is null while the account uses the engine defaults. */
@Immutable
@Serializable
data class QuotaPolicyResponse(
    val defaults: QuotaPolicy = QuotaPolicy(),
    val override: QuotaPolicy? = null,
    val effective: QuotaPolicy = QuotaPolicy(),
)

/**
 * The `PUT` body. Built by hand because [AppJson] omits nulls and the server wants them: `{"policy":null}` means
 * "use the engine defaults", and a missing warn percent is an explicit `null` ("no warning").
 */
fun quotaPolicyBody(policy: QuotaPolicy?): JsonObject = JsonObject(mapOf("policy" to (policy?.let { p ->
    JsonObject(mapOf(
        "unlimited" to JsonPrimitive(p.unlimited),
        "short_warn_percent" to (p.shortWarnPercent?.let { JsonPrimitive(it) } ?: JsonNull),
        "long_warn_percent" to (p.longWarnPercent?.let { JsonPrimitive(it) } ?: JsonNull),
        "short_auto_resume" to JsonPrimitive(p.shortAutoResume),
        "long_auto_resume" to JsonPrimitive(p.longAutoResume),
    ))
} ?: JsonNull)))
