package it.toro.app.feature.hub

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import it.toro.app.ToroApi
import it.toro.app.core.theme.ThemeMode
import it.toro.app.core.theme.ToroMonoBody
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.*

// ============================================================================
// Emails Screen
// ============================================================================

@Composable
internal fun EmailsScreen(model: HubViewModel, state: HubUiState, onBack: () -> Unit) {
    LaunchedEffect(Unit) { model.loadEmails() }
    var query by rememberSaveable { mutableStateOf("") }
    var showCompose by rememberSaveable { mutableStateOf(false) }
    val ext = ToroThemeTokens.colors

    Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Indietro") }
            Text("Email", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.weight(1f))
            IconButton(onClick = { model.syncEmails() }, enabled = !state.isWorking) {
                Icon(Icons.Rounded.Sync, "Sincronizza email")
            }
            IconButton(onClick = { showCompose = true }, enabled = state.emailAccounts.isNotEmpty()) {
                Icon(Icons.Rounded.Edit, "Nuova bozza email")
            }
        }
        if (state.isLoading || state.isWorking) LinearProgressIndicator(Modifier.fillMaxWidth())

        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OutlinedTextField(
                value = query,
                onValueChange = { query = it; model.loadEmails(query = it) },
                placeholder = { Text("Cerca nelle email…") },
                singleLine = true,
                shape = RoundedCornerShape(16.dp),
                modifier = Modifier.weight(1f),
            )
            FilterChip(
                selected = state.unreadOnlyEmails,
                onClick = { model.loadEmails(query = query, unreadOnly = !state.unreadOnlyEmails) },
                label = { Text("Non lette") },
            )
        }

        LazyColumn(
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.weight(1f),
        ) {
            if (state.emails.isEmpty() && !state.isLoading) {
                item {
                    ToroEmptyState(
                        title = "Nessuna email trovata",
                        subtitle = "Collega un account IMAP/SMTP in Toro o avvia una sincronizzazione.",
                        icon = Icons.Rounded.MailOutline,
                    )
                }
            }
            items(state.emails, key = { it.id }) { email ->
                ToroCard(
                    onClick = { model.openEmail(email.id) },
                    borderColor = if (!email.isRead) MaterialTheme.colorScheme.primary.copy(alpha = 0.45f) else ext.subtleBorder,
                    contentPadding = PaddingValues(14.dp),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        ChannelBadge(email.accountSlug.ifEmpty { "Email" })
                        if (!email.isRead) PriorityPill("Nuova", urgent = true)
                        Spacer(Modifier.weight(1f))
                        Text(formatTimestampCompact(email.sentAt), style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Spacer(Modifier.height(6.dp))
                    Text(
                        email.subject,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = if (email.isRead) FontWeight.Medium else FontWeight.Bold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(email.fromAddr, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (email.snippet.isNotBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Text(email.snippet, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }
    }

    state.selectedEmail?.let { mail ->
        AlertDialog(
            onDismissRequest = model::closeEmail,
            title = { Text(mail.subject, maxLines = 2, overflow = TextOverflow.Ellipsis) },
            text = {
                LazyColumn(Modifier.heightIn(max = 380.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    item {
                        Text("Da: ${mail.fromAddr}", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
                        if (mail.toAddrs.isNotBlank()) Text("A: ${mail.toAddrs}", style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        HorizontalDivider(Modifier.padding(vertical = 8.dp))
                        Text(mail.textBody.ifBlank { mail.snippet }, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { model.closeEmail(); showCompose = true }) { Text("Rispondi (bozza)") }
            },
            dismissButton = { TextButton(onClick = model::closeEmail) { Text("Chiudi") } },
        )
    }

    if (showCompose) {
        val defaultAccount = state.emailAccounts.firstOrNull()?.slug.orEmpty()
        var account by rememberSaveable { mutableStateOf(defaultAccount) }
        var to by rememberSaveable { mutableStateOf("") }
        var cc by rememberSaveable { mutableStateOf("") }
        var subject by rememberSaveable { mutableStateOf("") }
        var body by rememberSaveable { mutableStateOf("") }

        AlertDialog(
            onDismissRequest = { showCompose = false },
            title = { Text("Prepara bozza email") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(account, { account = it }, label = { Text("Account") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(to, { to = it }, label = { Text("A") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(cc, { cc = it }, label = { Text("Cc (opzionale)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(subject, { subject = it }, label = { Text("Oggetto") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(body, { body = it }, label = { Text("Messaggio") }, minLines = 3, maxLines = 6, modifier = Modifier.fillMaxWidth())
                }
            },
            confirmButton = {
                Button(
                    onClick = { showCompose = false; model.proposeEmail(account, to, cc, subject, body) },
                    enabled = account.isNotBlank() && to.isNotBlank() && body.isNotBlank(),
                ) { Text("Crea bozza") }
            },
            dismissButton = { TextButton(onClick = { showCompose = false }) { Text("Annulla") } },
        )
    }
}

// ============================================================================
// Notes Screen
// ============================================================================

@Composable
internal fun NotesScreen(model: HubViewModel, state: HubUiState, onBack: () -> Unit) {
    LaunchedEffect(Unit) { model.loadNotes() }
    var query by rememberSaveable { mutableStateOf("") }
    var editing by remember { mutableStateOf<NoteItem?>(null) }
    var creating by rememberSaveable { mutableStateOf(false) }

    Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Indietro") }
            Text("Note", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.weight(1f))
            IconButton(onClick = { creating = true }) { Icon(Icons.Rounded.Add, "Nuova nota") }
        }
        if (state.isLoading || state.isWorking) LinearProgressIndicator(Modifier.fillMaxWidth())

        OutlinedTextField(
            value = query,
            onValueChange = { query = it; model.loadNotes(it) },
            placeholder = { Text("Cerca nelle note…") },
            singleLine = true,
            shape = RoundedCornerShape(16.dp),
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        )

        LazyColumn(
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.weight(1f),
        ) {
            if (state.notes.isEmpty() && !state.isLoading) {
                item {
                    ToroEmptyState(
                        title = "Nessuna nota",
                        subtitle = "Le note vengono sincronizzate con il calendario CalDAV di Toro.",
                        icon = Icons.Rounded.EditNote,
                        actionLabel = "Scrivi nota",
                        onAction = { creating = true },
                    )
                }
            }
            items(state.notes, key = { it.id }) { note ->
                ToroCard(onClick = { editing = note }, contentPadding = PaddingValues(14.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(note.notebookName, style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary, modifier = Modifier.weight(1f))
                        Text(formatTimestampCompact(note.updatedAt), style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    if (note.title.isNotBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Text(note.title, style = MaterialTheme.typography.titleMedium)
                    }
                    if (note.body.isNotBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Text(note.body, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 4, overflow = TextOverflow.Ellipsis)
                    }
                    if (note.tags.isNotEmpty()) {
                        Spacer(Modifier.height(6.dp))
                        Text(note.tags.joinToString("  ") { "#$it" }, style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
                    }
                }
            }
        }
    }

    val openNote = editing
    if (creating || openNote != null) {
        var title by rememberSaveable(openNote?.id) { mutableStateOf(openNote?.title.orEmpty()) }
        var body by rememberSaveable(openNote?.id) { mutableStateOf(openNote?.body.orEmpty()) }
        var tags by rememberSaveable(openNote?.id) { mutableStateOf(openNote?.tags?.joinToString(", ").orEmpty()) }
        var notebook by rememberSaveable(openNote?.id) { mutableStateOf(openNote?.notebookSlug.orEmpty()) }

        AlertDialog(
            onDismissRequest = { creating = false; editing = null },
            title = { Text(if (openNote == null) "Nuova nota" else "Modifica nota") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(title, { title = it }, label = { Text("Titolo") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(body, { body = it }, label = { Text("Contenuto") }, minLines = 4, maxLines = 8, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(tags, { tags = it }, label = { Text("Tag (separati da virgola)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(notebook, { notebook = it }, label = { Text("Categoria / Quaderno") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        model.saveNote(openNote?.id, title, body, tags, notebook)
                        creating = false
                        editing = null
                    },
                    enabled = title.isNotBlank() || body.isNotBlank(),
                ) { Text("Salva") }
            },
            dismissButton = {
                Row {
                    if (openNote != null) {
                        TextButton(onClick = { model.deleteNote(openNote.id); editing = null }) {
                            Text("Elimina", color = MaterialTheme.colorScheme.error)
                        }
                    }
                    TextButton(onClick = { creating = false; editing = null }) { Text("Annulla") }
                }
            },
        )
    }
}

// ============================================================================
// Memories Screen
// ============================================================================

@Composable
internal fun MemoriesScreen(model: HubViewModel, state: HubUiState, onBack: () -> Unit) {
    LaunchedEffect(Unit) { model.loadMemories() }
    var query by rememberSaveable { mutableStateOf("") }
    var showAdd by rememberSaveable { mutableStateOf(false) }

    Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Indietro") }
            Text("Memorie", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.weight(1f))
            IconButton(onClick = { showAdd = true }) { Icon(Icons.Rounded.Add, "Salva memoria") }
        }
        if (state.isLoading || state.isWorking) LinearProgressIndicator(Modifier.fillMaxWidth())

        OutlinedTextField(
            value = query,
            onValueChange = { query = it; model.loadMemories(it) },
            placeholder = { Text("Cerca nelle memorie…") },
            singleLine = true,
            shape = RoundedCornerShape(16.dp),
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        )

        LazyColumn(
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.weight(1f),
        ) {
            items(state.memories, key = { it.id }) { mem ->
                ToroCard(contentPadding = PaddingValues(14.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(mem.category.uppercase(), style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
                        if (mem.pinned) {
                            Spacer(Modifier.width(8.dp))
                            PriorityPill("In evidenza", urgent = true)
                        }
                        Spacer(Modifier.weight(1f))
                        IconButton(onClick = { model.deleteMemory(mem.id) }, modifier = Modifier.size(36.dp)) {
                            Icon(Icons.Rounded.DeleteOutline, "Elimina memoria", Modifier.size(18.dp))
                        }
                    }
                    Text(mem.title, style = MaterialTheme.typography.titleMedium)
                    Spacer(Modifier.height(4.dp))
                    Text(mem.content, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }

    if (showAdd) {
        var title by rememberSaveable { mutableStateOf("") }
        var content by rememberSaveable { mutableStateOf("") }
        var category by rememberSaveable { mutableStateOf("fact") }
        var pinned by rememberSaveable { mutableStateOf(false) }

        AlertDialog(
            onDismissRequest = { showAdd = false },
            title = { Text("Nuova memoria") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(title, { title = it }, label = { Text("Titolo") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(content, { content = it }, label = { Text("Fatto o preferenza") }, minLines = 3, modifier = Modifier.fillMaxWidth())
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("fact", "preference", "decision", "note").forEach { cat ->
                            FilterChip(selected = category == cat, onClick = { category = cat }, label = { Text(cat) })
                        }
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked = pinned, onCheckedChange = { pinned = it })
                        Text("Fissa in cima al contesto AI")
                    }
                }
            },
            confirmButton = {
                Button(
                    onClick = { model.addMemory(title, content, category, pinned); showAdd = false },
                    enabled = title.isNotBlank() && content.isNotBlank(),
                ) { Text("Salva") }
            },
            dismissButton = { TextButton(onClick = { showAdd = false }) { Text("Annulla") } },
        )
    }
}

// ============================================================================
// Goals Screen
// ============================================================================

@Composable
internal fun GoalsScreen(model: HubViewModel, state: HubUiState, onBack: () -> Unit) {
    LaunchedEffect(Unit) { model.loadGoals() }
    var showAdd by rememberSaveable { mutableStateOf(false) }

    Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Indietro") }
            Text("Obiettivi", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.weight(1f))
            IconButton(onClick = { showAdd = true }) { Icon(Icons.Rounded.Add, "Nuovo obiettivo") }
        }
        if (state.isLoading || state.isWorking) LinearProgressIndicator(Modifier.fillMaxWidth())

        LazyColumn(
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.weight(1f),
        ) {
            items(state.goals, key = { it.id }) { goal ->
                ToroCard(contentPadding = PaddingValues(14.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        PriorityPill(goal.priority.uppercase(), urgent = goal.priority == "high")
                        Text(goal.status, style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        Spacer(Modifier.weight(1f))
                        goal.targetDate?.let { Text(it, style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary) }
                    }
                    Spacer(Modifier.height(6.dp))
                    Text(goal.title, style = MaterialTheme.typography.titleMedium)
                    if (goal.description.isNotBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Text(goal.description, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (goal.status != "completed") {
                            FilledTonalButton(
                                onClick = { model.updateGoalStatus(goal.id, "completed") },
                                shape = RoundedCornerShape(12.dp),
                            ) { Text("Completa") }
                        } else {
                            OutlinedButton(
                                onClick = { model.updateGoalStatus(goal.id, "active") },
                                shape = RoundedCornerShape(12.dp),
                            ) { Text("Riapri") }
                        }
                    }
                }
            }
        }
    }

    if (showAdd) {
        var title by rememberSaveable { mutableStateOf("") }
        var desc by rememberSaveable { mutableStateOf("") }
        var priority by rememberSaveable { mutableStateOf("medium") }
        var target by rememberSaveable { mutableStateOf("") }

        AlertDialog(
            onDismissRequest = { showAdd = false },
            title = { Text("Nuovo obiettivo") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(title, { title = it }, label = { Text("Titolo") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(desc, { desc = it }, label = { Text("Descrizione") }, minLines = 2, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(target, { target = it }, label = { Text("Data obiettivo (YYYY-MM-DD)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("high", "medium", "low").forEach { p ->
                            FilterChip(selected = priority == p, onClick = { priority = p }, label = { Text(p) })
                        }
                    }
                }
            },
            confirmButton = {
                Button(onClick = { model.addGoal(title, desc, priority, target); showAdd = false }, enabled = title.isNotBlank()) {
                    Text("Crea")
                }
            },
            dismissButton = { TextButton(onClick = { showAdd = false }) { Text("Annulla") } },
        )
    }
}

// ============================================================================
// Tracked Chats, Contexts, Muted & Excluded Screen
// ============================================================================

@Composable
internal fun ContextsScreen(model: HubViewModel, state: HubUiState, onBack: () -> Unit) {
    LaunchedEffect(Unit) { model.loadContexts() }
    var editingContext by remember { mutableStateOf<ChatContextItem?>(null) }
    var confirmExclude by remember { mutableStateOf<ChatContextItem?>(null) }

    Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Indietro") }
            Text("Chat e contesti", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.weight(1f))
            IconButton(onClick = model::loadContexts) { Icon(Icons.Rounded.Refresh, "Aggiorna") }
        }
        if (state.isLoading || state.isWorking) LinearProgressIndicator(Modifier.fillMaxWidth())

        LazyColumn(
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier.weight(1f),
        ) {
            item { Text("CHAT MONITORATE (${state.contexts.size})", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary) }
            items(state.contexts, key = { it.conversationId }) { ctx ->
                ToroCard(contentPadding = PaddingValues(14.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        ChannelBadge(ctx.platform)
                        Text(ctx.title, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (ctx.newMessages > 0) PriorityPill("+${ctx.newMessages}", urgent = false)
                    }
                    Spacer(Modifier.height(6.dp))
                    Text(
                        ctx.context.ifBlank { "Nessun contesto sintetizzato ancora." },
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(8.dp))
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        AssistChip(onClick = { model.refreshChatContext(ctx.conversationId) }, label = { Text("Aggiorna AI") })
                        AssistChip(onClick = { editingContext = ctx }, label = { Text("Modifica") })
                        AssistChip(onClick = { model.muteConversation(ctx.conversationId) }, label = { Text("Silenzia") })
                        AssistChip(
                            onClick = { confirmExclude = ctx },
                            label = { Text("Escludi", color = MaterialTheme.colorScheme.error) },
                        )
                    }
                }
            }

            if (state.alertsSnapshot.muted.isNotEmpty()) {
                item {
                    Spacer(Modifier.height(8.dp))
                    Text("CHAT SILENZIATE (SOLO AVVISI SPENTI)", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
                }
                items(state.alertsSnapshot.muted, key = { "m-${it.id}" }) { muted ->
                    ToroCard(contentPadding = PaddingValues(14.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(muted.title, style = MaterialTheme.typography.titleSmall)
                                Text("Storico conservato", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            TextButton(onClick = { model.unmuteChat(muted.id) }) { Text("Riattiva") }
                        }
                    }
                }
            }

            if (state.alertsSnapshot.excluded.isNotEmpty()) {
                item {
                    Spacer(Modifier.height(8.dp))
                    Text("CHAT ESCLUSE (BLACKLIST)", style = ToroMonoLabel, color = MaterialTheme.colorScheme.error)
                }
                items(state.alertsSnapshot.excluded, key = { "x-${it.id}" }) { ex ->
                    ToroCard(contentPadding = PaddingValues(14.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(ex.title, style = MaterialTheme.typography.titleSmall)
                                Text("Nessun messaggio o contesto salvato", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            TextButton(onClick = { model.includeChat(ex.id) }) { Text("Monitora di nuovo") }
                        }
                    }
                }
            }
        }
    }

    editingContext?.let { target ->
        var text by rememberSaveable(target.conversationId) { mutableStateOf(target.context) }
        AlertDialog(
            onDismissRequest = { editingContext = null },
            title = { Text("Contesto · ${target.title}") },
            text = {
                OutlinedTextField(
                    value = text,
                    onValueChange = { text = it },
                    minLines = 4,
                    maxLines = 8,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                Button(onClick = { model.saveChatContextManual(target.conversationId, text); editingContext = null }) {
                    Text("Salva")
                }
            },
            dismissButton = { TextButton(onClick = { editingContext = null }) { Text("Annulla") } },
        )
    }

    confirmExclude?.let { target ->
        AlertDialog(
            onDismissRequest = { confirmExclude = null },
            title = { Text("Escludere ${target.title}?") },
            text = {
                Text("Escludere questa chat elimina definitivamente tutti i messaggi e il contesto salvati in Toro e disattiva l'auto-triage. Se vuoi solo silenziare gli avvisi conservando lo storico, usa “Silenzia”.")
            },
            confirmButton = {
                TextButton(onClick = { model.excludeConversation(target.conversationId); confirmExclude = null }) {
                    Text("Escludi ed elimina", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = { TextButton(onClick = { confirmExclude = null }) { Text("Annulla") } },
        )
    }
}

// ============================================================================
// Importance Rules, Models, MCP Servers & Connection Settings
// ============================================================================

@Composable
internal fun RulesSystemScreen(
    api: ToroApi,
    model: HubViewModel,
    state: HubUiState,
    onBack: () -> Unit,
    onDisconnected: () -> Unit,
) {
    LaunchedEffect(Unit) { model.loadRulesAndSystem() }
    val themeMode by api.themeMode.collectAsState()
    val notifsEnabled by api.notificationsEnabled.collectAsState()
    var rulesDraft by rememberSaveable(state.importanceRules) { mutableStateOf(state.importanceRules) }
    var confirmDisconnect by rememberSaveable { mutableStateOf(false) }
    val ext = ToroThemeTokens.colors

    Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Indietro") }
            Text("Regole, Modelli e Server", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.weight(1f))
            IconButton(onClick = model::loadRulesAndSystem) { Icon(Icons.Rounded.Refresh, "Aggiorna") }
        }
        if (state.isLoading || state.isWorking) LinearProgressIndicator(Modifier.fillMaxWidth())

        LazyColumn(
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.weight(1f),
        ) {
            // Importance Rules (/rules)
            item(key = "rules") {
                ToroCard {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("REGOLA DI IMPORTANZA (/rules)", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary, modifier = Modifier.weight(1f))
                        if (state.importanceRulesCustom) PriorityPill("Personalizzata", urgent = false)
                    }
                    Spacer(Modifier.height(8.dp))
                    OutlinedTextField(
                        value = rulesDraft,
                        onValueChange = { rulesDraft = it },
                        minLines = 3,
                        maxLines = 8,
                        shape = RoundedCornerShape(16.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            onClick = { model.saveImportanceRules(rulesDraft) },
                            enabled = !state.isWorking && rulesDraft.isNotBlank() && rulesDraft != state.importanceRules,
                            shape = RoundedCornerShape(12.dp),
                        ) { Text("Salva regola") }
                        if (state.importanceRulesCustom) {
                            OutlinedButton(
                                onClick = { model.saveImportanceRules(null) },
                                enabled = !state.isWorking,
                                shape = RoundedCornerShape(12.dp),
                            ) { Text("Predefinita") }
                        }
                    }
                }
            }

            // Models & Tools (/model)
            item(key = "models") {
                ToroCard {
                    Text("MODELLI AI E STRUMENTI (/model)", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
                    Spacer(Modifier.height(8.dp))
                    Text("Brain: ${state.models.brainModel} (${state.models.brainEffort})", style = ToroMonoBody)
                    Text("Codex: ${state.models.workModel} (${state.models.workEffort})", style = ToroMonoBody)
                    Text("Sandbox: ${state.models.sandbox}", style = ToroMonoBody)
                    Spacer(Modifier.height(6.dp))
                    Text(
                        "${state.models.tools.size} strumenti attivi · Telegram ${if (state.telegramConnected) "connesso" else "non connesso"} · WhatsApp ${if (state.whatsappConnected) "connesso" else "non connesso"}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }

            // MCP Servers (/mcps)
            item(key = "mcps") {
                ToroCard {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("SERVER MCP (${state.mcpServers.size})", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary, modifier = Modifier.weight(1f))
                        TextButton(onClick = model::reloadMcpServers, enabled = !state.isWorking) { Text("Ricarica") }
                    }
                    if (state.mcpServers.isEmpty()) {
                        Text("Nessun server MCP esterno configurato.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    } else {
                        state.mcpServers.forEach { srv ->
                            Row(Modifier.padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(srv.name, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                                Text("${srv.status} · ${srv.toolCount} tool", style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                }
            }

            // Notifications & Theme & Connection
            item(key = "appSettings") {
                ToroCard {
                    Text("APP E NOTIFICHE", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
                    Spacer(Modifier.height(8.dp))
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text("Notifiche in background", style = MaterialTheme.typography.titleSmall)
                            Text("Controllo periodico a basso consumo con rispetto delle fasce di silenzio. Senza push FCM, Telegram resta attivo in parallelo.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        Switch(checked = notifsEnabled, onCheckedChange = api::setNotificationsEnabled)
                    }
                    Spacer(Modifier.height(10.dp))
                    SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                        listOf(ThemeMode.System to "Sistema", ThemeMode.Light to "Chiaro", ThemeMode.Dark to "Scuro").forEachIndexed { idx, (m, label) ->
                            SegmentedButton(
                                selected = themeMode == m,
                                onClick = { api.setThemeMode(m) },
                                shape = SegmentedButtonDefaults.itemShape(idx, 3),
                                label = { Text(label) },
                            )
                        }
                    }
                    Spacer(Modifier.height(12.dp))
                    HorizontalDivider(color = ext.subtleBorder)
                    Spacer(Modifier.height(10.dp))
                    Text("Server: ${api.currentBaseUrl()}", style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Spacer(Modifier.height(8.dp))
                    OutlinedButton(
                        onClick = { confirmDisconnect = true },
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.45f)),
                        shape = RoundedCornerShape(14.dp),
                    ) {
                        Text("Disconnetti server e cancella cache")
                    }
                }
            }
        }
    }

    if (confirmDisconnect) {
        AlertDialog(
            onDismissRequest = { confirmDisconnect = false },
            title = { Text("Disconnettere questo telefono?") },
            text = { Text("Rimuove indirizzo, chiave API dal Keystore e copie locali salvate sul dispositivo.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmDisconnect = false
                    api.disconnect(clearCache = true)
                    onDisconnected()
                }) { Text("Disconnetti", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { confirmDisconnect = false }) { Text("Annulla") } },
        )
    }
}
