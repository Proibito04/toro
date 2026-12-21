package it.toro.app

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.widget.ToroRemindersWidget
import java.time.Instant
import kotlinx.coroutines.delay

@Composable
fun ReminderPage(
    model: ReminderViewModel,
    onChanged: () -> Unit,
    onAsk: ((String?, String) -> Unit)? = null,
    bottomInset: Dp = 0.dp,
    focusComposerNonce: Int = 0,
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
            message = notice.text,
            actionLabel = if (notice.undo == null) null else "Annulla",
            withDismissAction = true,
            duration = SnackbarDuration.Long,
        )
        model.dismiss(notice, response == SnackbarResult.ActionPerformed)
    }

    Box(Modifier.fillMaxSize().navigationBarsPadding().padding(bottom = bottomInset).imePadding()) {
        val detail = state.detail
        if (detail != null) {
            Box(Modifier.fillMaxSize().statusBarsPadding()) {
                key(detail.id) { ReminderEditor(detail, state, model) }
            }
            SnackbarHost(snackbars, modifier = Modifier.align(Alignment.BottomCenter))
        } else {
            Column(Modifier.fillMaxSize()) {
                Box(Modifier.weight(1f).fillMaxWidth()) {
                    ReminderList(model, state, list, Modifier.fillMaxSize())
                    StatusBarScrim(Modifier.align(Alignment.TopCenter))
                    SnackbarHost(snackbars, modifier = Modifier.align(Alignment.BottomCenter))
                }
                ReminderComposer(state, model, onAsk, focusComposerNonce)
            }
        }
    }
}

