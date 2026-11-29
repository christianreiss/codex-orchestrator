package io.uggs.orchestrator.core.model

import kotlinx.serialization.KSerializer
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

/**
 * The one JSON configuration of the app (PLAN §2.3). Every server field is nullable or defaulted, unknown
 * keys are ignored, an explicit `null` decodes like an absent field, and quoted numbers or unquoted ids are
 * accepted (`isLenient`). Wire enums use [WireEnumSerializer], so an unknown code is `Unknown`, never a crash.
 * A structurally wrong body still fails to decode; [io.uggs.orchestrator.core.network.ApiClient] reports it.
 */
val AppJson: Json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    coerceInputValues = true
    isLenient = true
    encodeDefaults = true
}

/** A server code with its wire spelling; [WireEnumSerializer] maps unknown spellings to the fallback. */
interface WireEnum { val wire: String }

/**
 * Decodes a string code into [T]; anything unknown, null or non-string becomes [fallback].
 * Subclass per enum: `object PresenceSerializer : WireEnumSerializer<Presence>("Presence", Presence.entries, Presence.Unknown)`.
 */
abstract class WireEnumSerializer<T>(name: String, private val values: List<T>, private val fallback: T) : KSerializer<T>
    where T : Enum<T>, T : WireEnum {
    override val descriptor: SerialDescriptor = PrimitiveSerialDescriptor("io.uggs.orchestrator.$name", PrimitiveKind.STRING)
    private val byWire = values.associateBy { it.wire }
    override fun serialize(encoder: Encoder, value: T) = encoder.encodeString(value.wire)
    override fun deserialize(decoder: Decoder): T {
        if (decoder is JsonDecoder) {
            val element = decoder.decodeJsonElement()
            val text = (element as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return fallback
            return byWire[text] ?: fallback
        }
        return byWire[decoder.decodeString()] ?: fallback
    }
    fun fromWire(value: String?): T = value?.let(byWire::get) ?: fallback
}

// ---- Null-safe access to free-form JSON (transcript payloads, room events, push data) ----
// Unlike org.json's optString, a JSON null or a value of the wrong type is null here, never "null".

fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

/** A non-blank string, trimmed. */
fun JsonObject.text(key: String): String? = str(key)?.trim()?.takeIf { it.isNotEmpty() }

fun JsonObject.long(key: String): Long? = (this[key] as? JsonPrimitive)?.let { p ->
    if (p.isString) p.content.toLongOrNull() else p.longOrNull ?: p.doubleOrNull?.takeIf { it % 1.0 == 0.0 }?.toLong()
}

fun JsonObject.int(key: String): Int? = long(key)?.takeIf { it in Int.MIN_VALUE..Int.MAX_VALUE }?.toInt()

fun JsonObject.double(key: String): Double? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull

fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull

fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject

fun JsonObject.arr(key: String): JsonArray? = this[key] as? JsonArray

/** True when [key] is present with a non-null value. */
fun JsonObject.present(key: String): Boolean = this[key].let { it != null && it !is JsonNull }

fun JsonArray.objects(): List<JsonObject> = mapNotNull { it as? JsonObject }

fun JsonArray.strings(): List<String> = mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }

/** A copy with [key] set (or removed for a null [value]); JsonObject itself is immutable. */
fun JsonObject.with(key: String, value: JsonElement?): JsonObject =
    JsonObject(if (value == null) this - key else this + (key to value))

fun JsonObject.with(key: String, value: String?): JsonObject = with(key, value?.let(::JsonPrimitive))
fun JsonObject.with(key: String, value: Number?): JsonObject = with(key, value?.let(::JsonPrimitive))
fun JsonObject.with(key: String, value: Boolean?): JsonObject = with(key, value?.let(::JsonPrimitive))

fun parseObject(text: String?): JsonObject? = text?.let { runCatching { AppJson.parseToJsonElement(it) as? JsonObject }.getOrNull() }
