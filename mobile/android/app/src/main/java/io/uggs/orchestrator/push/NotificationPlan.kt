package io.uggs.orchestrator.push

import io.uggs.orchestrator.domain.NOTIFICATION_MAX_ACTIONS
import io.uggs.orchestrator.domain.PromptOption
import io.uggs.orchestrator.domain.PushActionKind

/*
 * What the app's notifications should be, as pure data: stable tags, the metadata a posted
 * notification carries, and [planReconcile], which decides from the current inputs which shown notifications
 * stay and which go. The Android side ([NotificationPresenter]) only lists what is shown, calls the plan and
 * executes it. Nothing here posts; posting happens only for a real push.
 */

/** The `kind` a notification of this app carries in its extras (0.x extra keys, so 0.10.2 leftovers are understood). */
object ShownKind {
    const val REPLY = "reply"
    const val UNREAD = "unread"
    const val ROOM = "room"
    const val APPROVAL = "approval"
    const val QUESTION = "question"
    const val ATTENTION = "attention"
    const val QUOTA = "quota"
    const val BANKED = "banked"
    const val QUOTA_RESET = "quota_reset"
    const val ACCOUNT_LOGIN = "account_login"
    const val GROUP = "group"
    const val NOT_SENT = "not_sent"
    val OWNED = setOf(REPLY, UNREAD, ROOM, APPROVAL, QUESTION, ATTENTION, QUOTA, BANKED, QUOTA_RESET, ACCOUNT_LOGIN, GROUP, NOT_SENT)
}

/** Stable tags. The pairing is fenced by the scope in the extras, not by the tag. */
object Tags {
    fun chat(session: String) = "chat:$session"
    fun room(room: String) = "room:$room"
    fun approval(request: Long) = "approval:$request"
    fun prompt(session: String, prompt: String) = "prompt:$session:$prompt"
    fun notice(session: String, notice: String) = "notice:$session:$notice"
    fun attention(session: String) = "attention:$session"
    fun quota(engine: String, account: String) = "quota:$engine:$account"
    /** One banked-reset notification per account and occasion (`expiry48`, `use_now`). */
    fun banked(account: String, occasion: String) = "banked:$account:$occasion"
    /** One off-schedule reset notification per account; a newer one replaces it. */
    fun quotaReset(account: String) = "quota_reset:$account"
    /** One sign-in notification per account; a later one replaces it. */
    fun accountLogin(account: String) = "account_login:$account"
    fun group(channel: String) = "group:$channel"
    fun notSent(entry: String) = "not_sent:$entry"
    const val UNREAD = "unread"
}

/** One notification id per kind; the tag tells notifications of a kind apart. */
object NotificationIds {
    const val REPLY = 1
    const val UNREAD = 2
    const val ROOM = 3
    const val QUOTA = 4
    const val APPROVAL = 5
    const val QUESTION = 6
    const val ATTENTION = 7
    const val GROUP = 8
    const val NOT_SENT = 9
    const val BANKED = 11
    const val QUOTA_RESET = 12
    const val ACCOUNT_LOGIN = 13
    /** The foreground notification of an expedited outbox run on Android < 12. */
    const val OUTBOX_WORK = 10
}

/** Resolution tombstones: `approval:<request>`, `prompt:<prompt>`, `notice:<notice>`. */
object ItemKeys {
    fun approval(request: Long) = "approval:$request"
    fun approval(request: String) = "approval:$request"
    fun prompt(prompt: String) = "prompt:$prompt"
    fun notice(notice: String) = "notice:$notice"
    fun of(ref: ResolvedRef, item: String) = when (ref) {
        ResolvedRef.Approval -> approval(item)
        ResolvedRef.Prompt -> prompt(item)
        ResolvedRef.Notice -> notice(item)
    }
}

/**
 * A notification on screen (or posted and not yet listed by the system), as read back from its extras.
 * [item] is the approval request, prompt or notice id; [postedAt] wall-clock ms.
 */
data class Shown(
    val tag: String?,
    val id: Int,
    val kind: String?,
    val scope: String?,
    val target: String? = null,
    val pushId: String? = null,
    val item: String? = null,
    val postedAt: Long = 0,
    val groupSummary: Boolean = false,
    val group: String? = null,
    val quotaSlot: String? = null,
    val threshold: Double? = null,
    val number: Int = 0,
    val openTarget: String? = null,
)

