package io.uggs.orchestrator.chat.data

import io.uggs.orchestrator.core.store.KeyValueStore
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlin.math.roundToLong

/** Choices of this device in Iris Chat, as the console keeps them in the browser. */
class ChatPrefs(private val store: KeyValueStore) {
    private val webSearchState = MutableStateFlow(store.getBoolean(WEB_SEARCH, true))
    /** Whether a new message may search the web. */
    val webSearch: StateFlow<Boolean> = webSearchState.asStateFlow()
    fun setWebSearch(on: Boolean) { webSearchState.value = on; store.edit { putBoolean(WEB_SEARCH, on) } }

    private val voiceState = MutableStateFlow(Voice(store.getString(VOICE) ?: "F2", store.getLong(SPEED, 105) / 100.0))
    /** The voice that speaks and reads out. */
    val voice: StateFlow<Voice> = voiceState.asStateFlow()
    fun setVoice(voice: Voice) { voiceState.value = voice; store.edit { putString(VOICE, voice.name); putLong(SPEED, (voice.speed * 100).roundToLong()) } }

    data class Voice(val name: String, val speed: Double)

    private companion object {
        const val WEB_SEARCH = "chat.web_search"
        const val VOICE = "chat.voice"
        const val SPEED = "chat.voice_speed"
    }
}
