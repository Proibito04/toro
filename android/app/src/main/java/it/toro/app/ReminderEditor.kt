package it.toro.app

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.ui.ToroCard
import it.toro.app.core.ui.rememberToroHaptics
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.ZonedDateTime

@Composable
internal fun ReminderEditor(reminder: Reminder, state: ReminderState, model: ReminderViewModel) {
    val haptics = rememberToroHaptics()
    var title by rememberSaveable { mutableStateOf(reminder.title) }
    var notes by rememberSaveable { mutableStateOf(reminder.notes) }
    var categories by rememberSaveable { mutableStateOf(displayCategories(reminder.categories)) }
    var recurrence by rememberSaveable { mutableStateOf(reminder.recurrence) }
    var due by rememberSaveable { mutableStateOf(reminder.dueAt?.toString()) }
    var confirmExit by rememberSaveable { mutableStateOf(false) }
    var chooseDate by rememberSaveable { mutableStateOf(false) }
    val edited = remember(title, notes, categories, recurrence, due) {
        reminder.copy(
            title = title.trim(),
            notes = notes.trim(),
            categories = parseCategories(categories),
            recurrence = recurrence,
            dueAt = due?.let(Instant::parse),
        )
    }
    val changed = edited != reminder
    val enabled = !state.isWorking
    fun leave() {
        if (changed) confirmExit = true else model.closeDetail()
    }
    BackHandler { leave() }

    Column(Modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = ::leave) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Indietro") }
            Text(
                "Promemoria",
                style = MaterialTheme.typography.titleLarge,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).semantics { heading() },
            )
            if (reminder.isOpen) IconButton(
                onClick = { haptics.reject(); model.delete(reminder) },
                enabled = enabled && !changed,
            ) { Icon(Icons.Rounded.DeleteOutline, "Elimina promemoria") }
        }

        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 18.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            item {
                OutlinedTextField(
                    title,
                    { title = it },
                    label = { Text("Titolo") },
                    readOnly = !reminder.isOpen || !enabled,
                    shape = RoundedCornerShape(18.dp),
                    modifier = Modifier.fillMaxWidth(),
                    isError = title.isBlank(),
                )
            }
            if (reminder.sourceLabel.isNotEmpty() || reminder.sourceMessageId.isNotEmpty()) {
                item {
                    ToroCard(contentPadding = PaddingValues(14.dp)) {
                        if (reminder.sourceLabel.isNotEmpty()) {
                            Text(
                                reminder.sourceLabel,
                                color = MaterialTheme.colorScheme.primary,
                                style = ToroMonoLabel,
                            )
                        }
                        if (reminder.sourceMessageId.isNotEmpty() && state.original == null) {
                            TextButton(
                                onClick = { model.previewSource(reminder) },
                                contentPadding = PaddingValues(horizontal = 0.dp),
                            ) {
                                Text("Leggi il messaggio originale")
                            }
                        }
                        state.original?.let {
                            Spacer(Modifier.height(6.dp))
                            Text(it, style = MaterialTheme.typography.bodyMedium)
                        }
                    }
                }
            }
            item {
                Text("Scadenza", style = MaterialTheme.typography.titleSmall)
                Spacer(Modifier.height(6.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    OutlinedButton(
                        onClick = { chooseDate = true },
                        enabled = reminder.isOpen && enabled,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.weight(1f).heightIn(min = 48.dp),
                    ) {
                        Icon(Icons.Rounded.Schedule, null, Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text(formatReminderDue(edited.dueAt))
                    }
                    if (due != null && reminder.isOpen) {
                        IconButton(
                            onClick = {
                                due = null
                                recurrence = ReminderRecurrence.None
                            },
                            enabled = enabled,
                        ) { Icon(Icons.Rounded.Close, "Rimuovi scadenza e ricorrenza") }
                    }
                }
                if (!changed && reminder.isOpen) {
                    Spacer(Modifier.height(8.dp))
                    SnoozeReminderPanel(reminder, model, enabled)
                }
            }
            item {
                Text("Ripeti", style = MaterialTheme.typography.titleSmall)
                Spacer(Modifier.height(6.dp))
                if (edited.dueAt == null) {
                    Text(
                        "Scegli una scadenza per impostare la ricorrenza.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        items(ReminderRecurrence.entries) { option ->
                            FilterChip(
                                selected = recurrence == option,
                                onClick = { haptics.tick(); recurrence = option },
                                enabled = enabled && reminder.isOpen,
                                label = { Text(option.label) },
                                shape = RoundedCornerShape(12.dp),
                            )
                        }
                    }
                }
            }
            item {
                OutlinedTextField(
                    value = categories,
                    onValueChange = { categories = it },
                    label = { Text("Categorie") },
                    supportingText = { Text("Separale con una virgola. Togliendo la categoria del progetto rimuovi il collegamento.") },
                    readOnly = !reminder.isOpen || !enabled,
                    shape = RoundedCornerShape(18.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                if (reminder.isOpen && state.categories.isNotEmpty()) {
                    Spacer(Modifier.height(6.dp))
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        items(state.categories, key = { it }) { name ->
                            val selected = edited.categories.any { it.equals(name, ignoreCase = true) }
                            FilterChip(
                                selected = selected,
                                enabled = enabled,
                                label = { Text(name) },
                                shape = RoundedCornerShape(12.dp),
                                onClick = {
                                    haptics.tick()
                                    val updated = if (selected) edited.categories.filterNot { it.equals(name, true) }
                                    else edited.categories + name
                                    categories = displayCategories(updated)
                                },
                            )
                        }
                    }
                }
            }
            item {
                OutlinedTextField(
                    notes,
                    { notes = it },
                    label = { Text("Note") },
                    minLines = 3,
                    maxLines = 8,
                    readOnly = !reminder.isOpen || !enabled,
                    shape = RoundedCornerShape(18.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }

        Button(
            enabled = enabled && edited.title.isNotBlank(),
            shape = RoundedCornerShape(18.dp),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 18.dp, vertical = 10.dp)
                .heightIn(min = 52.dp),
            onClick = {
                haptics.confirm()
                if (changed) model.save(reminder, edited) else model.toggle(reminder)
            },
        ) {
            Text(
                when {
                    changed -> "Salva modifiche"
                    reminder.isDone -> "Riapri"
                    !reminder.isOpen -> "Ripristina"
                    else -> "Completa"
                }
            )
        }
    }

    if (chooseDate) ReminderDateDialog(
        edited.dueAt,
        onDismiss = { chooseDate = false },
        onSelect = { due = it.toString(); chooseDate = false },
    )

    if (confirmExit) AlertDialog(
        onDismissRequest = { confirmExit = false },
        title = { Text("Scartare le modifiche?") },
        text = { Text("Il promemoria conserverà gli ultimi dati salvati.") },
        confirmButton = { TextButton(onClick = model::closeDetail) { Text("Scarta") } },
        dismissButton = { TextButton(onClick = { confirmExit = false }) { Text("Continua a modificare") } },
    )
}

@Composable
private fun SnoozeReminderPanel(reminder: Reminder, model: ReminderViewModel, enabled: Boolean) {
    val now = ZonedDateTime.now()
    val tonight = now.toLocalDate().atTime(21, 0).atZone(now.zone).toInstant()
    val tomorrow = now.toLocalDate().plusDays(1).atTime(9, 0).atZone(now.zone).toInstant()
    LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        item { AssistChip({ model.snooze(reminder, 15) }, { Text("+15 min") }, enabled = enabled) }
        item { AssistChip({ model.snooze(reminder) }, { Text("+1 h") }, enabled = enabled) }
        if (tonight > now.toInstant() && (reminder.dueAt == null || reminder.dueAt < tonight)) {
            item { AssistChip({ model.snooze(reminder, until = tonight) }, { Text("Stasera 21:00") }, enabled = enabled) }
        }
        if (reminder.dueAt == null || reminder.dueAt < tomorrow) {
            item { AssistChip({ model.snooze(reminder, until = tomorrow) }, { Text("Domani 9:00") }, enabled = enabled) }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ReminderDateDialog(
    dueAt: Instant?,
    onDismiss: () -> Unit,
    onSelect: (Instant) -> Unit,
) {
    val zone = ZoneId.systemDefault()
    val initial = dueAt?.atZone(zone) ?: ZonedDateTime.now(zone).plusHours(1)
    val date = rememberDatePickerState(
        initialSelectedDateMillis = initial.toLocalDate().atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
    )
    val time = rememberTimePickerState(initialHour = initial.hour, initialMinute = initial.minute, is24Hour = true)
    var chooseTime by rememberSaveable { mutableStateOf(false) }
    if (chooseTime) {
        AlertDialog(
            onDismissRequest = { chooseTime = false },
            title = { Text("A che ora?") },
            text = { TimeInput(time) },
            confirmButton = {
                TextButton(onClick = {
                    val selection = date.selectedDateMillis ?: return@TextButton
                    val day: LocalDate = Instant.ofEpochMilli(selection).atZone(ZoneOffset.UTC).toLocalDate()
                    onSelect(day.atTime(time.hour, time.minute).atZone(zone).toInstant())
                }) { Text("Imposta") }
            },
            dismissButton = { TextButton(onClick = { chooseTime = false }) { Text("Indietro") } },
        )
    } else {
        DatePickerDialog(
            onDismissRequest = onDismiss,
            confirmButton = {
                TextButton(onClick = { chooseTime = true }, enabled = date.selectedDateMillis != null) {
                    Text("Scegli ora")
                }
            },
            dismissButton = { TextButton(onClick = onDismiss) { Text("Annulla") } },
        ) { DatePicker(date) }
    }
}
