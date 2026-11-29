package io.uggs.orchestrator.domain.timeline

import io.uggs.orchestrator.core.model.TranscriptEvent
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Builders for transcript and room events in timeline tests. */
internal fun portalEvent(cursor: Long, type: String, time: String?, payload: JsonObject): TranscriptEvent =
    TranscriptEvent(cursor = cursor, type = type, createdAt = time, payload = payload)

internal fun portal(cursor: Long, type: String, time: String?, text: String = "Message $cursor", extra: JsonObjectBuilder.() -> Unit = {}): TranscriptEvent =
    portalEvent(cursor, type, time, buildJsonObject { put("text", text); extra() })

internal fun strings(vararg values: String): JsonArray = JsonArray(values.map(::JsonPrimitive))

internal fun JsonObject.plus(key: String, value: JsonElement): JsonObject = JsonObject(this + (key to value))
internal fun JsonObject.plus(key: String, value: String): JsonObject = plus(key, JsonPrimitive(value))

internal fun roomEvent(id: String, actor: String?, time: String, content: String = "Hello $id", kind: String? = "chat"): JsonObject = buildJsonObject {
    put("id", id); put("created_at", time); put("content", content); put("name", actor?.substringAfter(':') ?: "Liliana")
    actor?.let { put("actor", it) }; kind?.let { put("kind", it) }
}
