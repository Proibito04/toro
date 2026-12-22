package it.toro.app.feature.hub

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import it.toro.app.ToroApi
import it.toro.app.core.chatgpt.AskChatgptButton
import it.toro.app.core.chatgpt.OpenChatgptEffect
import it.toro.app.core.theme.ThemeMode
import it.toro.app.core.theme.ToroMonoBody
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.*

/** Until a section has answered once: quiet placeholders, or a way to try again */
private fun LazyListScope.firstLoad(state: HubUiState, id: String, rowHeight: Dp = 104.dp, retry: () -> Unit) {
    if (id in state.loaded) return
    item(key = "first-$id") {
        if (id in state.failed) ToroEmptyState(
            title = "Non disponibile",
            subtitle = "Toro non risponde. Controlla la connessione e riprova.",
            icon = Icons.Rounded.CloudOff,
            actionLabel = "Riprova",
            onAction = retry,
        ) else ToroSkeleton(rowHeight = rowHeight)
    }
}

// ============================================================================
// Emails Screen
// ============================================================================

@Composable
internal fun EmailsScreen(model: HubViewModel, state: HubUiState, onBack: () -> Unit) {
    LaunchedEffect(Unit) { model.loadEmails() }
    var query by rememberSaveable { mutableStateOf("") }
    var showCompose by rememberSaveable { mutableStateOf(false) }
    var showListening by rememberSaveable { mutableStateOf(false) }
    OpenChatgptEffect(state.chatgptLink, model::chatgptOpened)
    val ext = ToroThemeTokens.colors

    Column(Modifier.fillMaxSize().statusBarsPadding().dockOrKeyboardPadding(0.dp)) {
        ToroBackHeader("Email", onBack, working = state.isLoading || state.isWorking) {
            IconButton(onClick = { showListening = true }, enabled = state.emailAccounts.isNotEmpty()) {
                Icon(
                    if (state.emailAccounts.any { it.listening }) Icons.Rounded.NotificationsActive else Icons.Rounded.NotificationsNone,
                    "Account che Toro ascolta",
                )
            }
            IconButton(onClick = { model.syncEmails() }, enabled = !state.isWorking) {
                Icon(Icons.Rounded.Sync, "Sincronizza email")
            }
            IconButton(onClick = { showCompose = true }, enabled = state.emailAccounts.isNotEmpty()) {
                Icon(Icons.Rounded.Edit, "Nuova bozza email")
            }
        }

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
                shape = RoundedCornerShape(14.dp),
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
            firstLoad(state, "emails") { model.loadEmails(query) }
            if (state.emailAccounts.isNotEmpty() && state.emailAccounts.none { it.listening }) {
                item(key = "listening") {
                    ToroCard(onClick = { showListening = true }, contentPadding = PaddingValues(14.dp)) {
                        Text("Vuoi che Toro ascolti le nuove email?", style = MaterialTheme.typography.titleSmall)
                        Spacer(Modifier.height(4.dp))
                        Text(
                            "Ti avvisa di quelle importanti e prepara una bozza di risposta. Scegli gli account.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
            if (state.emails.isEmpty() && "emails" in state.loaded) {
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
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    LazyColumn(Modifier.weight(1f, fill = false).heightIn(max = 380.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        item {
                            Text("Da: ${mail.fromAddr}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary)
                            if (mail.toAddrs.isNotBlank()) Text("A: ${mail.toAddrs}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            HorizontalDivider(Modifier.padding(vertical = 8.dp))
                            Text(mail.textBody.ifBlank { mail.snippet }, style = MaterialTheme.typography.bodyMedium)
                        }
                    }
                    AskChatgptButton(
                        onClick = { model.askChatgpt(mail) },
                        enabled = !state.isWorking,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = { model.closeEmail(); showCompose = true }) { Text("Rispondi (bozza)") }
            },
            dismissButton = { TextButton(onClick = model::closeEmail) { Text("Chiudi") } },
        )
    }

    if (showListening) {
        AlertDialog(
            onDismissRequest = { showListening = false },
            title = { Text("Ascolto email") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        "Toro legge le email che arrivano da ora in poi: salta newsletter e spam, tiene un breve contesto di ogni mittente per 90 giorni, ti avvisa e prepara le bozze. Non invia nulla senza la tua conferma.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    state.emailAccounts.forEach { account ->
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            Column(Modifier.weight(1f)) {
                                Text(account.slug, style = MaterialTheme.typography.titleSmall)
                                Text(
                                    account.emailAddress,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Switch(
                                checked = account.listening,
                                onCheckedChange = { model.setEmailListening(account, it) },
                                enabled = !state.isWorking,
                            )
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { showListening = false }) { Text("Fatto") } },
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

    Column(Modifier.fillMaxSize().statusBarsPadding().dockOrKeyboardPadding(0.dp)) {
        ToroBackHeader("Note", onBack, working = state.isLoading || state.isWorking) {
            IconButton(onClick = { creating = true }) { Icon(Icons.Rounded.Add, "Nuova nota") }
        }

        OutlinedTextField(
            value = query,
            onValueChange = { query = it; model.loadNotes(it) },
            placeholder = { Text("Cerca nelle note…") },
            singleLine = true,
            shape = RoundedCornerShape(14.dp),
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        )

        LazyColumn(
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.weight(1f),
        ) {
            firstLoad(state, "notes") { model.loadNotes(query) }
            if (state.notes.isEmpty() && "notes" in state.loaded) {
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
                        ToroCaption(note.notebookName, Modifier.weight(1f))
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
                        Text(note.tags.joinToString("  ") { "#$it" }, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary)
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

    Column(Modifier.fillMaxSize().statusBarsPadding().dockOrKeyboardPadding(0.dp)) {
        ToroBackHeader("Memorie", onBack, working = state.isLoading || state.isWorking) {
            IconButton(onClick = { showAdd = true }) { Icon(Icons.Rounded.Add, "Salva memoria") }
        }

        OutlinedTextField(
            value = query,
            onValueChange = { query = it; model.loadMemories(it) },
            placeholder = { Text("Cerca nelle memorie…") },
            singleLine = true,
            shape = RoundedCornerShape(14.dp),
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        )

        LazyColumn(
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.weight(1f),
        ) {
            firstLoad(state, "memories") { model.loadMemories(query) }
            if (state.memories.isEmpty() && "memories" in state.loaded) {
                item {
                    ToroEmptyState(
                        title = if (query.isBlank()) "Nessuna memoria" else "Nessun risultato",
                        subtitle = "Qui trovi fatti, preferenze e decisioni che Toro ricorda per te.",
                        icon = Icons.Rounded.Psychology,
                    )
                }
            }
            items(state.memories, key = { it.id }) { mem ->
                ToroCard(contentPadding = PaddingValues(14.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        ToroCaption(mem.category.replaceFirstChar { it.uppercase() })
                        if (mem.pinned) {
                            Spacer(Modifier.width(8.dp))
                            PriorityPill("In evidenza", urgent = true)
                        }
                        Spacer(Modifier.weight(1f))
                        IconButton(onClick = { model.deleteMemory(mem.id) }, modifier = Modifier.size(48.dp)) {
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

    Column(Modifier.fillMaxSize().statusBarsPadding().dockOrKeyboardPadding(0.dp)) {
        ToroBackHeader("Obiettivi", onBack, working = state.isLoading || state.isWorking) {
            IconButton(onClick = { showAdd = true }) { Icon(Icons.Rounded.Add, "Nuovo obiettivo") }
        }

        LazyColumn(
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.weight(1f),
        ) {
            firstLoad(state, "goals") { model.loadGoals() }
            if (state.goals.isEmpty() && "goals" in state.loaded) {
                item {
                    ToroEmptyState(
                        title = "Nessun obiettivo",
                        subtitle = "Aggiungi un traguardo: Toro ne terrà conto nel briefing del giorno.",
                        icon = Icons.Rounded.Flag,
                        actionLabel = "Nuovo obiettivo",
                        onAction = { showAdd = true },
                    )
                }
            }
            items(state.goals, key = { it.id }) { goal ->
                ToroCard(contentPadding = PaddingValues(14.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        PriorityPill(goal.priority.replaceFirstChar { it.uppercase() }, urgent = goal.priority == "high")
                        ToroCaption(goal.status)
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
                                shape = RoundedCornerShape(14.dp),
                            ) { Text("Completa") }
                        } else {
                            OutlinedButton(
                                onClick = { model.updateGoalStatus(goal.id, "active") },
                                shape = RoundedCornerShape(14.dp),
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

    Column(Modifier.fillMaxSize().statusBarsPadding().dockOrKeyboardPadding(0.dp)) {
        ToroBackHeader("Chat e contesti", onBack, working = state.isLoading || state.isWorking) {
            IconButton(onClick = model::loadContexts) { Icon(Icons.Rounded.Refresh, "Aggiorna") }
        }

        LazyColumn(
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier.weight(1f),
        ) {
            firstLoad(state, "contexts") { model.loadContexts() }
            if ("contexts" in state.loaded) item { ToroCaption("Chat monitorate (${state.contexts.size})") }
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
                    Text("Silenziate, solo avvisi spenti", style = MaterialTheme.typography.titleMedium)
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
                    Text("Escluse dal monitoraggio", style = MaterialTheme.typography.titleMedium)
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

    Column(Modifier.fillMaxSize().statusBarsPadding().dockOrKeyboardPadding(0.dp)) {
        ToroBackHeader("Regole, modelli e server", onBack, working = state.isLoading || state.isWorking) {
            IconButton(onClick = model::loadRulesAndSystem) { Icon(Icons.Rounded.Refresh, "Aggiorna") }
        }

        LazyColumn(
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.weight(1f),
        ) {
            // Notifications & Theme & Connection
            item(key = "appSettings") {
                ToroCard {
                    Text("App e notifiche", style = MaterialTheme.typography.titleMedium)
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

            firstLoad(state, "rules", rowHeight = 168.dp) { model.loadRulesAndSystem() }
            if ("rules" !in state.loaded) return@LazyColumn

            // Importance Rules (/rules)
            item(key = "rules") {
                ToroCard {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("Regola di importanza", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                        if (state.importanceRulesCustom) PriorityPill("Personalizzata", urgent = false)
                    }
                    Spacer(Modifier.height(8.dp))
                    OutlinedTextField(
                        value = rulesDraft,
                        onValueChange = { rulesDraft = it },
                        minLines = 3,
                        maxLines = 8,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            onClick = { model.saveImportanceRules(rulesDraft) },
                            enabled = !state.isWorking && rulesDraft.isNotBlank() && rulesDraft != state.importanceRules,
                            shape = RoundedCornerShape(14.dp),
                        ) { Text("Salva regola") }
                        if (state.importanceRulesCustom) {
                            OutlinedButton(
                                onClick = { model.saveImportanceRules(null) },
                                enabled = !state.isWorking,
                                shape = RoundedCornerShape(14.dp),
                            ) { Text("Predefinita") }
                        }
                    }
                }
            }

            // Models & Tools (/model)
            item(key = "models") {
                ToroCard {
                    Text("Modelli AI e strumenti", style = MaterialTheme.typography.titleMedium)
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
                        Text("Server MCP (${state.mcpServers.size})", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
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