/**
 * What the app currently knows from the server, each part null while unknown (no snapshot yet, or the
 * capability is missing and the repository did not load). [loadedAt] is when that snapshot arrived.
 */
data class Snapshots(
    val approvals: Known<Set<Long>>? = null,
    /** Open prompt ids of all listed sessions. */
    val prompts: Known<Set<String>>? = null,
    /** Unresolved notice ids of all listed sessions. */
    val notices: Known<Set<String>>? = null,
    /** Sessions that still need the operator (any `needs_operator`, attention or open prompt). */
    val attention: Known<Set<String>>? = null,
    /** Per account id: the used percent of its `short` and `long` window (null: no reading). */
    val quotas: Known<Map<String, Map<String, Double?>>>? = null,
)

data class Known<T>(val value: T, val loadedAt: Long)

data class ReconcileInput(
    /** The current pairing's scope; null while unpaired (every notification of this app goes). */
    val scope: String?,
    /** Replies, rooms and the unread badge may be shown (server opt-in and transcript permissions). */
    val repliesEnabled: Boolean,
    val unread: Set<String>,
    val snapshots: Snapshots = Snapshots(),
    val resolved: Set<String> = emptySet(),
)

/** The silent unread counter: [count] conversations; a single one opens directly ([openTarget]). */
data class Badge(val count: Int, val openTarget: String?)

data class ReconcilePlan(
    val cancel: List<Shown>,
    /** Null: no counter (cancel it). */
    val badge: Badge?,
    /** Children that stay, per group (channel), for the group summaries. */
    val groups: Map<String, List<Shown>>,
)

/**
 * A snapshot must have arrived at least this long after a notification was posted before it may remove it:
 * a read requested just before the server created the item would otherwise cancel a fresh notification.
 */
const val SNAPSHOT_GRACE_MS = 10_000L

/**
 * Decides which of [shown] stay. Notifications of other apps' code paths (no kind) are never touched;
 * 0.10.2 leftovers with a kind are migrated (a reply alert under an old tag goes).
 */
fun planReconcile(shown: List<Shown>, input: ReconcileInput): ReconcilePlan {
    val cancel = mutableListOf<Shown>()
    val keep = mutableListOf<Shown>()
    for (entry in shown) {
        if (entry.kind !in ShownKind.OWNED) continue
        if (entry.groupSummary || entry.kind == ShownKind.GROUP || entry.kind == ShownKind.UNREAD) {
            // Summaries and the counter are recomputed below; legacy counters under another tag go now.
            if (entry.kind == ShownKind.UNREAD && (entry.tag != Tags.UNREAD || entry.id != NotificationIds.UNREAD || entry.scope != input.scope)) cancel += entry
            if (entry.kind == ShownKind.GROUP && (entry.scope != input.scope)) cancel += entry
            continue
        }
        if (input.scope == null || entry.scope != input.scope || !keeps(entry, input)) cancel += entry else keep += entry
    }
    val badge = if (input.scope != null && input.repliesEnabled && input.unread.isNotEmpty()) Badge(input.unread.size, input.unread.singleOrNull()) else null
    val groups = keep.filter { it.group != null }.groupBy { it.group!! }
    return ReconcilePlan(cancel, badge, groups)
}

private fun keeps(entry: Shown, input: ReconcileInput): Boolean {
    val s = input.snapshots
    fun settled(known: Known<*>?) = known != null && known.loadedAt >= entry.postedAt + SNAPSHOT_GRACE_MS
    return when (entry.kind) {
        ShownKind.REPLY -> {
            val target = entry.target ?: return false
            input.repliesEnabled && target in input.unread && !entry.pushId.isNullOrBlank() &&
                entry.tag == Tags.chat(target) && entry.id == NotificationIds.REPLY
        }
        ShownKind.ROOM -> input.repliesEnabled && entry.tag == entry.target?.let(Tags::room)
        ShownKind.APPROVAL -> {
            val request = entry.item?.toLongOrNull() ?: return false
            if (ItemKeys.approval(request) in input.resolved) return false
            !(settled(s.approvals) && request !in s.approvals!!.value)
        }
        ShownKind.QUESTION -> {
            val prompt = entry.item ?: return false
            if (ItemKeys.prompt(prompt) in input.resolved) return false
            !(settled(s.prompts) && prompt !in s.prompts!!.value)
        }
        ShownKind.ATTENTION -> {
            val notice = entry.item
            if (notice != null) {
                if (ItemKeys.notice(notice) in input.resolved) return false
                !(settled(s.notices) && notice !in s.notices!!.value)
            } else {
                val session = entry.target ?: return false
                !(settled(s.attention) && session !in s.attention!!.value)
            }
        }
        ShownKind.QUOTA -> {
            val account = entry.target ?: return false
            val quotas = s.quotas
            if (!settled(quotas)) return true
            val windows = quotas!!.value[account] ?: return false
            val used = windows[entry.quotaSlot ?: "short"]
            val threshold = entry.threshold
            !(used != null && threshold != null && used < threshold)
        }
        ShownKind.NOT_SENT -> true
        else -> true
    }
}

