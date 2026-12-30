package com.cosmaxis.lattis.mobile.vault

import android.os.Build
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity

/**
 * BiometricPrompt gate in front of the vault. The key pair itself stays in
 * [KeystorePQKeyStore]; this only decides whether the UI may read it at launch.
 */
class BiometricUnlock(private val activity: FragmentActivity) {
    var isUnlocked: Boolean = false
        private set

    /**
     * BIOMETRIC_STRONG | DEVICE_CREDENTIAL is only supported from Android 11
     * (API 30); Android 9-10 (API 28-29) reject it in PromptInfo.Builder.build().
     * On API 28-29 fall back to BIOMETRIC_WEAK, which BiometricPrompt supports
     * together with the framework device-credential fallback.
     */
    private fun supportedAuthenticators(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            BiometricManager.Authenticators.BIOMETRIC_STRONG or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL
        } else {
            BiometricManager.Authenticators.BIOMETRIC_WEAK
        }

    fun availabilityLabel(): String {
        val manager = BiometricManager.from(activity)
        return when (manager.canAuthenticate(supportedAuthenticators())) {
            BiometricManager.BIOMETRIC_SUCCESS -> "biometrics"
            else -> "device credential"
        }
    }

    fun unlock(onResult: (Boolean, String?) -> Unit) {
        val executor = ContextCompat.getMainExecutor(activity)
        val prompt = BiometricPrompt(
            activity,
            executor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    isUnlocked = true
                    onResult(true, null)
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    onResult(false, errString.toString())
                }

                override fun onAuthenticationFailed() {
                    // A single bad scan; the prompt stays open for a retry.
                }
            }
        )
        val info = try {
            BiometricPrompt.PromptInfo.Builder()
                .setTitle("Unlock Lattis")
                .setSubtitle("Authenticate to open your post-quantum vault")
                .setAllowedAuthenticators(supportedAuthenticators())
                .build()
        } catch (error: IllegalArgumentException) {
            onResult(false, "Biometric authentication is unavailable on this device.")
            return
        }
        prompt.authenticate(info)
    }

    fun lock() {
        isUnlocked = false
    }
}
