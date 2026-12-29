package io.uggs.orchestrator.core.model

import androidx.compose.runtime.Immutable
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * `GET /companion/v1/accounts` (S9; `admin.read` + `auth.read_metadata`). The server emits codes,
 * never English labels; the Quotas feature localises them. Engines arrive in fleet order and
 * accounts in the console's order (problems first): keep both orders.
 */
@Immutable
@Serializable
data class AccountsSnapshot(
    @SerialName("generated_at") val generatedAt: String? = null,
    val attention: AccountsAttention? = null,
    val engines: List<EngineAccounts> = emptyList(),
)

@Immutable
@Serializable
data class AccountsAttention(val level: String = "none", val count: Int = 0)

@Immutable
@Serializable
data class EngineAccounts(
    val engine: String = "",
    @SerialName("ceiling_percent") val ceilingPercent: Double? = null,
    val pool: AccountPool? = null,
    val pace: EnginePace? = null,
    @SerialName("stops_open") val stopsOpen: Int = 0,
    val accounts: List<Account> = emptyList(),
    val scopes: List<AccountScope> = emptyList(),
)

@Serializable(with = PoolCodeSerializer::class)
enum class PoolCode(override val wire: String) : WireEnum {
    Ok("ok"), NearQuota("near_quota"), PoolNearQuota("pool_near_quota"), NoUsable("no_usable"),
    LoginsAttention("logins_attention"), LoginsUnchecked("logins_unchecked"), Unknown("")
}
object PoolCodeSerializer : WireEnumSerializer<PoolCode>("PoolCode", PoolCode.entries, PoolCode.Unknown)

@Immutable
@Serializable
data class AccountPool(
    val code: PoolCode = PoolCode.Unknown,
    /** `ok`, `warning`, `danger` (or `muted`). */
    val tone: String? = null,
    val count: Int = 0,
    val accounts: Int = 0,
    val usable: Int = 0,
    @SerialName("with_headroom") val withHeadroom: Int = 0,
    @SerialName("avg_short_percent") val avgShortPercent: Double? = null,
    @SerialName("avg_weekly_percent") val avgWeeklyPercent: Double? = null,
    @SerialName("short_reporting") val shortReporting: Int = 0,
    @SerialName("weekly_reporting") val weeklyReporting: Int = 0,
    @SerialName("least_used") val leastUsed: LeastUsed? = null,
    @SerialName("usage_line") val usageLine: PoolUsageLine? = null,
    @SerialName("draining_account_ids") val drainingAccountIds: List<Long> = emptyList(),
)

@Immutable
@Serializable
data class LeastUsed(@SerialName("account_id") val accountId: Long = 0, val percent: Double? = null)

@Immutable
@Serializable
data class PoolUsageLine(
    /** `weekly`, `short` or null ("No usage reported yet"). */
    val window: String? = null,
    val percent: Double? = null,
    val reporting: Int = 0,
    val of: Int = 0,
    @SerialName("least_used") val leastUsed: LeastUsed? = null,
    val unread: List<UnreadAccount> = emptyList(),
)

@Immutable
@Serializable
data class UnreadAccount(@SerialName("account_id") val accountId: Long = 0, val reason: String? = null)

@Serializable(with = PaceVerdictSerializer::class)
enum class PaceVerdict(override val wire: String) : WireEnum { Room("room"), OnCourse("on_course"), Tight("tight"), TooHot("too_hot"), NoData("no_data"), Unknown("") }
object PaceVerdictSerializer : WireEnumSerializer<PaceVerdict>("PaceVerdict", PaceVerdict.entries, PaceVerdict.Unknown)

@Immutable
@Serializable
data class EnginePace(
    val verdict: PaceVerdict = PaceVerdict.Unknown,
    val confidence: String? = null,
    val since: String? = null,
    @SerialName("with_room") val withRoom: Int? = null,
    val counted: Int? = null,
    @SerialName("computed_at") val computedAt: String? = null,
    /** The server's advice for a dry forecast (Too hot, Tight); null when it has none or the server predates the field. */
    val action: String? = null,
    /** When every account is full (Too hot, Tight); null without such a forecast or on an older server. */
    @SerialName("dry_from") val dryFrom: String? = null,
    /** Quota that expires unused, in points of one account (Room to spare). */
    @SerialName("unused_points") val unusedPoints: Int? = null,
    /** How many accounts the forecast covers. */
    @SerialName("paced_accounts") val pacedAccounts: Int? = null,
)

@Serializable(with = LoginCodeSerializer::class)
enum class LoginCode(override val wire: String) : WireEnum {
    Removing("removing"), Rejected("rejected"), Failed("failed"), Paused("paused"), EngineOff("engine_off"), Pending("pending"),
    Limit("limit"), Unchecked("unchecked"), InUse("in_use"), Unproven("unproven"), Ok("ok"), Unknown("")
}
object LoginCodeSerializer : WireEnumSerializer<LoginCode>("LoginCode", LoginCode.entries, LoginCode.Unknown)

@Serializable(with = UsageCodeSerializer::class)
enum class UsageCode(override val wire: String) : WireEnum {
    Active("active"), CooldownRefused("cooldown_refused"), CooldownCeiling("cooldown_ceiling"), Draining("draining"),
    DrainWaiting("drain_waiting"), DrainQueued("drain_queued"), DrainDone("drain_done"), Unknown("")
}
object UsageCodeSerializer : WireEnumSerializer<UsageCode>("UsageCode", UsageCode.entries, UsageCode.Unknown)

