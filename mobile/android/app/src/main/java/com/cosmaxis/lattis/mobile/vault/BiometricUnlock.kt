package com.cosmaxis.lattis.mobile.vault

import android.os.Build
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity

/**
 * BiometricPrompt gate in front of the vault: strong biometrics with device-credential
 * fallback on Android 11+, biometric-only prompt with a Cancel button on Android 8-10. The key pair itself stays in
 * [KeystorePQKeyStore]; this only decides whether the UI may read it at launch.
 */
class BiometricUnlock(private val activity: FragmentActivity) {
    var isUnlocked: Boolean = false
        private set

    /**
     * BIOMETRIC_STRONG | DEVICE_CREDENTIAL is only supported from Android 11
     * (API 30); Android 9-10 (API 28-29) reject that combination in
     * PromptInfo.Builder.build(). On API 26-29 we therefore ask for a
     * biometric-only prompt (BIOMETRIC_WEAK) and must supply a negative
     * button, which AndroidX requires whenever device-credential is not
     * enabled (otherwise build() throws).
     */
    private fun usesDeviceCredential(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R

    private fun supportedAuthenticators(): Int =
        if (usesDeviceCredential()) {
            BiometricManager.Authenticators.BIOMETRIC_STRONG or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL
        } else {
            BiometricManager.Authenticators.BIOMETRIC_WEAK
        }

    fun availabilityLabel(): String {
        val manager = BiometricManager.from(activity)
        return when (manager.canAuthenticate(supportedAuthenticators())) {
            BiometricManager.BIOMETRIC_SUCCESS -> "biometrics"
            else -> if (usesDeviceCredential()) "device credential" else "device biometrics"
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
            val builder = BiometricPrompt.PromptInfo.Builder()
                .setTitle("Unlock Lattis")
                .setSubtitle("Authenticate to open your post-quantum vault")
                .setAllowedAuthenticators(supportedAuthenticators())
            if (!usesDeviceCredential()) {
                // Required by AndroidX when DEVICE_CREDENTIAL is not enabled.
                builder.setNegativeButtonText("Cancel")
            }
            builder.build()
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