// ---- Content decisions (pure, unit-tested) ---------------------------------------------------------------

/**
 * The buttons of a question: every choice and, when the prompt takes text, a typed answer, as long
 * as they all fit. A question never shows a partial set: when the choices do not fit it offers "Answer in chat"
 * (plus a typed answer when allowed); when only the typed answer does not fit, the choices stay and a line
 * says that more is possible in the chat.
 */
data class QuestionButtons(val choices: List<PromptOption>, val reply: Boolean, val openChat: Boolean, val moreInChat: Boolean)

fun questionButtons(choices: List<PromptOption>, allowsText: Boolean, overflow: Boolean = false, max: Int = NOTIFICATION_MAX_ACTIONS): QuestionButtons = when {
    overflow || choices.size > max -> QuestionButtons(emptyList(), reply = allowsText, openChat = true, moreInChat = true)
    choices.size + (if (allowsText) 1 else 0) <= max -> QuestionButtons(choices, allowsText, openChat = false, moreInChat = false)
    else -> QuestionButtons(choices, reply = false, openChat = false, moreInChat = true)
}

/** What a bundle of needs-you notifications holds, by kind (the kinds are not sensitive; the lock screen shows them). */
data class NeedsYouCounts(val approvals: Int, val questions: Int, val alerts: Int, val other: Int)

fun needsYouCounts(children: List<Shown>): NeedsYouCounts = NeedsYouCounts(
    approvals = children.count { it.kind == ShownKind.APPROVAL },
    questions = children.count { it.kind == ShownKind.QUESTION },
    alerts = children.count { it.kind == ShownKind.ATTENTION },
    other = children.count { it.kind !in setOf(ShownKind.APPROVAL, ShownKind.QUESTION, ShownKind.ATTENTION) },
)

/**
 * The text of a room line. The server's room summaries are derived ("New message from Victoria in Release 1.0")
 * and repeat sender and room, which the notification already shows; such a summary yields null and the line
 * names only the reason. A summary the server sends explicitly (it never derives one from content) is kept.
 */
fun roomExcerpt(summary: String?, roomTitle: String?): String? {
    val text = summary?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    if (roomTitle != null && text.endsWith(" in $roomTitle")) return null
    return text
}

/** Why a write from a notification was refused for good, from the stored outbox error (an error code or `AppError` name). */
enum class NotSentReason { Gone, NotAllowed, Settled, Refused }

fun notSentReason(code: String?): NotSentReason {
    val c = code?.lowercase().orEmpty()
    return when {
        c == "notfound" || "not_found" in c || "gone" in c || "unknown" in c -> NotSentReason.Gone
        c == "forbidden" || "forbidden" in c || "not_allowed" in c || "denied" in c || "scope" in c -> NotSentReason.NotAllowed
        c == "conflict" || "conflict" in c || "already" in c || "answered" in c || "resolved" in c || "not_pending" in c ||
            "expired" in c || "stale" in c || "superseded" in c || "closed" in c -> NotSentReason.Settled
        else -> NotSentReason.Refused
    }
}

/**
 * Below Android 12 `setAuthenticationRequired` has no effect, so the receiver itself refuses every action but
 * Mark read while the device is locked; the notification stays for after unlocking.
 */
fun actionAllowedNow(sdk: Int, deviceLocked: Boolean, action: String?): Boolean =
    sdk >= 31 || !deviceLocked || action == PushActionKind.MarkRead.name
