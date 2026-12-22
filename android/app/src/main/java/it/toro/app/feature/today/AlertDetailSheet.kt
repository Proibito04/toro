package it.toro.app.feature.today

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import it.toro.app.core.chatgpt.AskChatgptButton
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.*
import java.time.Instant
import java.time.ZonedDateTime

@Composable
fun AlertDetailSheet(
    alert: AlertItem,
    isWorking: Boolean,
    onDismiss: () -> Unit,
    onDraft: () -> Unit,
    onManualReply: (String) -> Unit,
    onAskChatgpt: () -> Unit,
    onSnooze: (minutes: Int?, until: Instant?) -> Unit,
    onUnsnooze: () -> Unit,
    onMoveToReminder: () -> Unit,
    onMarkDone: () -> Unit,
    onMute: (minutes: Int?) -> Unit,
    onExclude: () -> Unit,
    onOpenProject: (String) -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val haptics = rememberToroHaptics()
    val ext = ToroThemeTokens.colors
    var replyText by rememberSaveable(alert.id) { mutableStateOf("") }
    var confirmExclude by rememberSaveable(alert.id) { mutableStateOf(false) }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = MaterialTheme.colorScheme.background,
        shape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp),
    ) {
        ToroSheetStatusBarSync()
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .imePadding(),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (alert.isUrgent) PriorityPill("Urgente", urgent = true)
                        ChannelBadge(alert.platform)
                        Text(formatDurationCompact(alert.waitingMs), style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Spacer(Modifier.height(6.dp))
                    Text(alert.title, style = MaterialTheme.typography.headlineSmall)
                }
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Rounded.Close, contentDescription = "Chiudi")
                }
            }

            ToroProgressLine(isWorking)

            Column(
                modifier = Modifier
                    .weight(1f, fill = false)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (alert.projectSlugs.isNotEmpty()) {
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        items(alert.projectSlugs.size) { idx ->
                            val slug = alert.projectSlugs[idx]
                            AssistChip(
                                onClick = { onOpenProject(slug) },
                                label = { Text("Progetto · $slug") },
                                leadingIcon = { Icon(Icons.Rounded.FolderOpen, null, Modifier.size(16.dp)) },
                            )
                        }
                    }
                }

                if (alert.summary.isNotBlank()) {
                    Text(alert.summary, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                }

                // Original messages in conversation
                ToroCard(contentPadding = PaddingValues(14.dp)) {
                    ToroCaption("Messaggi in attesa")
                    Spacer(Modifier.height(8.dp))
                    alert.messages.forEachIndexed { idx, msg ->
                        if (idx > 0) HorizontalDivider(Modifier.padding(vertical = 8.dp), color = ext.subtleBorder)
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                msg.senderName ?: alert.displayWho,
                                style = MaterialTheme.typography.labelLarge,
                                color = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.weight(1f),
                            )
                            Text(formatTimestampCompact(msg.sentAt), style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        Spacer(Modifier.height(4.dp))
                        Text(msg.content, style = MaterialTheme.typography.bodyMedium)
                    }
                }

                if (!alert.context.isNullOrBlank()) {
                    ToroCard(
                        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
                        contentPadding = PaddingValues(14.dp),
                    ) {
                        ToroCaption("Contesto della conversazione")
                        Spacer(Modifier.height(6.dp))
                        Text(alert.context, style = MaterialTheme.typography.bodyMedium)
                    }
                }

                // Snooze & Action chips
                Text("Azioni rapide", style = MaterialTheme.typography.titleSmall)
                val tomorrow9 = remember {
                    ZonedDateTime.now().toLocalDate().plusDays(1).atTime(9, 0)
                        .atZone(ZonedDateTime.now().zone).toInstant()
                }
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (alert.snoozedUntil != null) {
                        FilledTonalButton(onClick = onUnsnooze, enabled = !isWorking, shape = RoundedCornerShape(14.dp)) {
                            Icon(Icons.Rounded.NotificationsActive, null, Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Riporta in evidenza")
                        }
                    } else {
                        AssistChip(onClick = { onSnooze(15, null) }, label = { Text("+15 min") }, enabled = !isWorking)
                        AssistChip(onClick = { onSnooze(120, null) }, label = { Text("+2 h") }, enabled = !isWorking)
                        AssistChip(onClick = { onSnooze(null, tomorrow9) }, label = { Text("Domani 09:00") }, enabled = !isWorking)
                    }
                    AssistChip(
                        onClick = { haptics.confirm(); onMoveToReminder() },
                        label = { Text("Sposta in Promemoria") },
                        leadingIcon = { Icon(Icons.Rounded.BookmarkAdd, null, Modifier.size(16.dp)) },
                        enabled = !isWorking,
                    )
                    AssistChip(
                        onClick = { haptics.confirm(); onMarkDone() },
                        label = { Text("Segna gestito") },
                        leadingIcon = { Icon(Icons.Rounded.Done, null, Modifier.size(16.dp)) },
                        enabled = !isWorking,
                    )
                }

                // Explicit distinction between Mute (reversible, keeps history) vs Exclude (deletes stored history)
                HorizontalDivider(color = ext.subtleBorder)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                    OutlinedButton(
                        onClick = { haptics.tick(); onMute(null) },
                        enabled = !isWorking,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.weight(1f),
                    ) {
                        Icon(Icons.Rounded.NotificationsOff, null, Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Silenzia avvisi")
                    }
                    OutlinedButton(
                        onClick = { confirmExclude = true },
                        enabled = !isWorking,
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.45f)),
                        modifier = Modifier.weight(1f),
                    ) {
                        Icon(Icons.Rounded.Block, null, Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Escludi chat")
                    }
                }
                Text(
                    "Silenziare spegne solo gli avvisi e conserva lo storico. Escludere elimina tutti i messaggi salvati e ferma il monitoraggio.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            // Thumb-zone Reply & AI Draft composer
            Surface(
                color = MaterialTheme.colorScheme.surfaceContainerLow,
                border = BorderStroke(1.dp, ext.subtleBorder),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Bottom) {
                        OutlinedTextField(
                            value = replyText,
                            onValueChange = { replyText = it },
                            placeholder = { Text("Scrivi una bozza di risposta…") },
                            maxLines = 4,
                            enabled = !isWorking,
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier.weight(1f),
                        )
                        if (replyText.isNotBlank()) {
                            FilledIconButton(
                                onClick = {
                                    haptics.confirm()
                                    onManualReply(replyText)
                                },
                                enabled = !isWorking,
                                modifier = Modifier.size(48.dp),
                            ) {
                                Icon(Icons.AutoMirrored.Rounded.Send, contentDescription = "Prepara bozza di risposta")
                            }
                        } else {
                            Button(
                                onClick = {
                                    haptics.tap()
                                    onDraft()
                                },
                                enabled = !isWorking,
                                shape = RoundedCornerShape(14.dp),
                                modifier = Modifier.heightIn(min = 48.dp),
                            ) {
                                Icon(Icons.Rounded.AutoAwesome, null, Modifier.size(17.dp))
                                Spacer(Modifier.width(6.dp))
                                Text(if (alert.draftActionId != null) "Apri bozza" else "Bozza AI")
                            }
                        }
                    }
                    AskChatgptButton(
                        onClick = { haptics.tap(); onAskChatgpt() },
                        enabled = !isWorking,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
    }

    if (confirmExclude) {
        AlertDialog(
            onDismissRequest = { confirmExclude = false },
            icon = { Icon(Icons.Rounded.WarningAmber, null, tint = MaterialTheme.colorScheme.error) },
            title = { Text("Escludere ${alert.title}?") },
            text = {
                Text(
                    "Toro eliminerà definitivamente i messaggi e il contesto salvati localmente per questa chat e disattiverà l'auto-triage collegato ai progetti. Se vuoi solo non ricevere avvisi, usa “Silenzia avvisi”."
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmExclude = false
                        haptics.reject()
                        onExclude()
                    },
                ) {
                    Text("Escludi ed elimina storico", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmExclude = false }) { Text("Annulla") }
            },
        )
    }
}
