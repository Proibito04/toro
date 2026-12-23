package it.toro.app.feature.projects

import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import it.toro.app.ChatComposer
import it.toro.app.ChatState
import it.toro.app.ChatThread
import it.toro.app.core.theme.ToroMonoBody
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.*

/** Work shown before "Mostra tutti": enough for today, short enough to keep the rest in reach */
private const val WORK_PREVIEW = 4

private enum class ProjectSection { Chats, Files, Folder }

/**
 * One project. The field at the bottom is the main action: a question or a job, to the project's own
 * chat. Above it: what waits for Edoardo, the chat, the work. The rest stays folded.
 */
@Composable
internal fun ProjectDetailScreen(
    slug: String,
    name: String,
    detail: ProjectDetailSnapshot?,
    thread: ChatThread,
    decisions: List<DecisionItem>,
    work: List<WorkItem>,
    t3Access: T3Access,
    links: List<ChatProjectLink>,
    linkableChats: List<LinkableChat>,
    isWorking: Boolean,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onOpenChat: () -> Unit,
    onPickFiles: () -> Unit,
    onOpenDecision: (String) -> Unit,
    onOpenWork: (WorkItem) -> Unit,
    onOpenReminders: () -> Unit,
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
    val chat by thread.state.collectAsState()
    var menu by remember { mutableStateOf(false) }
    var showCodexDialog by rememberSaveable { mutableStateOf(false) }
    var showLinkDialog by rememberSaveable { mutableStateOf(false) }
    var confirmRemove by rememberSaveable { mutableStateOf(false) }
    var showAllWork by rememberSaveable(slug) { mutableStateOf(false) }
    var openSection by rememberSaveable(slug) { mutableStateOf<ProjectSection?>(null) }
    val toggle: (ProjectSection) -> Unit = { section -> openSection = section.takeIf { it != openSection } }

    // The field needs to know whether Toro is still answering the previous message
    LaunchedEffect(thread) { thread.refresh() }
    PollWhile(chat.isThinking, everyMs = 4_000, action = thread::refresh)

    Column(modifier.fillMaxSize().statusBarsPadding().dockOrKeyboardPadding(0.dp)) {
        ToroBackHeader(
            title = detail?.name ?: name,
            onBack = onBack,
            working = detail == null || isWorking,
        ) {
            Box {
                IconButton(onClick = { menu = true }, modifier = Modifier.size(48.dp)) {
                    Icon(Icons.Rounded.MoreVert, "Altre azioni")
                }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(text = { Text("Aggiorna") }, onClick = { menu = false; onRefresh() })
                    DropdownMenuItem(
                        text = { Text("Nuova sessione Codex") },
                        onClick = { menu = false; showCodexDialog = true },
                    )
                    DropdownMenuItem(
                        text = { Text("Rimuovi da Toro", color = MaterialTheme.colorScheme.error) },
                        onClick = { menu = false; confirmRemove = true },
                    )
                }
            }
        }

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth().testTag("projectDetail"),
            contentPadding = PaddingValues(top = 4.dp, bottom = 16.dp),
        ) {
            if (decisions.isNotEmpty()) {
                item(key = "decisionsHeader") { ToroSectionHeader("Aspettano una conferma", count = decisions.size) }
                items(decisions, key = { "dec-${it.id}" }) { decision ->
                    ProjectDecisionRow(decision, onClick = { haptics.tap(); onOpenDecision(decision.id) })
                }
            }

            item(key = "chat") { ProjectChatCard(chat, onClick = { haptics.tap(); onOpenChat() }) }

            item(key = "workHeader") {
                ToroSectionHeader(
                    title = "Lavori",
                    trailing = if (work.size <= WORK_PREVIEW) null else {
                        {
                            TextButton(onClick = { showAllWork = !showAllWork }, Modifier.heightIn(min = 48.dp)) {
                                Text(if (showAllWork) "Mostra meno" else "Mostra tutti (${work.size})")
                            }
                        }
                    },
                )
            }
            item(key = "workNote") {
                WorkNote(
                    t3Access, isEmpty = work.isEmpty(),
                    emptyText = "Ancora nessun lavoro. Scrivi qui sotto cosa ti serve: Toro lo avvia e lo trovi qui.",
                    modifier = Modifier.padding(horizontal = 20.dp).padding(bottom = 4.dp),
                )
            }
            items(if (showAllWork) work else work.take(WORK_PREVIEW), key = { it.key }) { item ->
                WorkRow(
                    item,
                    onClick = { haptics.tap(); onOpenWork(item) },
                    modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 5.dp),
                )
            }

            item(key = "moreHeader") { ToroSectionHeader("Altro", modifier = Modifier.padding(top = 12.dp)) }
            item(key = "reminders") {
                NavigationRow(
                    "Promemoria del progetto", Icons.Rounded.TaskAlt,
                    onClick = { haptics.tap(); onOpenReminders() },
                )
            }

            item(key = "links") {
                DisclosureRow(
                    title = "Chat collegate",
                    summary = if (links.isEmpty()) "Nessuna" else links.joinToString(", ") { it.chatTitle },
                    icon = Icons.Rounded.Forum,
                    expanded = openSection == ProjectSection.Chats,
                    onToggle = { toggle(ProjectSection.Chats) },
                )
            }
            if (openSection == ProjectSection.Chats) {
                items(links, key = { "lnk-${it.id}" }) { link -> LinkedChatRow(link, enabled = !isWorking) { onUnlinkChat(link.id) } }
                item(key = "linkChat") {
                    TextButton(
                        onClick = { onLoadLinkableChats(); showLinkDialog = true },
                        modifier = Modifier.padding(start = 44.dp).heightIn(min = 48.dp),
                    ) { Text("Collega una chat") }
                }
            }

            detail?.let { d ->
                item(key = "files") {
                    DisclosureRow(
                        title = "File",
                        summary = when (d.files.size) {
                            0 -> "Nessuno"
                            1 -> d.files.first().fileName
                            else -> "${d.files.size} file inviati a Toro"
                        },
                        icon = Icons.Rounded.AttachFile,
                        expanded = openSection == ProjectSection.Files,
                        onToggle = { toggle(ProjectSection.Files) },
                    )
                }
                if (openSection == ProjectSection.Files) {
                    if (d.files.isEmpty()) item(key = "noFiles") {
                        Text(
                            "Qui trovi i file che invii nella chat di questo progetto.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(start = 56.dp, end = 20.dp, bottom = 12.dp),
                        )
                    }
                    items(d.files, key = { "f-${it.fileName}" }) { file ->
                        ProjectFileRow(file, onClick = { onOpenFile(context, file.fileName) })
                    }
                }

                item(key = "folder") {
                    DisclosureRow(
                        title = if (d.git == null) "Cartella" else "Git e cartella",
                        summary = d.git?.let { git ->
                            val changes = when (git.changedFiles) {
                                0 -> "nessuna modifica"
                                1 -> "1 file modificato"
                                else -> "${git.changedFiles} file modificati"
                            }
                            "${git.branch} · $changes"
                        } ?: d.rootPath,
                        icon = Icons.Rounded.AccountTree,
                        expanded = openSection == ProjectSection.Folder,
                        onToggle = { toggle(ProjectSection.Folder) },
                    )
                }
                if (openSection == ProjectSection.Folder) item(key = "folderDetail") { FolderDetail(d) }
            }
        }

        HorizontalDivider(color = ToroThemeTokens.colors.subtleBorder)
        ChatComposer(
            thread, chat,
            onPick = onPickFiles,
            placeholder = "Chiedi o affida un lavoro…",
            onSent = onOpenChat,
        )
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
private fun ProjectDecisionRow(decision: DecisionItem, onClick: () -> Unit) {
    ToroCard(
        onClick = onClick,
        borderColor = ToroThemeTokens.colors.filetto,
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 5.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Column(Modifier.weight(1f)) {
                Text(decision.typeLabel, style = MaterialTheme.typography.titleSmall)
                Text(
                    decision.summary ?: decision.previewText,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Icon(Icons.Rounded.ChevronRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** The mark Toro puts before a result of T3 in the chat history */
private val T3_REPORT_PREFIX = Regex("^\\[T3 [^\\]]*\\]\\s*")

@Composable
private fun ProjectChatCard(chat: ChatState, onClick: () -> Unit) {
    val last = chat.window.messages.firstOrNull()
    ToroCard(
        onClick = onClick,
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 5.dp).testTag("projectChat"),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Icon(Icons.Rounded.ChatBubbleOutline, null, Modifier.size(22.dp), tint = MaterialTheme.colorScheme.primary)
            Column(Modifier.weight(1f)) {
                Text("Chat del progetto", style = MaterialTheme.typography.titleSmall)
                Text(
                    when {
                        chat.isThinking -> "Toro sta lavorando alla risposta…"
                        last == null -> "Ancora nessun messaggio"
                        else -> (if (last.isMine) "Tu: " else "Toro: ") + last.content.replace(T3_REPORT_PREFIX, "").trim()
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Icon(Icons.Rounded.ChevronRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun NavigationRow(title: String, icon: ImageVector, onClick: () -> Unit) {
    ListItem(
        headlineContent = { Text(title) },
        leadingContent = { Icon(icon, null) },
        trailingContent = { Icon(Icons.Rounded.ChevronRight, null) },
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
        modifier = Modifier.clickable(role = Role.Button, onClick = onClick),
    )
}

/** A folded section: its summary often answers the question without opening it */
@Composable
internal fun DisclosureRow(
    title: String,
    summary: String,
    icon: ImageVector,
    expanded: Boolean,
    onToggle: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val haptics = rememberToroHaptics()
    ListItem(
        headlineContent = { Text(title) },
        supportingContent = { Text(summary, maxLines = 1, overflow = TextOverflow.Ellipsis) },
        leadingContent = { Icon(icon, null) },
        trailingContent = { Icon(if (expanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore, null) },
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
        modifier = modifier
            .clickable(role = Role.Button, onClickLabel = if (expanded) "Chiudi" else "Apri") { haptics.tick(); onToggle() }
            .semantics { stateDescription = if (expanded) "Aperto" else "Chiuso" },
    )
}

@Composable
private fun LinkedChatRow(link: ChatProjectLink, enabled: Boolean, onUnlink: () -> Unit) {
    ListItem(
        headlineContent = { Text(link.chatTitle) },
        supportingContent = {
            Text("${link.platform} · ${if (link.autoTriage) "Toro propone risposte e lavori" else "Solo contesto"}")
        },
        trailingContent = {
            IconButton(onClick = onUnlink, enabled = enabled, modifier = Modifier.size(48.dp)) {
                Icon(Icons.Rounded.LinkOff, "Scollega ${link.chatTitle}")
            }
        },
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
        modifier = Modifier.padding(start = 40.dp),
    )
}

@Composable
private fun ProjectFileRow(file: ProjectFileItem, onClick: () -> Unit) {
    ListItem(
        headlineContent = { Text(file.fileName, maxLines = 2, overflow = TextOverflow.Ellipsis) },
        supportingContent = { Text("${formatBytes(file.sizeBytes)} · ${formatTimestampCompact(file.savedAt)}") },
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
        modifier = Modifier.clickable(onClickLabel = "Apri file", onClick = onClick).padding(start = 40.dp),
    )
}

@Composable
private fun FolderDetail(detail: ProjectDetailSnapshot) {
    val secondary = MaterialTheme.colorScheme.onSurfaceVariant
    Column(
        Modifier.fillMaxWidth().padding(start = 56.dp, end = 20.dp, bottom = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (detail.description.isNotBlank()) Text(detail.description, style = MaterialTheme.typography.bodyMedium)
        Text(detail.rootPath, style = ToroMonoLabel, color = secondary)
        if (detail.defaultSandbox.isNotBlank()) {
            Text("Permessi delle sessioni Codex: ${detail.defaultSandbox}", style = MaterialTheme.typography.bodySmall, color = secondary)
        }
        detail.git?.let { git ->
            if (git.status.isNotBlank()) {
                ToroCaption("File modificati")
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = ToroThemeTokens.colors.codeSurface,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(git.status, style = ToroMonoBody, modifier = Modifier.padding(10.dp))
                }
            }
            if (git.log.isNotBlank()) {
                ToroCaption("Ultimi commit")
                Text(git.log, style = ToroMonoBody, maxLines = 4, overflow = TextOverflow.Ellipsis)
            }
        }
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
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .selectable(selected = isSel, role = Role.RadioButton, onClick = { selected = chat })
                                    .heightIn(min = 48.dp)
                                    .padding(vertical = 4.dp),
                            ) {
                                RadioButton(selected = isSel, onClick = null)
                                Column(Modifier.weight(1f)) {
                                    Text(chat.title, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    Text(
                                        if (chat.source == "whatsapp") "WhatsApp" else "Telegram",
                                        style = MaterialTheme.typography.labelMedium,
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
