package com.cosmaxis.lattis.mobile.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import com.cosmaxis.lattis.mobile.data.Note

/** Smart View tab: open tasks across the vault and structure-aware note view. */
@Composable
fun SmartViewScreen(notes: List<Note>) {
    val openTasks = remember(notes) {
        notes.flatMap { note ->
            SmartBlock.parse(note.content).filterIsInstance<SmartBlock.Task>()
                .filterNot { it.done }
                .map { note.id to it.text }
        }
    }
    var selected by remember { mutableStateOf<Note?>(null) }
    val active = selected

    Column(modifier = Modifier.fillMaxSize().padding(16.dp)) {
        if (active != null) {
            Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                Text(active.displayTitle, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
                androidx.compose.material3.TextButton(onClick = { selected = null }) { Text("Back") }
            }
            LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                itemsIndexed(SmartBlock.parse(active.content)) { _, block -> SmartBlockRow(block) }
            }
        } else {
            LazyColumn(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                item { Text("Open tasks", style = MaterialTheme.typography.titleMedium) }
                if (openTasks.isEmpty()) {
                    item { Text("Nothing open. Add a task with - [ ] in Quick Capture.", style = MaterialTheme.typography.bodySmall) }
                }
                items(openTasks) { (noteId, text) ->
                    Card(modifier = Modifier.fillMaxWidth()) {
                        Text("○  $text", modifier = Modifier.padding(12.dp))
                    }
                }
                item { Text("Notes", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 8.dp)) }
                items(notes.sortedByDescending { it.updatedAt }, key = { it.id }) { note ->
                    Card(
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { selected = note },
                    ) {
                        Column(modifier = Modifier.padding(14.dp)) {
                            Text(note.displayTitle, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                            val blocks = SmartBlock.parse(note.content)
                            val open = blocks.count { it is SmartBlock.Task && !it.done }
                            val structured = blocks.any { it is SmartBlock.Heading || it is SmartBlock.Bullet || it is SmartBlock.Task }
                            Text(
                                if (structured) "Structured · $open open tasks" else note.content.take(120),
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SmartBlockRow(block: SmartBlock) {
    when (block) {
        is SmartBlock.Heading -> Text(
            block.text,
            style = when (block.level) {
                1 -> MaterialTheme.typography.headlineSmall
                2 -> MaterialTheme.typography.titleLarge
                else -> MaterialTheme.typography.titleMedium
            },
            fontWeight = FontWeight.Bold,
        )
        is SmartBlock.Bullet -> Text("•  ${block.text}", style = MaterialTheme.typography.bodyMedium)
        is SmartBlock.Task -> Text(
            "${if (block.done) "☑" else "☐"}  ${block.text}",
            style = MaterialTheme.typography.bodyMedium,
            textDecoration = if (block.done) TextDecoration.LineThrough else TextDecoration.None,
        )
        is SmartBlock.Paragraph -> Text(block.text, style = MaterialTheme.typography.bodyMedium)
    }
}
