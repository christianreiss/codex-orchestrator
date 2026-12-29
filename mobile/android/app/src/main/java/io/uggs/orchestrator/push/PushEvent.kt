package io.uggs.orchestrator.push

import io.uggs.orchestrator.call.AgentCall
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.time.epochMillis
import io.uggs.orchestrator.domain.ConversationPush
import io.uggs.orchestrator.domain.NOTIFICATION_MAX_ACTIONS
import io.uggs.orchestrator.domain.PromptOption
import io.uggs.orchestrator.domain.PushKinds
import io.uggs.orchestrator.domain.compactSummary
import io.uggs.orchestrator.domain.parseConversationPush
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

/*
 * The FCM data payloads of the companion server (docs/interface-api.md › Pushes), parsed
 * into one sealed type. Pure: no Android imports, unit tested on the JVM. Every field is a string on the
 * wire; anything malformed becomes [PushEvent.Unknown], which posts nothing (0.10.2 showed an unknown kind
 * as "Agent update", the reason `resolved` is gated per device on the server).
 */

/** What a `resolved` push refers to. */
enum class ResolvedRef { Approval, Prompt, Notice }

sealed interface PushEvent {
    /** The server's outbox id of this push (dedupe key); null only for [Unknown]. */
    val notificationId: String?

    /** A host-access request ([requestId] is `target_id`). [expiresAt] is when the request lapses (epoch ms). */
    data class Approval(
        override val notificationId: String,
        val requestId: Long,
        val fqdn: String?,
        val requestIp: String?,
        val engine: String?,
        val requestedAt: Long?,
        val expiresAt: Long?,
    ) : PushEvent

    /**
     * A waiting-input prompt (`kind:"question"`, protocol 2). [choices] are the answer buttons: one to three
     * options with their answer ids, empty when the prompt only takes text or offers more than three.
     */
    data class Question(
        override val notificationId: String,
        val push: ConversationPush,
        val promptId: String,
        val promptVersion: Int?,
        val choices: List<PromptOption>,
        val allowsText: Boolean,
        /** The prompt offers more choices than a notification has buttons: none are shown, the chat has them all. */
        val choicesOverflow: Boolean = false,
    ) : PushEvent {
        val sessionId: String get() = push.targetId
    }

    /** An attention or notice push of an agent ([noticeId] when it comes from a notice, for `resolved`). */
    data class Attention(override val notificationId: String, val push: ConversationPush, val noticeId: String?) : PushEvent {
        val sessionId: String get() = push.targetId
    }

    /** An agent reply. [push] may carry a prompt (protocol 1 servers, followed sessions). */
    data class Reply(override val notificationId: String, val push: ConversationPush) : PushEvent {
        val sessionId: String get() = push.targetId
    }

    data class Room(override val notificationId: String, val push: ConversationPush) : PushEvent {
        val roomId: String get() = push.targetId
    }

    /** A direct chat was read elsewhere up to [cursor]. */
    data class Read(override val notificationId: String, val sessionId: String, val cursor: Long) : PushEvent

    /** A room was read elsewhere; [readAt] as the server sent it (may be absent). */
    data class RoomRead(override val notificationId: String, val roomId: String, val readAt: String?) : PushEvent

    /** A quota window crossed its warning threshold. [slot] is `short` or `long`; [resetsAt] epoch ms. */
    data class Quota(
        override val notificationId: String,
        val engine: String,
        val accountId: String,
        val accountLabel: String?,
        val window: String,
        val usedPercent: Double?,
        val threshold: Double?,
        val resetsAt: Long?,
        val summary: String?,
    ) : PushEvent {
        val slot: String get() = if (window == "short") "short" else "long"
    }

    /**
     * A Claude banked usage-limit reset: it ends within 48 h ([occasion] `expiry48`) or the pace advises
     * spending it now (`use_now`). [endsAt] epoch ms; [summary] is the server's sentence.
     */
    data class BankedReset(
        override val notificationId: String,
        val accountId: String,
        val accountLabel: String?,
        val occasion: String,
        val endsAt: Long?,
        val summary: String?,
    ) : PushEvent

    /**
     * A provider gave an account its quota back before the window's scheduled reset (a free reset, a
     * spent banked reset). [detectedAt] epoch ms; the notification times out a day after it.
     */
    data class QuotaReset(
        override val notificationId: String,
        val engine: String,
        val accountId: String,
        val accountLabel: String?,
        val detectedAt: Long?,
        val summary: String?,
    ) : PushEvent

