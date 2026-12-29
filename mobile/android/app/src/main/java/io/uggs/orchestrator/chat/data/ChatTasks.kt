package io.uggs.orchestrator.chat.data

import androidx.compose.runtime.Immutable
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/*
 * Tasks: a text the chat sends as its user at set times (docs/chat.md, "Tasks").
 */

/** When: `once` [at] a moment, by a `cron` expression, or at an `interval`. The clock of [cron] is the one of [timeZone]. */
@Immutable @Serializable
data class Timing(
    val kind: String,
    val at: String? = null,
    val cron: String? = null,
    @SerialName("interval_minutes") val intervalMinutes: Int? = null,
    @SerialName("time_zone") val timeZone: String = "UTC",
) {
    companion object {
        const val ONCE = "once"
        const val CRON = "cron"
        const val INTERVAL = "interval"
    }
}

/** What a task consists of. The server refuses every other field, so a task it sent goes back as its [ChatTask.input]. */
@Immutable @Serializable
data class TaskInput(
    val name: String,
    val prompt: String,
    val timing: Timing,
    /** Null: the model a new chat starts with. */
    val selection: Selection? = null,
    @SerialName("web_search") val webSearch: Boolean = true,
    val mode: String = Mode.CHAT,
    @SerialName("project_id") val projectId: String? = null,
    @SerialName("same_chat") val sameChat: Boolean = false,
    val enabled: Boolean = true,
)

@Immutable @Serializable
data class ChatTask(
    val id: String,
    val name: String = "",
    val prompt: String = "",
    val timing: Timing,
    val selection: Selection? = null,
    @SerialName("web_search") val webSearch: Boolean = true,
    val mode: String = Mode.CHAT,
    @SerialName("project_id") val projectId: String? = null,
    @SerialName("same_chat") val sameChat: Boolean = false,
    val enabled: Boolean = true,
    @SerialName("next_at") val nextAt: String? = null,
    @SerialName("last_at") val lastAt: String? = null,
    /** The conversation of the last run, while it exists. */
    @SerialName("conversation_id") val conversationId: String? = null,
) {
    val input: TaskInput get() = TaskInput(name, prompt, timing, selection, webSearch, mode, projectId, sameChat, enabled)
    /** It had one time, and that is over. */
    val done: Boolean get() = !enabled && timing.kind == Timing.ONCE && lastAt != null
}

@Serializable
data class Tasks(val tasks: List<ChatTask> = emptyList())

@Serializable
data class TaskRun(@SerialName("conversation_id") val conversationId: String)

@Serializable
data class NextTimes(val next: List<String> = emptyList())
