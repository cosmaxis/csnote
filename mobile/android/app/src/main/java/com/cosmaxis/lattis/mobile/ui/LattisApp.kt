package com.cosmaxis.lattis.mobile.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.LockOpen
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import kotlinx.coroutines.delay
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.cosmaxis.lattis.mobile.data.LattisCoreBridge
import com.cosmaxis.lattis.mobile.data.Note
import com.cosmaxis.lattis.mobile.vault.BiometricUnlock
import androidx.fragment.app.FragmentActivity
import java.util.UUID

private enum class Tab(val label: String) { Notes("Notes"), SmartView("Smart View"), Vault("Vault") }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LattisApp() {
    val context = LocalContext.current
    val activity = context as? FragmentActivity
    val bridge = remember { LattisCoreBridge(context) }
    val unlock = remember { activity?.let { BiometricUnlock(it) } }
    // Fail closed: without a biometric controller (wrong host activity) the
    // vault stays locked and shows an error instead of opening.
    var unlocked by remember { mutableStateOf(false) }
    var unlockError by remember { mutableStateOf<String?>(null) }
    var tab by remember { mutableStateOf(Tab.Notes) }
    val notes = remember { mutableStateListOf<Note>().apply { addAll(Note.sample()) } }
    var query by remember { mutableStateOf("") }
    var debouncedQuery by remember { mutableStateOf("") }
    var captureOpen by remember { mutableStateOf(false) }
    var fingerprint by remember { mutableStateOf("") }
    var noteError by remember { mutableStateOf<String?>(null) }
    var indexVersion by remember { mutableStateOf(0) }
    // One Rust SearchEngine per note-set version, reused across keystrokes.
    val searchIndex = remember(indexVersion) { bridge.createIndex(notes.toList()) }
    androidx.compose.runtime.DisposableEffect(searchIndex) {
        onDispose { searchIndex.destroy() }
    }
    LaunchedEffect(query) {
        delay(200)
        debouncedQuery = query
    }

    fun refreshFingerprint() {
        fingerprint = try { bridge.keyFingerprint() } catch (error: Exception) { "" }
    }