    /** An account's sign-in no longer works and the server could not repair it: only a new sign-in helps. */
    data class AccountLogin(
        override val notificationId: String,
        val engine: String,
        val accountId: String,
        val accountLabel: String?,
        val summary: String?,
    ) : PushEvent

    /** An approval, prompt or notice left pending (S4): its notification goes on every device. */
    data class Resolved(
        override val notificationId: String,
        val ref: ResolvedRef,
        val targetId: String,
        val itemId: String,
        val resolution: String?,
        val resolvedAt: String?,
    ) : PushEvent

    /** An agent calls (protocol 5): the device rings until [AgentCall.expiresAt]. */
    data class Call(override val notificationId: String, val call: AgentCall) : PushEvent

    /** That call is over, or another device took it: stop ringing. */
    data class CallEnded(override val notificationId: String, val callId: String, val reason: String?) : PushEvent

    /** An answer of Iris Chat is ready while nobody looked (protocol 6). [event] is `answer`, `research`, `failed` or `agent`; no word of it comes along. */
    data class Chat(override val notificationId: String, val conversation: String, val title: String?, val event: String) : PushEvent

    /** Anything this app does not know or cannot read. Posts nothing. */
    data class Unknown(val kind: String?) : PushEvent {
        override val notificationId: String? get() = null
    }

    companion object {
        /**
         * Parses one FCM data payload. [deviceId] fences pushes meant for an earlier pairing of this install
         * (0.x rule): a payload naming another device is [Unknown].
         */
        fun parse(data: Map<String, String>, deviceId: String?): PushEvent {
            val kind = data["kind"]?.trim()
            if (deviceId == null || data["device_id"] != deviceId) return Unknown(kind)
            val id = data.field("notification_id") ?: return Unknown(kind)
            return when (kind) {
                "approval" -> approval(id, data)
                PushKinds.QUESTION -> question(id, data)
                PushKinds.ATTENTION -> parseConversationPush(data)?.takeIf { !it.room }?.let { Attention(id, it, data.field("notice_id", 64)) }
                PushKinds.REPLY -> parseConversationPush(data)?.takeIf { !it.room }?.let { Reply(id, it) }
                PushKinds.ROOM -> parseConversationPush(data)?.takeIf { it.room }?.let { Room(id, it) }
                "read" -> {
                    val target = data.field("target_id") ?: return Unknown(kind)
                    data["event_cursor"]?.toLongOrNull()?.takeIf { it > 0 }?.let { Read(id, target, it) }
                }
                PushKinds.ROOM_READ -> (data.field("room_id") ?: data.field("target_id"))?.let { RoomRead(id, it, data.field("read_at", 64)) }
                "quota" -> quota(id, data)
                "banked_reset" -> banked(id, data)
                "quota_reset" -> quotaReset(id, data)
                "account_login" -> accountLogin(id, data)
                "resolved" -> resolved(id, data)
                "call" -> call(id, data)
                "call_ended" -> data.field("call_id", 64)?.let { CallEnded(id, it, data.field("reason", 40)) }
                "chat" -> data.field("conversation_id", 64)?.let { Chat(id, it, data.field("title", 200), data.field("event", 20) ?: "answer") }
                else -> null
            } ?: Unknown(kind)
        }

        private fun approval(id: String, data: Map<String, String>): Approval? {
            val request = data["target_id"]?.trim()?.toLongOrNull()?.takeIf { it > 0 } ?: return null
            return Approval(
                id, request,
                fqdn = data.field("fqdn", 255),
                requestIp = data.field("request_ip", 64),
                engine = data.field("engine", 40)?.lowercase(),
                requestedAt = epochMillis(data.field("requested_at", 64)),
                expiresAt = epochMillis(data.field("expires_at", 64)),
            )
        }

        private fun question(id: String, data: Map<String, String>): Question? {
            val push = parseConversationPush(data)?.takeIf { !it.room } ?: return null
            val prompt = push.promptId ?: return null
            val mode = push.answerMode
            val choices = if (mode == "text") emptyList() else questionChoices(data["choices"], push.options)
            val overflow = mode != "text" && choices.isEmpty() && choicesOverflow(data["choices"], push.options)
            return Question(id, push, prompt, data["prompt_version"]?.trim()?.toIntOrNull(), choices, allowsText = mode != "choice", choicesOverflow = overflow)
        }

        private fun quota(id: String, data: Map<String, String>): Quota? {
            val engine = data.field("engine", 40)?.lowercase() ?: return null
            val account = data.field("account_id") ?: data.field("target_id") ?: return null
            return Quota(
                id, engine, account, data.field("account_label", 200), data.field("window", 40) ?: "short",
                data["used_percent"]?.toDoubleOrNull()?.takeIf { it.isFinite() && it >= 0 },
                data["threshold"]?.toDoubleOrNull()?.takeIf { it.isFinite() && it > 0 },
                epochMillis(data.field("resets_at", 64)),
                compactSummary(data["summary"]),
            )
        }

        private fun banked(id: String, data: Map<String, String>): BankedReset? {
            val account = data.field("account_id") ?: data.field("target_id") ?: return null
            val occasion = data.field("occasion", 40)?.takeIf { it == "expiry48" || it == "use_now" } ?: return null
            return BankedReset(id, account, data.field("account_label", 200), occasion, epochMillis(data.field("ends_at", 64)), compactSummary(data["summary"]))
        }

        private fun quotaReset(id: String, data: Map<String, String>): QuotaReset? {
            val account = data.field("account_id") ?: data.field("target_id") ?: return null
            val engine = data.field("engine", 20)?.takeIf { it in setOf("codex", "claude", "grok", "kimi") } ?: return null
            return QuotaReset(id, engine, account, data.field("account_label", 200), epochMillis(data.field("detected_at", 64)), compactSummary(data["summary"]))
        }

        private fun accountLogin(id: String, data: Map<String, String>): AccountLogin? {
            val account = data.field("account_id") ?: data.field("target_id") ?: return null
            val engine = data.field("engine", 20)?.takeIf { it in setOf("codex", "claude", "grok", "kimi") } ?: return null
            return AccountLogin(id, engine, account, data.field("account_label", 200), compactSummary(data["summary"]))
        }

        private fun call(id: String, data: Map<String, String>): Call? {
            val call = data.field("call_id", 64) ?: return null
            val agent = data.field("agent_name", 200) ?: return null
            val chat = data.field("target_id") ?: return null
            return Call(id, AgentCall(call, agent, data.field("engine", 40)?.lowercase(), data.field("reason", 200).orEmpty(), chat, epochMillis(data.field("expires_at", 64))))
        }

        private fun resolved(id: String, data: Map<String, String>): Resolved? {
            val ref = when (data["ref"]?.trim()) { "approval" -> ResolvedRef.Approval; "prompt" -> ResolvedRef.Prompt; "notice" -> ResolvedRef.Notice; else -> return null }
            return Resolved(id, ref, data.field("target_id") ?: return null, data.field("item_id") ?: return null, data.field("resolution", 40), data.field("resolved_at", 64))
        }

        private fun Map<String, String>.field(name: String, max: Int = 256): String? = this[name]?.trim()?.takeIf { it.isNotEmpty() && it.length <= max }
    }
}

