package it.toro.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.time.Instant
import kotlinx.coroutines.delay

@Composable
fun ReminderPage(
    model: ReminderViewModel,
    onChanged: () -> Unit,
    onAsk: ((String?, String) -> Unit)? = null
) {
    val state by model.state.collectAsState()
    val onUpdate by rememberUpdatedState(onChanged)
    val snackbars = remember { SnackbarHostState() }
    val list = rememberLazyListState()
    val filter = state.filter
    LaunchedEffect(model) {
        model.refresh()
        model.changes.collect { onUpdate() }
    }
    LaunchedEffect(filter.category, filter.projectSlug, filter.isDone) { list.scrollToItem(0) }
    LaunchedEffect(state.notice) {
        val notice = state.notice ?: return@LaunchedEffect
        val response = snackbars.showSnackbar(
            message = notice.text, actionLabel = if (notice.undo == null) null else "Annulla",
            withDismissAction = true, duration = SnackbarDuration.Long
        )
        model.dismiss(notice, response == SnackbarResult.ActionPerformed)
    }
    Box(Modifier.fillMaxSize()) {
        val detail = state.detail
        if (detail != null) {
            key(detail.id) { ReminderEditor(detail, state, model) }
            SnackbarHost(snackbars, modifier = Modifier.align(Alignment.BottomCenter))
        } else {
            Column(Modifier.fillMaxSize()) {
                Box(Modifier.weight(1f).fillMaxWidth()) {
                    ReminderList(model, state, list, Modifier.fillMaxSize())
                    SnackbarHost(snackbars, modifier = Modifier.align(Alignment.BottomCenter))
                }
                ReminderComposer(state, model, onAsk)
            }
        }
    }
}

