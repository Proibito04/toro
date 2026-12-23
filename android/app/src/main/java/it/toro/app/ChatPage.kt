package it.toro.app

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroMotion
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.RunsSnapshot
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

@Composable
fun ChatPage(
    model: ChatViewModel,
    projects: List<JSONObject>,
    onChanged: () -> Unit,
    onDecisions: () -> Unit,
    bottomInset: Dp = 0.dp,
    runs: RunsSnapshot = RunsSnapshot(),
    onOpenRun: (String) -> Unit = {},
) {
    val thread by model.selected.collectAsState()
    val onUpdate by rememberUpdatedState(onChanged)
    LaunchedEffect(model) {
        model.changes.collect { onUpdate() }
    }
    LaunchedEffect(thread) { thread.refresh() }
    val pickFiles = rememberChatFilePicker(model)

    key(thread) {
        val state by thread.state.collectAsState()
        // The live channel does not carry chat events: look again while an answer is on its way
        val lifecycle = LocalLifecycleOwner.current.lifecycle
        LaunchedEffect(state.isThinking) {
            if (state.isThinking) lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                while (true) {
                    delay(4_000)
                    thread.refresh()
                }
            }
        }
        Column(Modifier.fillMaxSize().statusBarsPadding().dockOrKeyboardPadding(bottomInset)) {
            Column(Modifier.weight(1f).fillMaxWidth()) {
                ChatHeader(thread, projects, state, model::select, model::clear, onDecisions)

                Box(Modifier.weight(1f).fillMaxWidth()) {
                    if (state.window.messages.isNotEmpty() || state.outgoing != null || state.isBusy) {
                        ChatHistory(thread, state)
                    } else if (state.hasLoaded || state.isOffline) {
                        Column(
                            Modifier
                                .align(Alignment.BottomStart)
                                .verticalScroll(rememberScrollState())
                                .padding(horizontal = 24.dp, vertical = 28.dp),
                        ) {
                            EbMark(height = 28.dp)
                            Spacer(Modifier.height(18.dp))
                            Text(
                                if (thread.projectSlug == null) "Come posso aiutarti?" else "Parliamo di ${thread.projectSlug}.",
                                style = MaterialTheme.typography.headlineLarge,
                            )
                            Filetto(Modifier.padding(vertical = 14.dp))
                            Text(
                                if (thread.projectSlug == null) {
                                    "Chiedimi un riepilogo, cerca una mail, collega una chat o allega un documento."
                                } else {
                                    "Toro usa il contesto di ${thread.projectSlug}, git, file, memorie e chat collegate."
                                },
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            if (thread.projectSlug == null) {
                                Spacer(Modifier.height(16.dp))
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    listOf(
                                        "Fammi il briefing di oggi",
                                        "Controlla le email non lette",
                                        "Cosa scade questa settimana?",
                                    ).forEach { prompt ->
                                        AssistChip(
                                            onClick = { thread.edit(prompt) },
                                            label = { Text(prompt) },
                                            shape = RoundedCornerShape(14.dp),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                Column(Modifier.fillMaxWidth().animateContentSize(ToroMotion.fastTween(180))) {
                state.choice?.let { choice -> LinkChoicePanel(choice, thread, state.isWorking) }
                state.activity?.let { receipt ->
                    val latest = runs.inBrowser.find { it.id == receipt.id } ?: runs.browserHistory.find { it.id == receipt.id }
                    val activity = latest?.takeIf { it.seq >= receipt.seq } ?: receipt
                    ChatBanner("${activity.goal} · ${activity.headline}", "Segui", highlight = activity.asks) {
                        onOpenRun(activity.id)
                    }
                }
                if (state.hasDecisions) {
                    ChatBanner("Toro aspetta una conferma", "Rivedi", highlight = true, onClick = onDecisions)
                }
                state.notice?.let { ChatBanner(it, "Chiudi", onClick = thread::dismissNotice) }
                DeliveryPanel(thread, state)
                }
            }

            ChatComposer(thread, state, onPick = { pickFiles(thread.projectSlug) })
        }
    }
}

/** Opens the document picker; the files land in the draft of the chat it was opened for */
@Composable
internal fun rememberChatFilePicker(model: ChatViewModel): (String?) -> Unit {
    val resolver = LocalContext.current.contentResolver
    var pickerSlug by rememberSaveable { mutableStateOf<String?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) model.importShare(resolver, SharedInput("", uris), pickerSlug)
    }
    return { slug ->
        pickerSlug = slug
        picker.launch(arrayOf("*/*"))
    }
}

@Composable
private fun ChatHeader(
    thread: ChatThread,
    projects: List<JSONObject>,
    state: ChatState,
    onSelect: (String?) -> Unit,
    onClear: (Boolean) -> Unit,
    onDecisions: () -> Unit,
) {
    val ext = ToroThemeTokens.colors
    val haptics = rememberToroHaptics()
    var choosing by rememberSaveable { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }
    var clearAll by rememberSaveable { mutableStateOf<Boolean?>(null) }

    Surface(
        color = MaterialTheme.colorScheme.background,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column {
            Row(
                Modifier.fillMaxWidth().padding(start = 4.dp, end = 8.dp, top = 6.dp, bottom = 4.dp).heightIn(min = 48.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    Modifier
                        .weight(1f)
                        .padding(start = 8.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .clickable(onClickLabel = "Cambia conversazione") {
                            haptics.tick()
                            choosing = true
                        }
                        .heightIn(min = 48.dp)
                        .padding(horizontal = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        thread.projectSlug ?: "Toro · Generale",
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        style = MaterialTheme.typography.titleLarge,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    Icon(
                        Icons.Rounded.UnfoldMore, null, Modifier.size(20.dp),
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                SyncCaption("", state.isOffline, thread::refresh)
                Spacer(Modifier.width(4.dp))
                Box {
                    IconButton(onClick = { menu = true }, modifier = Modifier.size(48.dp)) {
                        Icon(Icons.Rounded.MoreVert, contentDescription = "Opzioni della chat")
                    }
                    DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                        DropdownMenuItem(text = { Text("Approvazioni") }, onClick = { menu = false; onDecisions() })
                        DropdownMenuItem(text = { Text("Aggiorna chat") }, onClick = { menu = false; thread.refresh() })
                        val enabled = state.isReady && !state.isBusy && !state.isWorking && state.pending == null
                        DropdownMenuItem(
                            text = { Text("Azzera questa chat") },
                            enabled = enabled,
                            onClick = { menu = false; clearAll = false },
                        )
                        DropdownMenuItem(
                            text = { Text("Azzera tutte le chat") },
                            enabled = enabled,
                            onClick = { menu = false; clearAll = true },
                        )
                    }
                }
            }
            ToroProgressLine(active = !state.hasLoaded && !state.isOffline)
            HorizontalDivider(color = ext.subtleBorder)
        }
    }

    if (choosing) ChatDestinationDialog(
        projects,
        "Cambia conversazione",
        "Ogni chat conserva la propria bozza, allegati e posizione di lettura.",
        onDismiss = { choosing = false },
    ) {
        choosing = false
        onSelect(it)
    }

    clearAll?.let { all ->
        val scope = if (all) "tutte le chat Android" else "la chat ${thread.projectSlug ?: "Generale"}"
        AlertDialog(
            onDismissRequest = { clearAll = null },
            title = { Text("Azzerare $scope?") },
            text = {
                Text("Toro dimenticherà la cronologia di $scope. Le bozze e i messaggi originali su WhatsApp e Telegram resteranno disponibili. Non puoi annullare questa operazione.")
            },
            confirmButton = {
                TextButton(onClick = { clearAll = null; onClear(all) }) {
                    Text("Azzera", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = { TextButton(onClick = { clearAll = null }) { Text("Annulla") } },
        )
    }
}

private const val TYPING = "typing-indicator"

/** A sent message keeps the same key before and after the server returns it, so it does not blink */
private fun chatRows(state: ChatState): List<Pair<String, ChatMessage>> {
    val sent = state.outgoing?.let {
        ChatMessage("local", true, it.text, it.files.map(ChatFile::filename), "", it.requestId)
    }
    val keys = mutableSetOf<String>()
    return (listOfNotNull(sent) + state.window.messages).map { message ->
        val own = "request-${message.requestId}".takeIf { message.isMine && message.requestId.isNotEmpty() && keys.add(it) }
        (own ?: message.id) to message
    }
}

@Composable
private fun ChatHistory(thread: ChatThread, state: ChatState) {
    val window = state.window
    val loading = state.isLoading
    val offline = state.isOffline
    val thinking = state.isThinking
    val rows = remember(window, state.outgoing) { chatRows(state) }
    val list = remember(thread) {
        val anchor = thread.anchor
        val index = rows.indexOfFirst { it.first == anchor.id || it.second.id == anchor.id }
        LazyListState(index.coerceAtLeast(0), if (index >= 0) anchor.offsetPx else 0)
    }
    val scope = rememberCoroutineScope()
    val haptics = rememberToroHaptics()
    var following by remember { mutableStateOf(thread.anchor.id.isEmpty()) }
    val atEnd by remember { derivedStateOf { !list.canScrollBackward } }

    // Keep the newest row in view in the same frame in which it is added
    val newest = if (thinking) TYPING else rows.firstOrNull()?.first
    val sending = state.pending?.requestId?.takeIf { state.delivery == Delivery.Sending }
    val previous = remember { arrayOf(newest, sending) }
    SideEffect {
        val justSent = sending != null && sending != previous[1]
        if (justSent) following = true
        if ((newest != previous[0] || justSent) && following && !list.isScrollInProgress) list.requestScrollToItem(0)
        previous[0] = newest
        previous[1] = sending
    }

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

    val nearStart by remember {
        derivedStateOf {
            list.layoutInfo.visibleItemsInfo.lastOrNull()?.index?.let {
                it >= list.layoutInfo.totalItemsCount - 5
            } == true
        }
    }
    LaunchedEffect(nearStart, window.nextBefore, loading, offline) {
        if (nearStart && !loading && !offline) thread.loadOlder()
    }

    Box(Modifier.fillMaxSize()) {
        LazyColumn(
            state = list,
            reverseLayout = true,
            modifier = Modifier.fillMaxSize().testTag("chatHistory"),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.Bottom),
        ) {
            if (thinking) {
                item(key = TYPING, contentType = TYPING) {
                    Row(
                        Modifier.animateItem().height(36.dp).padding(horizontal = 4.dp)
                            .semantics { liveRegion = LiveRegionMode.Polite },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        CuteThinkingDots()
                        Text(
                            "Toro sta pensando…",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }

            items(rows, key = { it.first }, contentType = { it.second.isMine }) { (_, message) ->
                ChatMessageItem(message, Modifier.animateItem())
            }

            if (window.nextBefore.isNotEmpty()) {
                item(key = "load-older") {
                    TextButton(
                        onClick = thread::loadOlder,
                        enabled = !loading,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(if (loading) "Caricamento…" else "Messaggi precedenti")
                    }
                }
            }
        }

        AnimatedVisibility(
            visible = !atEnd,
            enter = fadeIn(ToroMotion.fastTween(120)),
            exit = fadeOut(ToroMotion.fastTween(120)),
            modifier = Modifier.align(Alignment.BottomEnd).padding(14.dp),
        ) {
            FilledTonalIconButton(
                onClick = {
                    haptics.tick()
                    following = true
                    scope.launch { list.animateScrollToItem(0) }
                },
                shape = CircleShape,
                modifier = Modifier.size(48.dp),
            ) {
                Icon(Icons.Rounded.KeyboardArrowDown, "Vai all’ultimo messaggio")
            }
        }
    }
}

@Composable
internal fun ChatMessageItem(message: ChatMessage, modifier: Modifier = Modifier) {
    val mine = message.isMine
    val ext = ToroThemeTokens.colors

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(start = if (mine) 40.dp else 0.dp, end = if (mine) 0.dp else 16.dp),
        horizontalAlignment = if (mine) Alignment.End else Alignment.Start,
    ) {
        Text(
            listOf(if (mine) "Tu" else "Toro", message.timestamp)
                .filter(String::isNotEmpty)
                .joinToString(" · "),
            color = if (mine) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.primary,
            style = MaterialTheme.typography.labelMedium,
            modifier = Modifier.padding(horizontal = 4.dp),
        )
        Spacer(Modifier.height(4.dp))
        Surface(
            shape = if (mine) {
                RoundedCornerShape(18.dp, 6.dp, 18.dp, 18.dp)
            } else {
                RoundedCornerShape(6.dp, 18.dp, 18.dp, 18.dp)
            },
            color = if (mine) ext.bubbleMine else ext.bubbleToro,
            contentColor = if (mine) ext.onBubbleMine else ext.onBubbleToro,
            border = if (mine) null else BorderStroke(1.dp, ext.subtleBorder),
        ) {
            SelectionContainer {
                Column(Modifier.padding(horizontal = 14.dp, vertical = 11.dp)) {
                    if (message.answer != null) {
                        Text(message.answer, style = MaterialTheme.typography.bodyLarge)
                    } else if (message.content.isNotBlank()) {
                        Text(message.content, style = MaterialTheme.typography.bodyLarge)
                    }
                    message.attachments.forEach { fileName ->
                        Spacer(Modifier.height(6.dp))
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = if (mine) ext.onBubbleMine.copy(alpha = 0.14f) else MaterialTheme.colorScheme.surfaceContainerLow,
                        ) {
                            Row(
                                Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Icon(Icons.Rounded.AttachFile, null, Modifier.size(14.dp))
                                Text(fileName, style = ToroMonoLabel, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ChatBanner(
    message: String,
    action: String,
    highlight: Boolean = false,
    onClick: () -> Unit,
) {
    val ext = ToroThemeTokens.colors
    Surface(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
        shape = RoundedCornerShape(16.dp),
        color = if (highlight) ext.accentContainer else MaterialTheme.colorScheme.surfaceContainerHigh,
        border = BorderStroke(1.dp, if (highlight) ext.filetto else ext.subtleBorder),
    ) {
        Row(
            Modifier
                .padding(start = 14.dp, end = 6.dp, top = 4.dp, bottom = 4.dp)
                .semantics { liveRegion = LiveRegionMode.Polite },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                message,
                Modifier.weight(1f),
                style = MaterialTheme.typography.bodyMedium,
                color = if (highlight) ext.onAccentContainer else MaterialTheme.colorScheme.onSurface,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
            TextButton(onClick) { Text(action) }
        }
    }
}

@Composable
private fun DeliveryPanel(thread: ChatThread, state: ChatState) {
    // Sending and waiting are shown in the conversation itself; this is only for what needs a decision
    val pending = state.pending ?: return
    val phase = state.delivery.takeIf { it == Delivery.Uncertain || it == Delivery.Failed } ?: return
    val label = if (phase == Delivery.Uncertain) {
        "Esito incerto. Reinvia solo se il server non ha ricevuto il messaggio."
    } else {
        "Richiesta non riuscita. Controlla lo storico prima di riprovare."
    }
    val preview = pending.text.ifBlank { pending.files.firstOrNull()?.filename.orEmpty() }.take(100)
    var review by rememberSaveable(pending.requestId) { mutableStateOf(false) }

    ChatBanner(if (phase == Delivery.Uncertain) "Invio non confermato" else "Invio non riuscito", "Controlla") {
        review = true
    }

    if (review) AlertDialog(
        onDismissRequest = { review = false },
        title = { Text("Messaggio in sospeso") },
        text = {
            LazyColumn {
                item { Text(label) }
                item {
                    Text(
                        preview,
                        style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.padding(vertical = 12.dp),
                    )
                }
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
        },
    )
}

@Composable
private fun LinkChoicePanel(choice: LinkChoice, thread: ChatThread, busy: Boolean) {
    var open by rememberSaveable(choice.id) { mutableStateOf(false) }
    val label = if (choice.field == "chat") "Quale chat collegare?" else "Quale progetto collegare?"
    ChatBanner(label, "Scegli", highlight = true) { open = true }
    if (open) AlertDialog(
        onDismissRequest = { open = false },
        title = { Text(label) },
        text = {
            LazyColumn {
                itemsIndexed(choice.options) { index, text ->
                    TextButton(
                        onClick = { open = false; thread.resolve(choice, index + 1) },
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text(text, Modifier.fillMaxWidth()) }
                }
            }
        },
        confirmButton = { TextButton({ open = false }) { Text("Chiudi") } },
        dismissButton = {
            TextButton({ open = false; thread.resolve(choice, null) }, enabled = !busy) {
                Text("Annulla richiesta")
            }
        },
    )
}

/** Writes to Toro in [thread]. The project page shows the same draft as the chat itself. */
@Composable
internal fun ChatComposer(
    thread: ChatThread,
    state: ChatState,
    onPick: () -> Unit,
    placeholder: String = thread.projectSlug?.let { "Scrivi in $it" } ?: "Scrivi a Toro",
    onSent: () -> Unit = {},
) {
    val draft = state.draft
    val haptics = rememberToroHaptics()

    Column(
        Modifier
            .fillMaxWidth()
            .animateContentSize(ToroMotion.fastTween(160))
            .padding(horizontal = 12.dp, vertical = 8.dp)
    ) {
        if (draft.files.isNotEmpty()) LazyRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.padding(bottom = 6.dp),
        ) {
            items(draft.files, key = { it.key }) { file ->
                InputChip(
                    selected = false,
                    onClick = { haptics.tick(); thread.remove(file) },
                    label = {
                        Text(
                            file.filename,
                            Modifier.widthIn(max = 160.dp),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    },
                    modifier = Modifier.semantics { contentDescription = "Rimuovi ${file.filename}" },
                    trailingIcon = { Icon(Icons.Rounded.Close, null, Modifier.size(16.dp)) },
                )
            }
        }
        ToroComposer(
            value = draft.text,
            onValueChange = thread::edit,
            placeholder = placeholder,
            actionIcon = Icons.AutoMirrored.Rounded.Send,
            actionLabel = "Invia a Toro",
            actionEnabled = state.canSend,
            onAction = {
                haptics.confirm()
                thread.send()
                onSent()
            },
            fieldModifier = Modifier.testTag("chatComposer"),
            enabled = state.isReady,
            leading = {
                IconButton(
                    onClick = { haptics.tap(); onPick() },
                    enabled = !state.isImporting && state.isReady,
                    modifier = Modifier.size(48.dp),
                ) {
                    if (state.isImporting) CuteThinkingDots(dotSize = 4.dp)
                    else Icon(Icons.Rounded.AttachFile, "Allega immagini o documenti")
                }
            },
        )
    }
}