/**
 * The answer buttons of a question: the server sends `choices` (one to three labels) only when a choice can
 * be shown on a notification, and `options` (`{id,label}`, up to six) with the answer ids. Buttons are
 * shown only when every label is matched to an option id (or, without options, the label is the answer, as
 * the server does for plain string options); more than three options never become buttons, because the
 * missing ones could not be chosen.
 */
fun questionChoices(rawChoices: String?, options: List<PromptOption>): List<PromptOption> {
    val labels = parseLabels(rawChoices)
    if (labels == null) return options.takeIf { it.size in 1..NOTIFICATION_MAX_ACTIONS }.orEmpty()
    if (labels.isEmpty() || labels.size > NOTIFICATION_MAX_ACTIONS) return emptyList()
    if (options.isEmpty()) return labels.map { PromptOption(it, it) }
    val matched = labels.map { label -> options.firstOrNull { it.label == label } ?: return emptyList() }
    return matched.distinctBy { it.id }.takeIf { it.size == labels.size }.orEmpty()
}

/** Whether a prompt offers more (well-formed) choices than [NOTIFICATION_MAX_ACTIONS], so [questionChoices] shows none. */
fun choicesOverflow(rawChoices: String?, options: List<PromptOption>): Boolean =
    (parseLabels(rawChoices)?.size ?: options.size) > NOTIFICATION_MAX_ACTIONS

/** Null when absent; an empty list when malformed. */
private fun parseLabels(raw: String?): List<String>? {
    if (raw.isNullOrBlank()) return null
    if (raw.length > 1024) return emptyList()
    val array = runCatching { AppJson.parseToJsonElement(raw) as? JsonArray }.getOrNull() ?: return emptyList()
    return array.map { element ->
        (element as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()?.takeIf { it.isNotEmpty() }?.take(60) ?: return emptyList()
    }
}