@Composable
private fun ReminderList(
    model: ReminderViewModel,
    state: ReminderState,
    list: LazyListState,
    modifier: Modifier
) {
    val filter = state.filter
    var now by remember { mutableStateOf(Instant.now()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(60_000)
            now = Instant.now()
        }
    }
    val sections = remember(state.items, now) { state.items.groupBy { it.group(now) } }
    LazyColumn(
        modifier = modifier.testTag("reminderList"), state = list,
        contentPadding = PaddingValues(bottom = 16.dp, top = 8.dp)
    ) {
        item(key = "title") {
            Row(
                Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text("Promemoria", style = MaterialTheme.typography.headlineLarge,
                    modifier = Modifier.weight(1f).semantics { heading() })
                IconButton(onClick = model::refresh, enabled = !state.isLoading) {
                    Icon(Icons.Default.Refresh, "Aggiorna promemoria")
                }
            }
        }
        item(key = "filters") { ReminderFilters(state, model) }
        if (state.isLoading && state.items.isEmpty()) item(key = "loading") {
            LinearProgressIndicator(Modifier.fillMaxWidth())
        }
        if (state.isOffline) item(key = "offline") {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 20.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    if (state.items.isEmpty()) "Elenco non disponibile" else "Copia locale · dati da aggiornare",
                    Modifier.weight(1f), color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodyMedium
                )
                TextButton(onClick = model::refresh) { Text("Riprova") }
            }
        }
        if (state.items.isEmpty() && !state.isLoading && !state.isOffline && state.isReady) {
            item(key = "empty") {
                Column(Modifier.padding(horizontal = 24.dp, vertical = 40.dp)) {
                    Text(
                        when {
                            filter.category != null -> "Nessun risultato"
                            filter.isDone -> "Ancora nessun completamento"
                            else -> "Sei in pari."
                        },
                        style = MaterialTheme.typography.titleLarge
                    )
                    Spacer(Modifier.height(8.dp))
                    if (filter.category != null || filter.isDone) {
                        TextButton(onClick = { model.applyFilter(ReminderFilter(filter.projectSlug)) }) {
                            Text("Mostra tutti gli aperti")
                        }
                    } else {
                        Text("Scrivi “Chiamare Sara domani alle 15 #lavoro”. Puoi inserire più promemoria, uno per riga.",
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
        }
        sections.forEach { (group, reminders) ->
            item(key = "header-$group", contentType = "section") {
                Text(
                    group.label,
                    modifier = Modifier.animateItem().padding(start = 20.dp, top = 20.dp, bottom = 6.dp)
                        .semantics { heading() },
                    style = MaterialTheme.typography.titleLarge,
                    color = if (group == ReminderGroup.Overdue) MaterialTheme.colorScheme.error
                            else MaterialTheme.colorScheme.primary
                )
            }
            items(reminders, key = { it.id }, contentType = { "reminder" }) { reminder ->
                ReminderItem(
                    reminder, now, group, state.isWorking,
                    open = { model.open(reminder) },
                    toggle = { model.toggle(reminder) },
                    snooze = { model.snooze(reminder) },
                    modifier = Modifier.animateItem()
                )
            }
        }
        if (state.hasMore) item(key = "more") {
            TextButton(
                onClick = { model.applyFilter(filter.copy(limit = filter.limit + 100)) },
                enabled = !state.isLoading, modifier = Modifier.fillMaxWidth()
            ) {
                Text(if (state.isLoading) "Caricamento…" else "Mostra altri")
            }
        }
    }
}

@Composable
private fun ReminderFilters(state: ReminderState, model: ReminderViewModel) {
    val filter = state.filter
    var choosing by rememberSaveable { mutableStateOf(false) }
    if (filter.projectSlug != null) {
        TextButton(onClick = { model.select() }, modifier = Modifier.padding(horizontal = 8.dp)) {
            Text("Progetto · ${filter.projectSlug}", maxLines = 1, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false))
            Spacer(Modifier.width(6.dp))
            Icon(Icons.Default.Close, "Mostra tutti i progetti", Modifier.size(18.dp))
        }
    }
    LazyRow(
        contentPadding = PaddingValues(horizontal = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        item {
            FilterChip(selected = !filter.isDone,
                onClick = { model.applyFilter(filter.copy(isDone = false, limit = 100)) },
                label = { Text("Aperti") })
        }
        item {
            FilterChip(selected = filter.isDone,
                onClick = { model.applyFilter(filter.copy(isDone = true, limit = 100)) },
                label = { Text("Completati") })
        }
        item {
            FilterChip(
                selected = filter.category != null,
                onClick = { choosing = true },
                label = { Text(filter.category?.ifEmpty { "Senza categoria" } ?: "Categorie") },
                trailingIcon = { Icon(Icons.Default.ArrowDropDown, null) }
            )
        }
    }
    if (choosing) AlertDialog(
        onDismissRequest = { choosing = false },
        title = { Text("Categoria") },
        text = {
            LazyColumn {
                val options = listOf(null, "") + state.categories
                items(options) { category ->
                    TextButton(onClick = {
                        choosing = false
                        model.applyFilter(filter.copy(category = category, limit = 100))
                    }, modifier = Modifier.fillMaxWidth()) {
                        Text(category?.ifEmpty { "Senza categoria" } ?: "Tutte", Modifier.weight(1f))
                        if (category == filter.category) Icon(Icons.Default.Check, "Selezionata")
                    }
                }
            }
        },
        confirmButton = { TextButton({ choosing = false }) { Text("Chiudi") } }
    )
}

@Composable
internal fun ReminderItem(
    reminder: Reminder,
    now: Instant,
    group: ReminderGroup,
    busy: Boolean,
    open: () -> Unit,
    toggle: () -> Unit,
    snooze: () -> Unit,
    modifier: Modifier = Modifier
) {
    val detail = remember(reminder, now) {
        listOfNotNull(
            reminder.dueAt?.let { formatReminderDue(it, now) },
            reminder.recurrence.takeUnless { it == ReminderRecurrence.None }?.label,
            reminder.categories.takeIf { it.isNotEmpty() }?.joinToString("  ") { "#$it" },
            reminder.sourceLabel.takeIf(String::isNotEmpty)
        ).joinToString(" · ")
    }
    Row(
        modifier.fillMaxWidth().padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Checkbox(
            checked = reminder.isDone,
            onCheckedChange = { toggle() },
            enabled = !busy,
            modifier = Modifier.semantics {
                contentDescription = if (reminder.isDone) "Riapri ${reminder.title}" else "Completa ${reminder.title}"
            }
        )
        Column(
            Modifier.weight(1f).heightIn(min = 56.dp)
                .clickable(onClickLabel = "Apri promemoria", onClick = open)
                .padding(start = 4.dp, end = 8.dp, top = 10.dp, bottom = 10.dp),
            verticalArrangement = Arrangement.Center
        ) {
            Text(
                reminder.title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium,
                textDecoration = if (reminder.isDone) TextDecoration.LineThrough else null
            )
            if (detail.isNotEmpty()) {
                Spacer(Modifier.height(3.dp))
                Text(detail, style = MaterialTheme.typography.bodySmall, maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    color = if (group == ReminderGroup.Overdue) MaterialTheme.colorScheme.error
                            else MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (reminder.notes.isNotBlank()) Text(
                reminder.notes, style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis
            )
        }
        if (reminder.isOpen) TextButton(
            onClick = snooze, enabled = !busy,
            modifier = Modifier.semantics { contentDescription = "Rinvia ${reminder.title} di un’ora" }
        ) { Text("+1 h") }
    }
}

@Composable
private fun ReminderComposer(
    state: ReminderState,
    model: ReminderViewModel,
    onAsk: ((String?, String) -> Unit)?
) {
    val text = state.draft.text
    val isQuestion = onAsk != null && text.trimEnd().endsWith('?') && '\n' !in text.trim()
    val isPending = state.draft.requestId.isNotBlank()
    Column(Modifier.fillMaxWidth().padding(vertical = 8.dp, horizontal = 12.dp)) {
        if (state.isWorking) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (!state.isWorking && isPending) {
            Text(
                "Verifica l’inserimento prima di modificare la bozza.",
                style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(bottom = 4.dp)
            )
        } else if (isQuestion) {
            Text("Apri come bozza in Chat", style = MaterialTheme.typography.bodySmall)
        }
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = text, onValueChange = model::edit,
                enabled = state.isReady && !state.isWorking,
                label = { Text("Nuovo promemoria", maxLines = 1, overflow = TextOverflow.Ellipsis) },
                placeholder = { Text("Spesa domani alle 18 #casa", maxLines = 1, overflow = TextOverflow.Ellipsis) },
                maxLines = 4, shape = RoundedCornerShape(20.dp),
                modifier = Modifier.weight(1f).testTag("reminderComposer")
            )
            FilledIconButton(
                onClick = {
                    if (isQuestion && onAsk != null) {
                        onAsk(state.filter.projectSlug, text)
                        model.edit("")
                    } else model.add()
                },
                modifier = Modifier.padding(bottom = 4.dp).size(48.dp),
                enabled = text.isNotBlank() && state.isReady && !state.isWorking
            ) {
                when {
                    isQuestion -> Icon(Icons.Default.Edit, "Apri come bozza in Chat")
                    isPending -> Icon(Icons.Default.Refresh, "Verifica e aggiungi se assente")
                    else -> Icon(Icons.Default.Add, "Aggiungi promemoria")
                }
            }
        }
    }
}
