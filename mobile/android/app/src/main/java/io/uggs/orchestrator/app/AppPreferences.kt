package io.uggs.orchestrator.app

import io.uggs.orchestrator.core.store.KeyValueStore
import io.uggs.orchestrator.ui.theme.Appearance
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** Why the last pairing ended; the pairing screen says it once. */
enum class SessionEnd {
    /** The server revoked or expired this device (confirmed by a second `/me`). */
    Revoked,
    /** The stored pairing could not be opened (Keystore key lost); it was set aside, not wiped. */
    Unreadable,
    /**
     * Signed out on this phone, but the server revoke was given up on a certificate that could not be verified
     * ([io.uggs.orchestrator.data.RevokeOutcome.Abandoned]): the device may still be listed on the server.
     */
    RevokeNotDelivered,
}

/**
 * Device-local, non-secret preferences (the `app-flags` store): the theme choice and the name this
 * device was paired under (the server does not return it on `/me`).
 */
class AppPreferences(private val store: KeyValueStore) {
    private val appearanceState = MutableStateFlow(readAppearance())
    val appearance: StateFlow<Appearance> = appearanceState.asStateFlow()

    private fun readAppearance(): Appearance =
        store.getString(APPEARANCE)?.let { raw -> Appearance.entries.firstOrNull { it.name == raw } } ?: Appearance.System

    fun setAppearance(value: Appearance) {
        store.edit { putString(APPEARANCE, value.name) }
        appearanceState.value = value
    }

    fun deviceName(deviceId: String): String? = store.getString(DEVICE_NAME + deviceId)
    fun setDeviceName(deviceId: String, name: String) { store.edit { putString(DEVICE_NAME + deviceId, name) } }

    companion object {
        const val APPEARANCE = "appearance"
        const val DEVICE_NAME = "device_name:"
    }
}
