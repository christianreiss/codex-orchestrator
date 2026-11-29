package io.uggs.orchestrator.domain

import io.uggs.orchestrator.core.model.AccessRequest
import io.uggs.orchestrator.core.model.AgentSession
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Room
import io.uggs.orchestrator.core.model.TranscriptEvent
import java.time.Instant

/** Server-shaped JSON decoded through the app's one JSON configuration, as the repositories do. */
internal object Fixtures {
    val now: Long = Instant.parse("2026-10-11T12:00:00Z").toEpochMilli()
    fun at(ms: Long): String = Instant.ofEpochMilli(ms).toString()
    fun agent(json: String): AgentSession = AppJson.decodeFromString(AgentSession.serializer(), json)
    fun room(json: String): Room = AppJson.decodeFromString(Room.serializer(), json)
    fun approval(json: String): AccessRequest = AppJson.decodeFromString(AccessRequest.serializer(), json)
    fun event(json: String): TranscriptEvent = AppJson.decodeFromString(TranscriptEvent.serializer(), json)
}
