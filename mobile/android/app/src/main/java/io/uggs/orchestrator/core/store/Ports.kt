package io.uggs.orchestrator.core.store

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Seals and opens bytes. The production implementation is [KeystoreCipher]; JVM tests use an
 * in-memory AES key with the same layout, so store formats are tested without a device.
 */
interface SecretCipher {
    fun seal(plain: ByteArray): ByteArray
    /** Throws on a wrong key, truncated or tampered input. */
    fun open(sealed: ByteArray): ByteArray
}

/** A small persistent string map (SharedPreferences in the app, a map in tests). Writes are synchronous. */
interface KeyValueStore {
    fun getString(key: String): String?
    fun getLong(key: String, default: Long): Long
    fun getBoolean(key: String, default: Boolean): Boolean
    /** Applies all changes at once; returns false when the platform refused the write. */
    fun edit(block: Editor.() -> Unit): Boolean
    interface Editor {
        fun putString(key: String, value: String?)
        fun putLong(key: String, value: Long)
        fun putBoolean(key: String, value: Boolean)
        fun remove(key: String)
        fun clear()
    }
}

/** AES-GCM with a 12-byte IV prefix: `iv ‖ ciphertext+tag`. The layout every 0.x store used. */
open class AesGcmCipher(private val key: () -> SecretKey) : SecretCipher {
    override fun seal(plain: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(TRANSFORMATION).apply { init(Cipher.ENCRYPT_MODE, key()) }
        return cipher.iv + cipher.doFinal(plain)
    }
    override fun open(sealed: ByteArray): ByteArray {
        require(sealed.size >= IV_BYTES + TAG_BYTES) { "sealed value too short" }
        val cipher = Cipher.getInstance(TRANSFORMATION).apply {
            init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BYTES * 8, sealed.copyOfRange(0, IV_BYTES)))
        }
        return cipher.doFinal(sealed.copyOfRange(IV_BYTES, sealed.size))
    }
    companion object {
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BYTES = 16
    }
}

/**
 * The Android Keystore key every 0.x release used: alias `companion`, AES-GCM without padding.
 * Created on first use; never exported. Keeping the alias keeps the pairing across the 1.0 upgrade.
 */
class KeystoreCipher(private val alias: String = ALIAS) : AesGcmCipher({ keystoreKey(alias) }) {
    companion object {
        const val ALIAS = "companion"
        @Synchronized private fun keystoreKey(alias: String): SecretKey {
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            (store.getKey(alias, null) as? SecretKey)?.let { return it }
            return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
                init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
            }.generateKey()
        }
    }
}

class PrefsStore(context: Context, name: String) : KeyValueStore {
    private val prefs: SharedPreferences = context.applicationContext.getSharedPreferences(name, Context.MODE_PRIVATE)
    override fun getString(key: String): String? = prefs.getString(key, null)
    override fun getLong(key: String, default: Long): Long = runCatching { prefs.getLong(key, default) }.getOrDefault(default)
    override fun getBoolean(key: String, default: Boolean): Boolean = runCatching { prefs.getBoolean(key, default) }.getOrDefault(default)
    override fun edit(block: KeyValueStore.Editor.() -> Unit): Boolean {
        val editor = prefs.edit()
        object : KeyValueStore.Editor {
            override fun putString(key: String, value: String?) { editor.putString(key, value) }
            override fun putLong(key: String, value: Long) { editor.putLong(key, value) }
            override fun putBoolean(key: String, value: Boolean) { editor.putBoolean(key, value) }
            override fun remove(key: String) { editor.remove(key) }
            override fun clear() { editor.clear() }
        }.block()
        return editor.commit()
    }
}

/** For tests and for the not-yet-paired state. */
class MemoryStore : KeyValueStore {
    private val values = linkedMapOf<String, Any>()
    @Synchronized override fun getString(key: String): String? = values[key] as? String
    @Synchronized override fun getLong(key: String, default: Long): Long = values[key] as? Long ?: default
    @Synchronized override fun getBoolean(key: String, default: Boolean): Boolean = values[key] as? Boolean ?: default
    @Synchronized override fun edit(block: KeyValueStore.Editor.() -> Unit): Boolean {
        val next = LinkedHashMap(values)
        object : KeyValueStore.Editor {
            override fun putString(key: String, value: String?) { if (value == null) next.remove(key) else next[key] = value }
            override fun putLong(key: String, value: Long) { next[key] = value }
            override fun putBoolean(key: String, value: Boolean) { next[key] = value }
            override fun remove(key: String) { next.remove(key) }
            override fun clear() { next.clear() }
        }.block()
        values.clear(); values.putAll(next)
        return true
    }
    @Synchronized fun snapshot(): Map<String, Any> = LinkedHashMap(values)
}
