package com.cosmaxis.lattis.mobile.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.heightIn
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.material3.TextButton
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp

/** Vault tab: key fingerprint, encrypted backup export/import, and lock. */
@Composable
fun VaultScreen(
    fingerprint: String,
    onLock: () -> Unit,
    onExport: (String) -> String,
    onImport: (String, String) -> Int,
) {
    var passphrase by remember { mutableStateOf("") }
    var envelope by remember { mutableStateOf("") }
    var status by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }

    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(14.dp)) {
                Text("Post-quantum vault", style = MaterialTheme.typography.titleMedium)
                Text("Algorithm: ML-KEM-768 + SLH-DSA", style = MaterialTheme.typography.bodySmall)
                Text("Key storage: Android Keystore (AES-256-GCM wrapped)", style = MaterialTheme.typography.bodySmall)
                if (fingerprint.isNotEmpty()) {
                    Text("Key fingerprint: ${fingerprint.take(16)}…", style = MaterialTheme.typography.bodySmall)
                }
                Button(onClick = onLock, modifier = Modifier.padding(top = 8.dp)) { Text("Lock vault") }
            }
        }
        OutlinedTextField(
            value = passphrase,
            onValueChange = { passphrase = it },
            modifier = Modifier.fillMaxWidth(),
            label = { Text("Backup passphrase (min 8 chars)") },
            visualTransformation = PasswordVisualTransformation(),
            singleLine = true,
        )
        Button(
            onClick = {
                try {
                    envelope = onExport(passphrase)
                    status = "Backup exported (${envelope.length} chars). Copy it to a safe place."
                    error = ""
                } catch (e: Exception) {
                    error = e.message ?: "Backup export failed"
                }
            },
            enabled = passphrase.length >= 8,
        ) { Text("Export encrypted backup") }
        // The encrypted envelope is shown in an editable field so it can be
        // copied out, stored, and pasted back on any device to restore.
        OutlinedTextField(
            value = envelope,
            onValueChange = { envelope = it },
            modifier = Modifier.fillMaxWidth().heightIn(min = 96.dp),
            label = { Text("Backup envelope (export output or paste one to import)") },
            minLines = 3,
            maxLines = 6,
        )
        val clipboard = LocalClipboardManager.current
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TextButton(onClick = { clipboard.setText(AnnotatedString(envelope)) }, enabled = envelope.isNotEmpty()) {
                Text("Copy envelope")
            }
            Button(
                onClick = {
                    try {
                        val count = onImport(passphrase, envelope.trim())
                        status = "Imported $count notes"
                        error = ""
                    } catch (e: Exception) {
                        error = e.message ?: "Backup import failed"
                    }
                },
                enabled = passphrase.length >= 8 && envelope.isNotBlank(),
            ) { Text("Import backup envelope") }
        }
        if (status.isNotEmpty()) Text(status, style = MaterialTheme.typography.bodySmall)
        if (error.isNotEmpty()) Text(error, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
    }
}
