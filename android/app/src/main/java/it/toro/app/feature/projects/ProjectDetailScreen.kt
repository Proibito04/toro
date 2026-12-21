package it.toro.app.feature.projects

import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.Chat
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import it.toro.app.core.theme.ToroMonoBody
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.*

@Composable
fun ProjectDetailScreen(
    slug: String,
    detail: ProjectDetailSnapshot?,
    links: List<ChatProjectLink>,
    linkableChats: List<LinkableChat>,
    isWorking: Boolean,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onOpenChat: () -> Unit,
    onOpenReminders: () -> Unit,
    onOpenSession: (String) -> Unit,
    onStartCodex: (prompt: String, useWorktree: Boolean) -> Unit,
    onLoadLinkableChats: () -> Unit,
    onLinkChat: (conversationId: String, autoTriage: Boolean, instructions: String) -> Unit,
    onUnlinkChat: (String) -> Unit,
    onRemoveProject: () -> Unit,
    onOpenFile: (Context, String) -> Unit,
    modifier: Modifier = Modifier,
) {
    BackHandler { onBack() }
    val context = LocalContext.current
    val haptics = rememberToroHaptics()
    val ext = ToroThemeTokens.colors
    var showCodexDialog by rememberSaveable { mutableStateOf(false) }
    var showLinkDialog by rememberSaveable { mutableStateOf(false) }
    var confirmRemove by rememberSaveable { mutableStateOf(false) }

    Column(modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().statusBarsPadding().padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Indietro") }
            Column(Modifier.weight(1f)) {
                Text(detail?.name ?: slug, style = MaterialTheme.typography.titleLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(slug, style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
            }
            IconButton(onClick = onRefresh) { Icon(Icons.Rounded.Refresh, "Aggiorna") }
            IconButton(onClick = { confirmRemove = true }) {
                Icon(Icons.Rounded.DeleteOutline, "Rimuovi progetto")
            }
        }

        if (detail == null || isWorking) {
            LinearProgressIndicator(Modifier.fillMaxWidth())
        }

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 112.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Quick actions row (Chat, Reminders, Start Codex)
            item(key = "actions") {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                    Button(
                        onClick = { haptics.tap(); onOpenChat() },
                        shape = RoundedCornerShape(14.dp),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 10.dp),
                        modifier = Modifier.weight(1f).heightIn(min = 46.dp),
                    ) {
                        Icon(Icons.AutoMirrored.Rounded.Chat, null, Modifier.size(16.dp))
                        Spacer(Modifier.width(5.dp))
                        Text("Chat", maxLines = 1, softWrap = false)
                    }
                    FilledTonalButton(
                        onClick = { haptics.tap(); onOpenReminders() },
                        shape = RoundedCornerShape(14.dp),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 10.dp),
                        modifier = Modifier.weight(1f).heightIn(min = 46.dp),
                    ) {
                        Icon(Icons.Rounded.TaskAlt, null, Modifier.size(16.dp))
                        Spacer(Modifier.width(5.dp))
                        Text("TODO", maxLines = 1, softWrap = false)
                    }
                    FilledTonalButton(
                        onClick = { haptics.tap(); showCodexDialog = true },
                        shape = RoundedCornerShape(14.dp),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 10.dp),
                        modifier = Modifier.weight(1f).heightIn(min = 46.dp),
                    ) {
                        Icon(Icons.Rounded.Terminal, null, Modifier.size(16.dp))
                        Spacer(Modifier.width(5.dp))
                        Text("Codex", maxLines = 1, softWrap = false)
                    }
                }
            }

            // Git & Repository Card
            detail?.let { d ->
                item(key = "git") {
                    ToroCard {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Icon(Icons.Rounded.AccountTree, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
                            Text(
                                d.git?.branch ?: "Repository",
                                style = ToroMonoLabel,
                                color = MaterialTheme.colorScheme.primary,
                            )
                            Spacer(Modifier.weight(1f))
                            d.git?.let { g ->
                                PriorityPill(
                                    label = if (g.changedFiles == 0) "Pulito" else "${g.changedFiles} modificati",
                                    urgent = g.changedFiles > 0,
                                )
                            }
                        }
                        if (d.description.isNotBlank()) {
                            Spacer(Modifier.height(8.dp))
                            Text(d.description, style = MaterialTheme.typography.bodyMedium)
                        }
                        Spacer(Modifier.height(6.dp))
                        Text(d.rootPath, style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        if (d.defaultSandbox.isNotBlank()) {
                            Text("Sandbox: ${d.defaultSandbox}", style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        if (!d.git?.status.isNullOrBlank()) {
                            Spacer(Modifier.height(10.dp))
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = ext.codeSurface,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Text(d.git!!.status, style = ToroMonoBody, modifier = Modifier.padding(10.dp))
                            }
                        }
                        if (!d.git?.log.isNullOrBlank()) {
                            Spacer(Modifier.height(8.dp))
                            Text("Ultimi commit", style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            Spacer(Modifier.height(4.dp))
                            Text(d.git!!.log, style = ToroMonoBody, maxLines = 4, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }

                // Codex Sessions
                item(key = "sessionsHeader") {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("Sessioni Codex", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                        TextButton(onClick = { showCodexDialog = true }) { Text("+ Nuova") }
                    }
                }
                if (d.recentSessions.isEmpty()) {
                    item(key = "noSessions") {
                        Text("Nessuna sessione Codex per questo progetto.", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                } else {
                    items(d.recentSessions, key = { "ps-${it.id}" }) { session ->
                        SessionListCard(session = session, onClick = { onOpenSession(session.id) })
                    }
                }

                // Linked Chats
                item(key = "linksHeader") {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("Chat collegate", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                        TextButton(onClick = {
                            onLoadLinkableChats()
                            showLinkDialog = true
                        }) { Text("+ Collega chat") }
                    }
                }
                if (links.isEmpty()) {
                    item(key = "noLinks") {
                        Text("Nessuna chat WhatsApp o Telegram collegata.", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                } else {
                    items(links, key = { "lnk-${it.id}" }) { link ->
                        ToroCard(contentPadding = PaddingValues(14.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Column(Modifier.weight(1f)) {
                                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                        ChannelBadge(link.platform)
                                        Text(link.chatTitle, style = MaterialTheme.typography.titleSmall)
                                    }
                                    Spacer(Modifier.height(4.dp))
                                    Text(
                                        if (link.autoTriage) "Auto-triage attivo" else "Solo contesto",
                                        style = ToroMonoLabel,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                IconButton(onClick = { onUnlinkChat(link.id) }, enabled = !isWorking) {
                                    Icon(Icons.Rounded.LinkOff, "Scollega ${link.chatTitle}")
                                }
                            }
                        }
                    }
                }

                // Project Files
                item(key = "filesHeader") {
                    Text("File del progetto (${d.files.size})", style = MaterialTheme.typography.titleMedium)
                }
                if (d.files.isEmpty()) {
                    item(key = "noFiles") {
                        Text("I file inviati nella chat di questo progetto compariranno qui.", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                } else {
                    items(d.files, key = { "f-${it.fileName}" }) { file ->
                        ToroCard(
                            onClick = { onOpenFile(context, file.fileName) },
                            contentPadding = PaddingValues(14.dp),
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                Icon(
                                    if (file.kind == "image") Icons.Rounded.Image else Icons.Rounded.Description,
                                    null,
                                    tint = MaterialTheme.colorScheme.primary,
                                )
                                Column(Modifier.weight(1f)) {
                                    Text(file.fileName, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    Text(
                                        "${formatBytes(file.sizeBytes)} · ${formatTimestampCompact(file.savedAt)}",
                                        style = ToroMonoLabel,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                Icon(Icons.AutoMirrored.Rounded.OpenInNew, null, Modifier.size(18.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                }
            }
        }
    }

    if (showCodexDialog) {
        StartCodexDialog(
            projectSlug = slug,
            busy = isWorking,
            onDismiss = { showCodexDialog = false },
            onStart = { prompt, worktree ->
                showCodexDialog = false
                onStartCodex(prompt, worktree)
            },
        )
    }

    if (showLinkDialog) {
        LinkChatPickerDialog(
            chats = linkableChats,
            busy = isWorking,
            onDismiss = { showLinkDialog = false },
            onLink = { id, autoTriage, notes ->
                showLinkDialog = false
                onLinkChat(id, autoTriage, notes)
            },
        )
    }

    if (confirmRemove) {
        AlertDialog(
            onDismissRequest = { confirmRemove = false },
            title = { Text("Rimuovere $slug da Toro?") },
            text = { Text("Rimuove solo la registrazione in Toro. I file sul server non vengono toccati.") },
            confirmButton = {
                TextButton(onClick = { confirmRemove = false; onRemoveProject() }) {
                    Text("Rimuovi", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = { TextButton(onClick = { confirmRemove = false }) { Text("Annulla") } },
        )
    }
}

@Composable
private fun LinkChatPickerDialog(
    chats: List<LinkableChat>,
    busy: Boolean,
    onDismiss: () -> Unit,
    onLink: (conversationId: String, autoTriage: Boolean, instructions: String) -> Unit,
) {
    var selected by remember { mutableStateOf<LinkableChat?>(null) }
    var autoTriage by rememberSaveable { mutableStateOf(true) }
    var notes by rememberSaveable { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Collega una chat") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (chats.isEmpty()) {
                    Text("Nessuna chat WhatsApp o Telegram sincronizzata.")
                } else {
                    LazyColumn(Modifier.heightIn(max = 220.dp)) {
                        items(chats, key = { it.id }) { chat ->
                            val isSel = selected?.id == chat.id
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
                            ) {
                                RadioButton(selected = isSel, onClick = { selected = chat })
                                Column(Modifier.weight(1f)) {
                                    Text(chat.title, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    Text(
                                        if (chat.source == "whatsapp") "WhatsApp" else "Telegram",
                                        style = ToroMonoLabel,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked = autoTriage, onCheckedChange = { autoTriage = it })
                        Text("Attiva auto-triage", style = MaterialTheme.typography.bodyMedium)
                    }
                    OutlinedTextField(
                        value = notes,
                        onValueChange = { notes = it },
                        label = { Text("Istruzioni triage (opzionale)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        },
        confirmButton = {
            Button(
                onClick = { selected?.let { onLink(it.id, autoTriage, notes) } },
                enabled = !busy && selected != null,
            ) { Text("Collega") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Annulla") } },
    )
}
