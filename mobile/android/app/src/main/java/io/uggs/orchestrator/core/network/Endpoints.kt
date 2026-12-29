package io.uggs.orchestrator.core.network

import io.uggs.orchestrator.core.model.RoomView
import java.net.URLEncoder

/**
 * Every `/companion/v1` path the app calls, in one place. Paths are relative to `$server/companion/v1`.
 * Deviations from the original design (verified against `api/src/routes/companion`): the live socket is `/ws`
 * (there is no `/live`), and agent starts go to `/daemon-sessions` (there is no `/start`).
 */
object Endpoints {
    const val PREFIX = "/companion/v1"

    private fun seg(value: String): String = URLEncoder.encode(value, "UTF-8").replace("+", "%20")
    private fun q(value: String): String = URLEncoder.encode(value, "UTF-8")

    const val PAIR = "/pair"
    const val ME = "/me"
    const val DEVICE = "/device"
    const val WS = "/ws"
    const val FEEDBACK = "/feedback"
    /** Calls of agents: `/current`, `/{id}/decline` and the socket `/{id}/audio`. */
    const val CALLS = "/calls"
    /** Iris Chat (`docs/chat.md`); its paths are in `chat/data/ChatApi.kt`. */
    const val CHAT = "/chat"

    const val AGENTS = "/agents"
    fun events(session: String, after: Long? = null, tail: Boolean = false): String =
        "/agents/${seg(session)}/events?" + if (tail || after == null) "tail=1" else "after=$after"
    fun messages(session: String) = "/agents/${seg(session)}/messages"
    fun cancelMessage(session: String, messageId: String) = "/agents/${seg(session)}/messages/${seg(messageId)}/cancel"
    fun answer(session: String, promptId: String) = "/agents/${seg(session)}/prompts/${seg(promptId)}/answer"
    fun follow(session: String) = "/agents/${seg(session)}/follow"
    fun resolveNotice(session: String) = "/agents/${seg(session)}/notices/resolve"
    fun acknowledgeImportant(session: String) = "/agents/${seg(session)}/important/acknowledge"
    fun agentAttachments(session: String) = "/agents/${seg(session)}/attachments"
    fun agentAttachment(session: String, id: String) = "/agents/${seg(session)}/attachments/${seg(id)}"
    fun agentAttachmentContent(session: String, id: String) = "/agents/${seg(session)}/attachments/${seg(id)}/content"

    /** Without [view] the server keeps its pre-1.0 output (the Plasma widget's call); the app always names one. */
    fun rooms(view: RoomView?, offset: Int = 0): String {
        val params = listOfNotNull(view?.let { "view=${it.wire}" }, offset.takeIf { it > 0 }?.let { "offset=$it" })
        return if (params.isEmpty()) "/rooms" else "/rooms?" + params.joinToString("&")
    }
    const val ROOMS_READ = "/rooms/read"
    const val ROOMS_SEEN = "/rooms/seen"
    const val ROOMS_SEND = "/rooms/send"
    const val ROOMS_MANAGE = "/rooms/manage"
    fun roomChanges(after: String) = "/rooms/changes?after=${q(after)}"
    fun roomNotifications(room: String) = "/rooms/${seg(room)}/notifications"
    fun roomAttachments(room: String) = "/rooms/${seg(room)}/attachments"
    fun roomAttachmentContent(room: String, id: String) = "/rooms/${seg(room)}/attachments/${seg(id)}/content"

    /** A conversation key is an agent session id or `room:<id>` (0.x `attachmentBase`). */
    fun attachments(conversation: String): String =
        if (conversation.startsWith(ROOM_PREFIX)) roomAttachments(conversation.removePrefix(ROOM_PREFIX)) else agentAttachments(conversation)
    fun attachment(conversation: String, id: String) = attachments(conversation) + "/${seg(id)}"
    fun attachmentChunks(conversation: String, id: String) = attachment(conversation, id) + "/chunks"
    fun attachmentSeal(conversation: String, id: String) = attachment(conversation, id) + "/seal"
    fun attachmentContent(conversation: String, id: String) = attachment(conversation, id) + "/content"
    const val ROOM_PREFIX = "room:"
    const val CHAT_LIMITS = "/agent-chat/limits"

    const val APPROVALS = "/approvals"
    fun approve(request: Long) = "/approvals/$request/approve"
    fun deny(request: Long) = "/approvals/$request/deny"
    fun enableWindow(host: Long) = "/hosts/$host/insecure/enable"
    fun disableWindow(host: Long) = "/hosts/$host/insecure/disable"
    const val CLOSE_FLEET_WINDOW = "/insecure/window/close"

    /** `fleet`: every visible host (S8); without it the daemon-only view older servers serve. */
    fun hosts(fleet: Boolean) = if (fleet) "/hosts?view=fleet" else "/hosts"
    const val START = "/daemon-sessions"
    fun stop(session: String) = "/daemon-sessions/${seg(session)}/stop"
    fun permissionMode(session: String) = "/daemon-sessions/${seg(session)}/permission-mode"

    const val ACCOUNTS = "/accounts"
    fun account(id: Long) = "/accounts/$id"
    fun accountDrain(id: Long) = "/accounts/$id/drain"
    fun accountVerify(id: Long) = "/accounts/$id/verify"
    fun accountQuotaPolicy(id: Long) = "/accounts/$id/quota-policy"

    fun search(query: String, cursor: String? = null, limit: Int = 20) =
        "/search?q=${q(query)}&scope=all&limit=$limit" + (cursor?.let { "&cursor=${q(it)}" } ?: "")
}