@Composable
private fun ReminderList(
    model: ReminderViewModel,
    state: ReminderState,
    list: LazyListState,
    modifier: Modifier,
) {
    val filter = state.filter
    val context = LocalContext.current
    val haptics = rememberToroHaptics()
    val canPinWidget = remember(context) { ToroRemindersWidget.isPinSupported(context) }
    var now by remember { mutableStateOf(Instant.now()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(60_000)
            now = Instant.now()
        }
    }
    val sections = remember(state.items, now) { state.items.groupBy { it.group(now) } }

    LazyColumn(
        modifier = modifier.testTag("reminderList"),
        state = list,
        contentPadding = PaddingValues(bottom = 16.dp, top = 8.dp),
    ) {
        item(key = "title") {
            Column(
                Modifier
                    .fillMaxWidth()
                    .statusBarsPadding()
                    .padding(start = 20.dp, end = 12.dp, top = 12.dp, bottom = 6.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            "AGENDA & TODO",
                            style = ToroMonoLabel,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Spacer(Modifier.height(2.dp))
                        Text(
                            "Promemoria",
                            style = MaterialTheme.typography.displaySmall,
                            modifier = Modifier.semantics { heading() },
                        )
                    }
                    if (canPinWidget) {
                        IconButton(
                            onClick = {
                                haptics.tap()
                                ToroRemindersWidget.requestPin(context)
                            },
                            modifier = Modifier.testTag("pinRemindersWidgetButton"),
                        ) {
                            Icon(Icons.Rounded.Widgets, "Aggiungi widget Promemoria alla schermata Home")
                        }
                    }
                    IconButton(onClick = model::refresh, enabled = !state.isLoading) {
                        Icon(Icons.Rounded.Refresh, "Aggiorna promemoria")
                    }
                }
            }
        }
        item(key = "filters") { ReminderFilters(state, model) }

        if (state.isLoading && state.items.isEmpty()) {
            item(key = "loading") { LinearProgressIndicator(Modifier.fillMaxWidth().padding(top = 6.dp)) }
        }
        if (state.isOffline) {
            item(key = "offline") {
                OfflineNoticePill(
                    if (state.items.isEmpty()) "Elenco non disponibile" else "Copia locale · dati da aggiornare",
                    model::refresh,
                )
            }
        }
        if (state.items.isEmpty() && !state.isLoading && !state.isOffline && state.isReady) {
            item(key = "empty") {
                ToroEmptyState(
                    title = when {
                        filter.category != null -> "Nessun risultato"
                        filter.isDone -> "Ancora nessun completamento"
                        else -> "Sei in pari."
                    },
                    subtitle = if (filter.category != null || filter.isDone) {
                        "Prova a rimuovere i filtri per rivedere tutti i promemoria aperti."
                    } else {
                        "Scrivi “Chiamare Sara domani alle 15 #lavoro”. Puoi inserire più promemoria, uno per riga."
                    },
                    actionLabel = if (filter.category != null || filter.isDone) "Mostra tutti gli aperti" else null,
                    onAction = if (filter.category != null || filter.isDone) {
                        { model.applyFilter(ReminderFilter(filter.projectSlug)) }
                    } else null,
                )
            }
        }

        sections.forEach { (group, reminders) ->
            item(key = "header-$group", contentType = "section") {
                Row(
                    modifier = Modifier
                        .animateItem()
                        .padding(start = 20.dp, end = 20.dp, top = 18.dp, bottom = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        group.label,
                        modifier = Modifier.semantics { heading() },
                        style = MaterialTheme.typography.titleMedium,
                        color = if (group == ReminderGroup.Overdue) MaterialTheme.colorScheme.error
                        else MaterialTheme.colorScheme.primary,
                    )
                    Text(
                        "${reminders.size}",
                        style = ToroMonoLabel,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            items(reminders, key = { it.id }, contentType = { "reminder" }) { reminder ->
                ReminderItem(
                    reminder,
                    now,
                    group,
                    state.isWorking,
                    open = { model.open(reminder) },
                    toggle = { model.toggle(reminder) },
                    snooze = { model.snooze(reminder) },
                    modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 4.dp),
                )
            }
        }

        if (state.hasMore) {
            item(key = "more") {
                TextButton(
                    onClick = { model.applyFilter(filter.copy(limit = filter.limit + 100)) },
                    enabled = !state.isLoading,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(if (state.isLoading) "Caricamento…" else "Mostra altri")
                }
            }
        }
    }
}

@Composable
private fun ReminderFilters(state: ReminderState, model: ReminderViewModel) {
    val filter = state.filter
    val haptics = rememberToroHaptics()
    var choosing by rememberSaveable { mutableStateOf(false) }

    if (filter.projectSlug != null) {
        TextButton(onClick = { model.select() }, modifier = Modifier.padding(horizontal = 12.dp)) {
            Text(
                "Progetto · ${filter.projectSlug}",
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            Spacer(Modifier.width(6.dp))
            Icon(Icons.Rounded.Close, "Mostra tutti i progetti", Modifier.size(18.dp))
        }
    }

    LazyRow(
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item {
            FilterChip(
                selected = !filter.isDone,
                onClick = { haptics.tick(); model.applyFilter(filter.copy(isDone = false, limit = 100)) },
                label = { Text("Aperti") },
                shape = RoundedCornerShape(12.dp),
            )
        }
        item {
            FilterChip(
                selected = filter.isDone,
                onClick = { haptics.tick(); model.applyFilter(filter.copy(isDone = true, limit = 100)) },
                label = { Text("Completati") },
                shape = RoundedCornerShape(12.dp),
            )
        }
        item {
            FilterChip(
                selected = filter.category != null,
                onClick = { haptics.tick(); choosing = true },
                label = { Text(filter.category?.ifEmpty { "Senza categoria" } ?: "Categorie") },
                trailingIcon = { Icon(Icons.Rounded.ArrowDropDown, null) },
                shape = RoundedCornerShape(12.dp),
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
                    TextButton(
                        onClick = {
                            choosing = false
                            model.applyFilter(filter.copy(category = category, limit = 100))
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(category?.ifEmpty { "Senza categoria" } ?: "Tutte", Modifier.weight(1f))
                        if (category == filter.category) Icon(Icons.Rounded.Check, "Selezionata")
                    }
                }
            }
        },
        confirmButton = { TextButton({ choosing = false }) { Text("Chiudi") } },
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
    modifier: Modifier = Modifier,
) {
    val ext = ToroThemeTokens.colors
    val haptics = rememberToroHaptics()
    val detail = remember(reminder, now) {
        listOfNotNull(
            reminder.dueAt?.let { formatReminderDue(it, now) },
            reminder.recurrence.takeUnless { it == ReminderRecurrence.None }?.label,
            reminder.categories.takeIf { it.isNotEmpty() }?.joinToString("  ") { "#$it" },
            reminder.sourceLabel.takeIf(String::isNotEmpty),
        ).joinToString(" · ")
    }

    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(18.dp),
        color = ext.cardSurface,
        border = BorderStroke(
            1.dp,
            if (group == ReminderGroup.Overdue) MaterialTheme.colorScheme.error.copy(alpha = 0.45f)
            else ext.subtleBorder,
        ),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(start = 4.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            AnimatedCheckCircle(
                checked = reminder.isDone,
                onToggle = toggle,
                enabled = !busy,
                contentDesc = if (reminder.isDone) "Riapri ${reminder.title}" else "Completa ${reminder.title}",
                accentColor = if (group == ReminderGroup.Overdue) MaterialTheme.colorScheme.error
                else MaterialTheme.colorScheme.primary,
            )

            Column(
                Modifier
                    .weight(1f)
                    .heightIn(min = 52.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .clickable(onClickLabel = "Apri promemoria", onClick = open)
                    .padding(horizontal = 6.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.Center,
            ) {
                Text(
                    reminder.title,
                    style = MaterialTheme.typography.bodyLarge,
                    fontWeight = FontWeight.Medium,
                    textDecoration = if (reminder.isDone) TextDecoration.LineThrough else null,
                    color = if (reminder.isDone) MaterialTheme.colorScheme.onSurfaceVariant
                    else MaterialTheme.colorScheme.onSurface,
                )
                if (detail.isNotEmpty()) {
                    Spacer(Modifier.height(3.dp))
                    Text(
                        detail,
                        style = ToroMonoLabel,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        color = if (group == ReminderGroup.Overdue) MaterialTheme.colorScheme.error
                        else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (reminder.notes.isNotBlank()) {
                    Spacer(Modifier.height(2.dp))
                    Text(
                        reminder.notes,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            if (reminder.isOpen) {
                TextButton(
                    onClick = { haptics.tick(); snooze() },
                    enabled = !busy,
                    contentPadding = PaddingValues(horizontal = 10.dp),
                    modifier = Modifier.semantics { contentDescription = "Rinvia ${reminder.title} di un’ora" },
                ) {
                    Text("+1 h", style = ToroMonoLabel)
                }
            }
        }
    }
}

@Composable
private fun ReminderComposer(
    state: ReminderState,
    model: ReminderViewModel,
    onAsk: ((String?, String) -> Unit)?,
    focusComposerNonce: Int = 0,
) {
    val ext = ToroThemeTokens.colors
    val haptics = rememberToroHaptics()
    val focusRequester = remember { FocusRequester() }
    LaunchedEffect(focusComposerNonce) {
        if (focusComposerNonce > 0) {
            delay(180)
            runCatching { focusRequester.requestFocus() }
        }
    }
    val text = state.draft.text
    val isQuestion = onAsk != null && text.trimEnd().endsWith('?') && '\n' !in text.trim()
    val isPending = state.draft.requestId.isNotBlank()

    Column(Modifier.fillMaxWidth()) {
        HorizontalDivider(color = ext.subtleBorder.copy(alpha = 0.65f))
        Column(Modifier.fillMaxWidth().padding(vertical = 8.dp, horizontal = 12.dp)) {
        if (state.isWorking) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (!state.isWorking && isPending) {
            Text(
                "Verifica l’inserimento prima di modificare la bozza.",
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(bottom = 4.dp, start = 4.dp),
            )
        } else if (isQuestion) {
            Text(
                "Apri come bozza in Chat",
                style = ToroMonoLabel,
                color = MaterialTheme.colorScheme.primary,
                modifier = Modifier.padding(bottom = 4.dp, start = 4.dp),
            )
        }
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = text,
                onValueChange = model::edit,
                enabled = state.isReady && !state.isWorking,
                label = { Text("Nuovo promemoria", maxLines = 1, overflow = TextOverflow.Ellipsis) },
                placeholder = { Text("Spesa domani alle 18 #casa", maxLines = 1, overflow = TextOverflow.Ellipsis) },
                maxLines = 4,
                shape = RoundedCornerShape(22.dp),
                modifier = Modifier.weight(1f).focusRequester(focusRequester).testTag("reminderComposer"),
            )
            FilledIconButton(
                onClick = {
                    haptics.confirm()
                    if (isQuestion) {
                        onAsk?.invoke(state.filter.projectSlug, text)
                        model.edit("")
                    } else {
                        model.add()
                    }
                },
                modifier = Modifier.padding(bottom = 4.dp).size(50.dp),
                enabled = text.isNotBlank() && state.isReady && !state.isWorking,
            ) {
                when {
                    isQuestion -> Icon(Icons.Rounded.Edit, "Apri come bozza in Chat")
                    isPending -> Icon(Icons.Rounded.Refresh, "Verifica e aggiungi se assente")
                    else -> Icon(Icons.Rounded.Add, "Aggiungi promemoria")
                }
            }
        }
        }
    }
}
