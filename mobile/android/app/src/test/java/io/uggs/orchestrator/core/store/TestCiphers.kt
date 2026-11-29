package io.uggs.orchestrator.core.store

import java.io.File
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** A JVM stand-in for the Keystore key `companion`: same algorithm and layout, a key held in memory. */
internal object TestCiphers {
    fun newKey(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    fun cipher(key: SecretKey = newKey()) = AesGcmCipher { key }

    /** Exactly what 0.x `ConnectionStore.save` / `savePendingStart` wrote: base64 NO_WRAP of `iv ‖ AES-GCM(json)`. */
    fun legacyPrefsValue(key: SecretKey, json: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key) }
        val encrypted = cipher.doFinal(json.toByteArray(Charsets.UTF_8))
        return Base64.getEncoder().encodeToString(cipher.iv + encrypted)
    }

    /** Exactly what 0.x `ConnectionStore.encryptCache` produced for `ChatCacheStore` files. */
    fun legacyFileBytes(key: SecretKey, text: String): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key) }
        return cipher.iv + cipher.doFinal(text.toByteArray(Charsets.UTF_8))
    }

    fun legacyOpen(key: SecretKey, bytes: ByteArray): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes.copyOfRange(0, 12))) }
        return String(cipher.doFinal(bytes.copyOfRange(12, bytes.size)), Charsets.UTF_8)
    }

    /** A fresh directory under the module's build dir (/tmp is tmpfs on the CI host). */
    fun tempDir(name: String): File = File(System.getProperty("user.dir"), "build/tmp/unit-files/$name-${System.nanoTime()}").apply { mkdirs() }

    fun fixture(name: String): String = requireNotNull(TestCiphers::class.java.getResource("/fixtures/$name")) { "missing fixture $name" }.readText()
}
