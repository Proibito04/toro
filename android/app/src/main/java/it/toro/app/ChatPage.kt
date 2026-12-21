package it.toro.app

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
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
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroMotion
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import kotlinx.coroutines.launch
import org.json.JSONObject

@Composable
fun ChatPage(
    model: ChatViewModel,
    projects: List<JSONObject>,
    onChanged: () -> Unit,
    onDecisions: () -> Unit,
    bottomInset: Dp = 0.dp,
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
        Column(
            Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(bottom = bottomInset)
                .imePadding()
        ) {
            Column(Modifier.weight(1f).fillMaxWidth()) {
                ChatHeader(thread, projects, state, model::select, model::clear, onDecisions)

                if (state.isOffline) {
                    val notice = if (state.window.messages.isEmpty()) "Cronologia non disponibile"
                    else "Copia locale · dati da aggiornare"
                    OfflineNoticePill(notice, thread::refresh)
                }

                if (!state.isReady || state.isLoading && state.window.messages.isEmpty()) {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                }

                Box(Modifier.weight(1f).fillMaxWidth()) {
                    if (state.window.messages.isNotEmpty()) {
                        ChatHistory(thread, state.window, state.isLoading, state.isOffline, state.isBusy)
                    } else if (state.isReady && !state.isLoading && state.pending == null) {
                        Column(
                            Modifier
                                .align(Alignment.BottomStart)
                                .verticalScroll(rememberScrollState())
                                .padding(horizontal = 24.dp, vertical = 28.dp),
                        ) {
                            PorticoMark(size = 32.dp, tint = MaterialTheme.colorScheme.primary)
                            Spacer(Modifier.height(14.dp))
                            Text(
                                if (thread.projectSlug == null) "Come posso aiutarti?" else "Parliamo di ${thread.projectSlug}.",
                                style = MaterialTheme.typography.headlineLarge,
                            )
                            Spacer(Modifier.height(8.dp))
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

                state.choice?.let { choice -> LinkChoicePanel(choice, thread, state.isWorking) }
                if (state.hasDecisions) {
                    ChatBanner("Toro aspetta una conferma", "Rivedi", highlight = true, onClick = onDecisions)
                }
                state.notice?.let { ChatBanner(it, "Chiudi", onClick = thread::dismissNotice) }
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
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Surface(
                    shape = RoundedCornerShape(18.dp),
                    color = if (thread.projectSlug != null) MaterialTheme.colorScheme.primaryContainer
                    else MaterialTheme.colorScheme.surfaceContainerLow,
                    border = BorderStroke(1.dp, ext.subtleBorder),
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 50.dp)
                        .clip(RoundedCornerShape(18.dp))
                        .clickable(onClickLabel = "Cambia conversazione") {
                            haptics.tick()
                            choosing = true
                        },
                ) {
                    Row(
                        Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        PorticoMark(
                            size = 20.dp,
                            tint = MaterialTheme.colorScheme.primary,
                            alive = state.isBusy,
                        )
                        Column(Modifier.weight(1f)) {
                            if (thread.projectSlug != null) {
                                Text(
                                    "PROGETTO",
                                    style = ToroMonoLabel,
                                    color = MaterialTheme.colorScheme.primary,
                                )
                            }
                            Text(
                                thread.projectSlug ?: "Toro · Generale",
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                style = MaterialTheme.typography.titleMedium,
                            )
                        }
                        Icon(Icons.Rounded.UnfoldMore, contentDescription = null, modifier = Modifier.size(20.dp))
                    }
                }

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
            HorizontalDivider(color = ext.subtleBorder.copy(alpha = 0.6f))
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

@Composable
private fun ChatHistory(
    thread: ChatThread,
    window: ChatWindow,
    loading: Boolean,
    offline: Boolean,
    isBusy: Boolean,
) {
    val list = remember(thread) {
        val anchor = thread.anchor
        val index = window.messages.indexOfFirst { it.id == anchor.id }
        LazyListState(index.coerceAtLeast(0), if (index >= 0) anchor.offsetPx else 0)
    }
    val scope = rememberCoroutineScope()
    val haptics = rememberToroHaptics()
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
            if (isBusy) {
                item(key = "typing-indicator") {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        modifier = Modifier.padding(vertical = 4.dp),
                    ) {
                        Surface(
                            shape = RoundedCornerShape(18.dp, 18.dp, 18.dp, 6.dp),
                            color = ToroThemeTokens.colors.bubbleToro,
                            border = BorderStroke(1.dp, ToroThemeTokens.colors.subtleBorder),
                        ) {
                            Row(
                                Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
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
                }
            }

            items(window.messages, key = { it.id }, contentType = { it.isMine }) { message ->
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
            enter = scaleIn(ToroMotion.microBounce()) + fadeIn(),
            exit = scaleOut() + fadeOut(),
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
            style = ToroMonoLabel,
            modifier = Modifier.padding(horizontal = 4.dp),
        )
        Spacer(Modifier.height(4.dp))
        Surface(
            shape = if (mine) {
                RoundedCornerShape(20.dp, 6.dp, 20.dp, 20.dp)
            } else {
                RoundedCornerShape(6.dp, 20.dp, 20.dp, 20.dp)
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
        color = if (highlight) ext.brassContainer else MaterialTheme.colorScheme.surfaceContainerHigh,
        border = BorderStroke(1.dp, if (highlight) ext.brass.copy(alpha = 0.5f) else ext.subtleBorder),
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
                color = if (highlight) ext.onBrassContainer else MaterialTheme.colorScheme.onSurface,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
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
        Delivery.Running -> ChatBanner(label, "Verifica", onClick = thread::refresh)
        else -> Row(
            Modifier
                .padding(horizontal = 18.dp, vertical = 4.dp)
                .semantics { liveRegion = LiveRegionMode.Polite },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            CuteThinkingDots(dotSize = 5.dp)
            Text(
                listOfNotNull(label, preview).joinToString(" "),
                color = MaterialTheme.colorScheme.primary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }

    if (review && phase in setOf(Delivery.Uncertain, Delivery.Failed)) AlertDialog(
        onDismissRequest = { review = false },
        title = { Text("Messaggio in sospeso") },
        text = {
            LazyColumn {
                item { Text(label) }
                item {
                    Text(
                        preview.orEmpty(),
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

@Composable
private fun ChatComposer(thread: ChatThread, state: ChatState, onPick: () -> Unit) {
    val draft = state.draft
    val haptics = rememberToroHaptics()
    val sendScaleState = animateFloatAsState(
        targetValue = if (state.canSend) 1f else 0.9f,
        animationSpec = ToroMotion.microBounce(),
        label = "sendScale",
    )

    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)) {
        if (state.isImporting) LinearProgressIndicator(Modifier.fillMaxWidth())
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
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = draft.text,
                onValueChange = thread::edit,
                modifier = Modifier.weight(1f).testTag("chatComposer"),
                enabled = state.isReady,
                maxLines = 5,
                shape = RoundedCornerShape(24.dp),
                leadingIcon = {
                    IconButton(onClick = { haptics.tap(); onPick() }, enabled = !state.isImporting && state.isReady) {
                        Icon(Icons.Rounded.AttachFile, "Allega immagini o documenti")
                    }
                },
                placeholder = {
                    Text(
                        thread.projectSlug?.let { "Scrivi in $it" } ?: "Scrivi a Toro",
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                },
            )
            FilledIconButton(
                onClick = {
                    haptics.confirm()
                    thread.send()
                },
                modifier = Modifier
                    .padding(bottom = 3.dp)
                    .size(50.dp)
                    .graphicsLayer {
                        val s = sendScaleState.value
                        scaleX = s
                        scaleY = s
                    },
                enabled = state.canSend,
            ) {
                Icon(Icons.AutoMirrored.Rounded.Send, "Invia a Toro")
            }
        }
    }
}