@Immutable
@Serializable
data class Account(
    val id: Long = 0,
    val name: String? = null,
    val email: String? = null,
    val label: String? = null,
    val state: String? = null,
    val unlimited: Boolean = false,
    /** 0 attention, 1 paused/not checked/near quota, 2 other. */
    val rank: Int = 2,
    val login: AccountLogin? = null,
    val usage: AccountUsage? = null,
    val sessions: AccountSessions? = null,
    @SerialName("in_use") val inUse: Boolean = false,
    @SerialName("near_quota") val nearQuota: Boolean = false,
    @SerialName("pool_covered") val poolCovered: Boolean = false,
    val usable: Boolean = false,
    val score: Double? = null,
    val windows: List<UsageWindow> = emptyList(),
    /** `unsupported`, `no_reading`, `waiting` or null. */
    val note: String? = null,
    @SerialName("server_read") val serverRead: String? = null,
    @SerialName("pace_mark") val paceMark: Double? = null,
    @SerialName("pace_mark_kind") val paceMarkKind: String? = null,
    /** Account actions (`account_actions_protocol` 1); every field is absent on an older server. */
    val drain: AccountDrain? = null,
    @SerialName("drain_min_percent") val drainMinPercent: Int = 50,
    /** Null: the server offers no drain for this account's engine. */
    @SerialName("drain_max_percent") val drainMaxPercent: Int? = null,
    /** Null: no overdrive for this account. */
    @SerialName("drain_overdrive_max_percent") val drainOverdriveMaxPercent: Int? = null,
    /** The stored reserve (0..50); [reserveSuspended] says it is not held right now. */
    @SerialName("reserve_configured_percent") val reserveConfiguredPercent: Int = 0,
    @SerialName("reserve_suspended") val reserveSuspended: Boolean = false,
)

/** A drain of one account: `phase` is `open`, `queued`, `waiting`, `returning` or `ended`. */
@Immutable
@Serializable
data class AccountDrain(
    @SerialName("target_percent") val targetPercent: Int = 0,
    val overdrive: Boolean = false,
    val phase: String? = null,
    @SerialName("started_at") val startedAt: String? = null,
)

@Immutable
@Serializable
data class AccountLogin(
    val code: LoginCode = LoginCode.Unknown,
    /** `success`, `warning`, `danger` or `neutral`. */
    val tone: String? = null,
    @SerialName("proof_gap") val proofGap: Boolean = false,
    @SerialName("proof_gap_code") val proofGapCode: String? = null,
    @SerialName("checked_at") val checkedAt: String? = null,
    @SerialName("rejected_host") val rejectedHost: String? = null,
    @SerialName("access_expires_at") val accessExpiresAt: String? = null,
    /** It works, but ends for good within days; only a new sign-in helps. Null otherwise and on an older server. */
    @SerialName("ends_at") val endsAt: String? = null,
    @SerialName("sign_in") val signIn: Boolean = false,
)

@Immutable
@Serializable
data class AccountUsage(
    val code: UsageCode = UsageCode.Unknown,
    val until: String? = null,
    @SerialName("target_percent") val targetPercent: Double? = null,
    @SerialName("weekly_percent") val weeklyPercent: Double? = null,
    @SerialName("waiting_reason") val waitingReason: String? = null,
)

@Immutable
@Serializable
data class AccountSessions(val count: Int = 0, val hosts: List<String> = emptyList(), val runner: Boolean = false)

@Serializable(with = UsageLevelSerializer::class)
enum class UsageLevel(override val wire: String) : WireEnum { Ok("ok"), Warn("warn"), Critical("critical"), None("none"), Unknown("") }
object UsageLevelSerializer : WireEnumSerializer<UsageLevel>("UsageLevel", UsageLevel.entries, UsageLevel.Unknown)

@Immutable
@Serializable
data class UsageWindow(
    /** `short`, `long` or `extra`. */
    val slot: String? = null,
    /** `five_hour`, `weekly`, `monthly`, `period`, `emulated`, `month_total`, `month_code`. */
    val kind: String? = null,
    @SerialName("label_hours") val labelHours: Double? = null,
    val emulated: Boolean = false,
    /** Null: no reading ("—", never 0 %). */
    @SerialName("used_percent") val usedPercent: Double? = null,
    val level: UsageLevel = UsageLevel.Unknown,
    @SerialName("resets_at") val resetsAt: String? = null,
    @SerialName("reset_passed") val resetPassed: Boolean = false,
    @SerialName("observed_at") val observedAt: String? = null,
    val stale: Boolean = false,
    @SerialName("reading_age") val readingAge: ReadingAge? = null,
)

@Immutable
@Serializable
data class ReadingAge(val value: Double = 0.0, val unit: String = "h")

@Immutable
@Serializable
data class AccountScope(
    val id: String? = null,
    @SerialName("host_id") val hostId: Long? = null,
    @SerialName("host_short_name") val hostShortName: String? = null,
    @SerialName("account_id") val accountId: Long? = null,
    @SerialName("bound_reason") val boundReason: String? = null,
    @SerialName("pending_switch_account_id") val pendingSwitchAccountId: Long? = null,
)
