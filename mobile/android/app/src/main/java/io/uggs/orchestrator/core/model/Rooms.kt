package io.uggs.orchestrator.core.model

import androidx.compose.runtime.Immutable
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** Room directory views (`GET /companion/v1/rooms?view=`). `live` is Companion API 2 (S7). */
enum class RoomView(val wire: String) { Live("live"), Active("active"), History("history"), All("all") }

/** `GET /companion/v1/rooms?view=&offset=` (50 per page; `has_more`/`next_offset`). */
@Immutable
@Serializable
data class RoomsPage(
    val enabled: Boolean = true,
    val rooms: List<Room> = emptyList(),
    @SerialName("has_more") val hasMore: Boolean = false,
    @SerialName("next_offset") val nextOffset: Int? = null,
)

/** One room: a group, conference or agent scope (`kind`: group, conference, host, project). */
@Immutable
@Serializable
data class Room(
    val id: String = "",
    val kind: String? = null,
    val title: String? = null,
    val description: String? = null,
    /** `open`, `adjourning`, `adjourned`, `closed` or `disabled`. */
    val status: String? = null,
    @SerialName("created_at") val createdAt: String? = null,
    @SerialName("deadline_at") val deadlineAt: String? = null,
    @SerialName("owner_admin_id") val ownerAdminId: Long? = null,
    @SerialName("last_activity_at") val lastActivityAt: String? = null,
    val unread: Int? = null,
    @SerialName("read_at") val readAt: String? = null,
    val members: List<RoomMember> = emptyList(),
    // Companion API 2 (S7), present on requests that name a view.
    @SerialName("member_count") val memberCount: Int? = null,
    @SerialName("online_count") val onlineCount: Int? = null,
    @SerialName("working_count") val workingCount: Int? = null,
    @SerialName("last_event") val lastEvent: RoomLastEvent? = null,
    @SerialName("my_mode") val myMode: String? = null,
) {
    /** Non-operator members (engine other than `server`). */
    val agentMembers: List<RoomMember> get() = members.filter { it.engine != "server" }
}

@Immutable
@Serializable
data class RoomMember(
    val id: String = "",
    val name: String? = null,
    val engine: String? = null,
    @SerialName("session_id") val sessionId: String? = null,
    val role: String? = null,
    @SerialName("chat_capable") val chatCapable: Boolean = false,
    /** The server's live-connection predicate. */
    val reachable: Boolean = false,
    @SerialName("read_through") val readThrough: String? = null,
)

@Immutable
@Serializable
data class RoomLastEvent(
    val id: String? = null,
    val at: String? = null,
    @SerialName("author_name") val authorName: String? = null,
    val kind: String? = null,
    val snippet: String? = null,
)

/** Room push modes (`GET`/`PUT /companion/v1/rooms/:id/notifications`), in menu order. */
enum class RoomPushMode(val wire: String) {
    Follow("follow"), Default("default"), Mute("mute");
    companion object { fun fromWire(value: String?) = entries.firstOrNull { it.wire == value } }
}

@Immutable
@Serializable
data class RoomPushSetting(val mode: String? = null)