    if (!unlocked) {
        Column(
            modifier = Modifier.fillMaxSize().padding(32.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Icon(Icons.Filled.Lock, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
            Spacer(Modifier.height(12.dp))
            Text("Lattis is locked", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
            Spacer(Modifier.height(8.dp))
            Text("Unlock with ${unlock?.availabilityLabel() ?: "device credential"} to open your post-quantum vault.")
            Spacer(Modifier.height(16.dp))
            Button(onClick = {
                if (unlock == null) {
                    unlockError = "Biometric authentication is unavailable on this screen."
                } else {
                    unlock.unlock { ok, message ->
                        unlocked = ok
                        unlockError = message
                        if (ok) refreshFingerprint()
                    }
                }
            }) { Text("Unlock") }
            unlockError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        }
        return
    }

    val visibleNotes = remember(indexVersion, debouncedQuery) {
        val trimmed = debouncedQuery.trim()
        when {
            trimmed.isEmpty() -> notes.sortedByDescending { it.updatedAt }
            else -> runCatching { bridge.searchWithIndex(searchIndex, trimmed) }.getOrNull().orEmpty().ifEmpty {
                notes.filter { it.displayTitle.contains(trimmed, ignoreCase = true) || it.content.contains(trimmed, ignoreCase = true) }
            }
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(title = { Text(if (tab == Tab.Notes) "Lattis" else tab.label) })
        },
        bottomBar = {
            NavigationBar {
                Tab.entries.forEach { entry ->
                    NavigationBarItem(
                        selected = tab == entry,
                        onClick = { tab = entry },
                        icon = {
                            Icon(
                                when (entry) {
                                    Tab.Notes -> Icons.Filled.Search
                                    Tab.SmartView -> Icons.Filled.Add
                                    Tab.Vault -> Icons.Filled.Lock
                                },
                                contentDescription = entry.label,
                            )
                        },
                        label = { Text(entry.label) },
                    )
                }
            }
        },
        floatingActionButton = {
            if (tab == Tab.Notes) {
                ExtendedFloatingActionButton(
                    onClick = { captureOpen = true },
                    icon = { Icon(Icons.Filled.Add, contentDescription = null) },
                    text = { Text("Quick Capture") },
                )
            }
        },
    ) { padding ->
        Column(modifier = Modifier.padding(padding).fillMaxSize()) {
            when (tab) {
                Tab.Notes -> {
                    OutlinedTextField(
                        value = query,
                        onValueChange = { query = it },
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                        placeholder = { Text("Search notes, cat:, tag:, is:pinned") },
                        singleLine = true,
                    )
                    noteError?.let { message ->
                        Text(
                            message,
                            color = MaterialTheme.colorScheme.error,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                        )
                    }
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = androidx.compose.foundation.layout.PaddingValues(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        items(visibleNotes, key = { it.id }) { note ->
                            NoteCard(
                                note = note,
                                onToggleSeal = {
                                    val index = notes.indexOfFirst { it.id == note.id }
                                    if (index >= 0) {
                                        try {
                                            notes[index] = if (note.security.sealed) {
                                                val plain = bridge.unseal(note)
                                                note.copy(
                                                    title = plain.title,
                                                    content = plain.content,
                                                    summary = plain.summary,
                                                    category = plain.category,
                                                    tags = plain.tags,
                                                    security = com.cosmaxis.lattis.mobile.data.NoteSecurity(),
                                                )
                                            } else {
                                                bridge.seal(note)
                                            }
                                            noteError = null
                                            indexVersion += 1
                                        } catch (error: Exception) {
                                            noteError = error.message ?: "Seal/unseal failed"
                                        }
                                    }
                                },
                            )
                        }
                    }
                }
                Tab.SmartView -> SmartViewScreen(notes = notes.toList())
                Tab.Vault -> {
                    val vaultNotes = notes.toList()
                    VaultScreen(
                        fingerprint = fingerprint,
                        onLock = {
                            unlock?.lock()
                            unlocked = false
                        },
                        onExport = { passphrase -> bridge.exportBackup(passphrase, vaultNotes) },
                        onImport = { passphrase, envelope ->
                            val restored = bridge.importBackup(passphrase, envelope)
                            notes.clear()
                            notes.addAll(restored)
                            indexVersion += 1
                            restored.size
                        },
                    )
                }
            }
        }
    }

    if (captureOpen) {
        QuickCaptureDialog(
            onDismiss = { captureOpen = false },
            onSave = { text ->
                val trimmed = text.trim()
                val now = System.currentTimeMillis()
                val note = Note(
                    id = UUID.randomUUID().toString().lowercase(),
                    title = trimmed.lineSequence().firstOrNull()?.take(80) ?: "",
                    content = trimmed,
                    summary = "",
                    category = "Uncategorized",
                    tags = emptyList(),
                    pinned = false,
                    createdAt = now,
                    updatedAt = now,
                )
                notes.add(0, note)
                indexVersion += 1
                captureOpen = false
            },
        )
    }
}

@Composable
private fun NoteCard(note: Note, onToggleSeal: () -> Unit) {
    Card(modifier = Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(14.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    note.displayTitle,
                    style = MaterialTheme.typography.titleMedium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (note.summary.isNotEmpty()) {
                    Text(note.summary, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                Text(note.category, style = MaterialTheme.typography.labelSmall)
            }
            IconButton(onClick = onToggleSeal) {
                Icon(
                    if (note.security.sealed) Icons.Filled.Lock else Icons.Filled.LockOpen,
                    contentDescription = if (note.security.sealed) "Unseal note" else "Seal note with PQ vault",
                )
            }
        }
    }
}

@Composable
private fun QuickCaptureDialog(onDismiss: () -> Unit, onSave: (String) -> Unit) {
    var text by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Quick Capture") },
        text = {
            OutlinedTextField(
                value = text,
                onValueChange = { text = it },
                modifier = Modifier.fillMaxWidth(),
                placeholder = { Text("What's on your mind?") },
                minLines = 4,
            )
        },
        confirmButton = {
            TextButton(onClick = { onSave(text) }, enabled = text.isNotBlank()) { Text("Save") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel") }
        },
    )
}
