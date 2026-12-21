package it.toro.app

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import org.json.JSONObject

@Composable
fun ChatPage(
    model: ChatViewModel,
    projects: List<JSONObject>,
    onChanged: () -> Unit,
    onDecisions: () -> Unit
) {
    val thread by model.selected.collectAsState()
    val onUpdate by rememberUpdatedState(onChanged)
    LaunchedEffect(model) {
        model.changes.collect { onUpdate() }
    }
    LaunchedEffect(thread) { thread.refresh() }
    val resolver = LocalContext.current.contentResolver
    var pickerSlug by rememberSaveable { mutableStateOf<String?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) model.importShare(resolver, SharedInput("", uris), pickerSlug)
    }
    key(thread) {
        val state by thread.state.collectAsState()
        Column(Modifier.fillMaxSize()) {
            Column(Modifier.weight(1f).fillMaxWidth()) {
                ChatHeader(thread, projects, state, model::select, model::clear, onDecisions)
                if (state.isOffline) {
                    val notice = if (state.window.messages.isEmpty()) "Cronologia non disponibile"
                        else "Copia locale · dati da aggiornare"
                    ChatBanner(notice, "Riprova", thread::refresh)
                }
                if (!state.isReady || state.isLoading && state.window.messages.isEmpty()) {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                }
                Box(Modifier.weight(1f).fillMaxWidth()) {
                    if (state.window.messages.isNotEmpty()) {
                        ChatHistory(thread, state.window, state.isLoading, state.isOffline)
                    } else if (state.isReady && !state.isLoading && state.pending == null) {
                        Column(Modifier.align(Alignment.BottomStart).verticalScroll(rememberScrollState()).padding(24.dp)) {
                            Text(
                                if (thread.projectSlug == null) "Come posso aiutarti?" else "Parliamo del progetto.",
                                style = MaterialTheme.typography.headlineLarge
                            )
                            Spacer(Modifier.height(8.dp))
                            Text(
                                if (thread.projectSlug == null) "Chiedimi un riepilogo, cerca una mail o allega un documento."
                                else "Toro userà il contesto di ${thread.projectSlug} e le sue conversazioni collegate.",
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                    }
                }
                state.choice?.let { choice -> LinkChoicePanel(choice, thread, state.isWorking) }
                if (state.hasDecisions) {
                    ChatBanner("Toro aspetta una conferma", "Rivedi", onDecisions)
                }
                state.notice?.let { ChatBanner(it, "Chiudi", thread::dismissNotice) }
                if (state.pending != null || state.isBusy) DeliveryPanel(thread, state)
            }
            ChatComposer(thread, state) {
                pickerSlug = thread.projectSlug
                picker.launch(arrayOf("*/*"))
            }
        }
    }
}

@Composable
private fun ChatHeader(
    thread: ChatThread,
    projects: List<JSONObject>,
    state: ChatState,
    onSelect: (String?) -> Unit,
    onClear: (Boolean) -> Unit,
    onDecisions: () -> Unit
) {
    var choosing by rememberSaveable { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }
    var clearAll by rememberSaveable { mutableStateOf<Boolean?>(null) }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Row(
            Modifier.weight(1f).heightIn(min = 48.dp)
                .clickable(onClickLabel = "Cambia conversazione") { choosing = true }
                .padding(start = 8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column(Modifier.weight(1f, fill = false)) {
                if (thread.projectSlug != null) {
                    Text("Progetto", style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.primary)
                }
                Text(thread.projectSlug ?: "Toro · Generale", maxLines = 1, overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.titleLarge)
            }
            Icon(Icons.Default.ArrowDropDown, contentDescription = null)
        }
        Box {
            IconButton(onClick = { menu = true }) {
                Icon(Icons.Default.MoreVert, contentDescription = "Opzioni della chat")
            }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                DropdownMenuItem(text = { Text("Approvazioni") }, onClick = { menu = false; onDecisions() })
                DropdownMenuItem(text = { Text("Aggiorna chat") }, onClick = { menu = false; thread.refresh() })
                val enabled = state.isReady && !state.isBusy && !state.isWorking && state.pending == null
                DropdownMenuItem(text = { Text("Azzera questa chat") }, enabled = enabled,
                    onClick = { menu = false; clearAll = false })
                DropdownMenuItem(text = { Text("Azzera tutte le chat") }, enabled = enabled,
                    onClick = { menu = false; clearAll = true })
            }
        }
    }
    if (choosing) ChatDestinationDialog(
        projects, "Cambia conversazione", "Ogni chat conserva la propria bozza e gli allegati.",
        onDismiss = { choosing = false }
    ) {
        choosing = false
        onSelect(it)
    }
    clearAll?.let { all ->
        val scope = if (all) "tutte le chat Android" else "la chat ${thread.projectSlug ?: "Generale"}"
        AlertDialog(
            onDismissRequest = { clearAll = null },
            title = { Text("Azzerare $scope?") },
            text = { Text("Toro dimenticherà la cronologia di $scope. Le bozze e i messaggi originali su WhatsApp e Telegram resteranno disponibili. Non puoi annullare questa operazione.") },
            confirmButton = {
                TextButton(onClick = { clearAll = null; onClear(all) }) {
                    Text("Azzera", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = { TextButton(onClick = { clearAll = null }) { Text("Annulla") } }
        )
    }
}

@Composable
private fun ChatHistory(thread: ChatThread, window: ChatWindow, loading: Boolean, offline: Boolean) {
    val list = remember(thread) {
        val anchor = thread.anchor
        val index = window.messages.indexOfFirst { it.id == anchor.id }
        LazyListState(index.coerceAtLeast(0), if (index >= 0) anchor.offsetPx else 0)
    }
    val scope = rememberCoroutineScope()
    var following by remember { mutableStateOf(thread.anchor.id.isEmpty()) }
    val atEnd by remember { derivedStateOf { !list.canScrollBackward } }
    LaunchedEffect(list) {
        snapshotFlow {
            val first = list.layoutInfo.visibleItemsInfo.firstOrNull()
            val id = first?.key as? String
            when {
                id == null -> null
                !list.canScrollBackward -> ChatAnchor()
                else -> ChatAnchor(id, list.firstVisibleItemScrollOffset)
            }
        }.collect { position ->
            if (position != null) {
                if (list.isScrollInProgress || position.id.isEmpty()) following = position.id.isEmpty()
                thread.saveAnchor(position)
            }
        }
    }
    LaunchedEffect(window.messages.firstOrNull()?.id) {
        if (following && !list.isScrollInProgress) list.scrollToItem(0)
    }
    // Prefetch while the previous page is still readable. Keep the explicit
    // action for accessibility and for resuming after a failed network read.
    val nearStart by remember { derivedStateOf {
        list.layoutInfo.visibleItemsInfo.lastOrNull()?.index?.let {
            it >= list.layoutInfo.totalItemsCount - 5
        } == true
    } }
    LaunchedEffect(nearStart, window.nextBefore, loading, offline) {
        if (nearStart && !loading && !offline) thread.loadOlder()
    }
    Box(Modifier.fillMaxSize()) {
        LazyColumn(
            state = list, reverseLayout = true, modifier = Modifier.fillMaxSize().testTag("chatHistory"),
            contentPadding = PaddingValues(horizontal = 18.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.Bottom)
        ) {
            items(window.messages, key = { it.id }, contentType = { it.isMine }) { message ->
                ChatMessageItem(message)
            }
            if (window.nextBefore.isNotEmpty()) item {
                TextButton(onClick = thread::loadOlder, enabled = !loading, modifier = Modifier.fillMaxWidth()) {
                    Text(if (loading) "Caricamento…" else "Messaggi precedenti")
                }
            }
        }
        if (!atEnd) FilledTonalIconButton(
            onClick = { following = true; scope.launch { list.animateScrollToItem(0) } },
            modifier = Modifier.align(Alignment.BottomEnd).padding(12.dp).size(48.dp)
        ) {
            Icon(Icons.Default.KeyboardArrowDown, "Vai all’ultimo messaggio")
        }
    }
}

@Composable
internal fun ChatMessageItem(message: ChatMessage) {
    val mine = message.isMine
    Column(
        Modifier.fillMaxWidth().padding(start = if (mine) 32.dp else 0.dp),
        horizontalAlignment = if (mine) Alignment.End else Alignment.Start
    ) {
        Text(
            listOf(if (mine) "Tu" else "Toro", message.timestamp).filter(String::isNotEmpty).joinToString("  ·  "),
            color = if (mine) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.primary,
            style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold
        )
        Spacer(Modifier.height(6.dp))
        Surface(
            shape = RoundedCornerShape(18.dp, 5.dp, 18.dp, 18.dp),
            color = if (mine) MaterialTheme.colorScheme.primaryContainer else androidx.compose.ui.graphics.Color.Transparent,
            contentColor = if (mine) MaterialTheme.colorScheme.onPrimaryContainer else MaterialTheme.colorScheme.onSurface
        ) {
            SelectionContainer {
                Column(Modifier.padding(if (mine) 14.dp else 0.dp)) {
                    if (message.answer != null) Text(message.answer, style = MaterialTheme.typography.bodyLarge)
                    else if (message.content.isNotBlank()) Text(message.content, style = MaterialTheme.typography.bodyLarge)
                    message.attachments.forEach {
                        Text(it, style = MaterialTheme.typography.labelLarge, modifier = Modifier.padding(top = 6.dp))
                    }
                }
            }
        }
    }
}

@Composable
private fun ChatBanner(message: String, action: String, onClick: () -> Unit) {
    Surface(Modifier.fillMaxWidth(), color = MaterialTheme.colorScheme.surfaceContainerHigh) {
        Row(Modifier.padding(start = 16.dp, end = 6.dp).semantics { liveRegion = LiveRegionMode.Polite },
            verticalAlignment = Alignment.CenterVertically) {
            Text(message, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium, maxLines = 3,
                overflow = TextOverflow.Ellipsis)
            TextButton(onClick) { Text(action) }
        }
    }
}

@Composable
private fun DeliveryPanel(thread: ChatThread, state: ChatState) {
    val pending = state.pending
    val phase = if (pending == null || state.isBusy && state.delivery == Delivery.Sending) Delivery.Running
        else state.delivery
    val label = when (phase) {
        Delivery.Sending -> "Invio…"
        Delivery.Verifying -> "Verifica dell’invio…"
        Delivery.Running -> "Toro sta rispondendo…"
        Delivery.Uncertain -> "Esito incerto. Reinvia solo se il server non ha ricevuto il messaggio."
        Delivery.Failed -> "Richiesta non riuscita. Controlla lo storico prima di riprovare."
    }
    val preview = pending?.let { it.text.ifBlank { it.files.firstOrNull()?.filename.orEmpty() } }
        ?.takeIf(String::isNotBlank)?.take(100)
    var review by rememberSaveable(pending?.requestId) { mutableStateOf(false) }
    when (phase) {
        Delivery.Uncertain -> ChatBanner("Invio non confermato", "Controlla") { review = true }
        Delivery.Failed -> ChatBanner("Invio non riuscito", "Controlla") { review = true }
        Delivery.Running -> ChatBanner(label, "Verifica", thread::refresh)
        else -> Text(
            listOfNotNull(label, preview).joinToString(" "), Modifier.padding(horizontal = 20.dp)
                .semantics { liveRegion = LiveRegionMode.Polite },
            color = MaterialTheme.colorScheme.primary,
            maxLines = 2, overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.bodyMedium
        )
    }
    if (review && phase in setOf(Delivery.Uncertain, Delivery.Failed)) AlertDialog(
        onDismissRequest = { review = false },
        title = { Text("Messaggio in sospeso") },
        text = {
            LazyColumn {
                item { Text(label) }
                item { Text(preview.orEmpty(), style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(vertical = 12.dp)) }
                item { Text("Eliminando la copia locale non interrompi eventuali operazioni già avviate da Toro.") }
            }
        },
        confirmButton = {
            TextButton(onClick = {
                review = false
                if (phase == Delivery.Uncertain) thread.checkDelivery() else thread.recover()
            }) { Text(if (phase == Delivery.Uncertain) "Verifica e riprova" else "Recupera bozza") }
        },
        dismissButton = {
            TextButton(onClick = { review = false; thread.recover(discard = true) }) { Text("Elimina copia") }
        }
    )
}

@Composable
private fun LinkChoicePanel(choice: LinkChoice, thread: ChatThread, busy: Boolean) {
    var open by rememberSaveable(choice.id) { mutableStateOf(false) }
    val label = if (choice.field == "chat") "Quale chat collegare?" else "Quale progetto collegare?"
    ChatBanner(label, "Scegli") { open = true }
    if (open) AlertDialog(
        onDismissRequest = { open = false },
        title = { Text(label) },
        text = {
            LazyColumn {
                itemsIndexed(choice.options) { index, text ->
                    TextButton(onClick = { open = false; thread.resolve(choice, index + 1) },
                        enabled = !busy, modifier = Modifier.fillMaxWidth()) { Text(text, Modifier.fillMaxWidth()) }
                }
            }
        },
        confirmButton = { TextButton({ open = false }) { Text("Chiudi") } },
        dismissButton = {
            TextButton({ open = false; thread.resolve(choice, null) }, enabled = !busy) {
                Text("Annulla richiesta")
            }
        }
    )
}

@Composable
private fun ChatComposer(thread: ChatThread, state: ChatState, onPick: () -> Unit) {
    val draft = state.draft
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)) {
        if (state.isImporting) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (draft.files.isNotEmpty()) LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            items(draft.files, key = { it.key }) { file ->
                InputChip(
                    selected = false, onClick = { thread.remove(file) },
                    label = {
                        Text(file.filename, Modifier.widthIn(max = 160.dp), maxLines = 1,
                            overflow = TextOverflow.Ellipsis)
                    },
                    modifier = Modifier.semantics { contentDescription = "Rimuovi ${file.filename}" },
                    trailingIcon = { Icon(Icons.Default.Close, null, Modifier.size(18.dp)) }
                )
            }
        }
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            OutlinedTextField(
                value = draft.text, onValueChange = thread::edit,
                modifier = Modifier.weight(1f).testTag("chatComposer"),
                enabled = state.isReady, maxLines = 4,
                shape = RoundedCornerShape(24.dp),
                leadingIcon = {
                    IconButton(onClick = onPick, enabled = !state.isImporting && state.isReady) {
                        Icon(Icons.Default.Add, "Allega immagini o documenti")
                    }
                },
                placeholder = {
                    Text(thread.projectSlug?.let { "Scrivi in $it" } ?: "Scrivi a Toro",
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            )
            FilledIconButton(
                onClick = thread::send,
                modifier = Modifier.padding(bottom = 4.dp).size(48.dp), enabled = state.canSend
            ) {
                Icon(Icons.AutoMirrored.Filled.Send, "Invia a Toro")
            }
        }
    }
}
