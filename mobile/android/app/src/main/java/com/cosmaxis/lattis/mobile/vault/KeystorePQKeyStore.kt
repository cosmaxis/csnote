package com.cosmaxis.lattis.mobile.vault

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.content.Context
import android.content.SharedPreferences
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Stores the workspace post-quantum key pair (`PqKeyPairMeta` JSON) encrypted
 * with an AES-256-GCM key that lives inside the Android Keystore.
 *
 * The secret key material never leaves the device: the Keystore key is
 * non-exportable (hardware-backed when available), and only the keystore
 * ciphertext of the key pair JSON is kept in app-private preferences.
 */
class KeystorePQKeyStore(private val prefs: SharedPreferences) {
    constructor(context: Context) : this(
        context.applicationContext.getSharedPreferences("lattis-mobile-vault", Context.MODE_PRIVATE)
    )

    private val keyAlias = "lattis-pq-keypair-wrap"

    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        (keyStore.getKey(keyAlias, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                keyAlias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setUserAuthenticationRequired(false)
                .build()
        )
        return generator.generateKey()
    }

    /**
     * Returns the stored key pair JSON, or `null` only when no key pair has been
     * stored yet. Read/decrypt failures are thrown instead of returning `null`
     * so a transient Keystore error never makes the caller generate a fresh key
     * and overwrite the existing key material.
     */
    fun loadKeyPairJson(): String? {
        val stored = prefs.getString(KEY_PAIR_ENTRY, null) ?: return null
        val blob = Base64.decode(stored, Base64.NO_WRAP)
        if (blob.isEmpty()) throw IllegalStateException("Stored Lattis key pair is empty")
        val ivLength = blob[0].toInt()
        if (ivLength <= 0 || 1 + ivLength >= blob.size) {
            throw IllegalStateException("Stored Lattis key pair has an invalid envelope")
        }
        val iv = blob.copyOfRange(1, 1 + ivLength)
        val ciphertext = blob.copyOfRange(1 + ivLength, blob.size)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
        return String(cipher.doFinal(ciphertext), Charsets.UTF_8)
    }

    fun saveKeyPairJson(json: String) {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(json.toByteArray(Charsets.UTF_8))
        val blob = byteArrayOf(iv.size.toByte()) + iv + ciphertext
        prefs.edit().putString(KEY_PAIR_ENTRY, Base64.encodeToString(blob, Base64.NO_WRAP)).apply()
    }

    fun deleteKeyPair() {
        prefs.edit().remove(KEY_PAIR_ENTRY).apply()
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        if (keyStore.containsAlias(keyAlias)) keyStore.deleteEntry(keyAlias)
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val KEY_PAIR_ENTRY = "pq_keypair_keystore_blob"
    }
}
