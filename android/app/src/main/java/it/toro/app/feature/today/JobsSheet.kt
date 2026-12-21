package it.toro.app.feature.today

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.*
import kotlinx.coroutines.delay

@Composable
fun JobsSheet(
    jobs: JobsSnapshot,
    busy: Boolean,
    onDismiss: () -> Unit,
    onRefresh: () -> Unit,
    onCancelJob: (String) -> Unit,
    onOpenSession: (String) -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val ext = ToroThemeTokens.colors
    var nowMs by remember { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(jobs.active.isNotEmpty()) {
        while (jobs.active.isNotEmpty()) {
            delay(1000)
            nowMs = System.currentTimeMillis()
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = MaterialTheme.colorScheme.background,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
    ) {
        ToroSheetStatusBarSync()
        Column(Modifier.fillMaxWidth().navigationBarsPadding()) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Attività e Job", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.weight(1f))
                IconButton(onClick = onRefresh) { Icon(Icons.Rounded.Refresh, "Aggiorna") }
                IconButton(onClick = onDismiss) { Icon(Icons.Rounded.Close, "Chiudi") }
            }

            LazyColumn(
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.heightIn(max = 560.dp),
            ) {
                if (jobs.active.isEmpty() && jobs.pendingTriageWindows.isEmpty()) {
                    item {
                        ToroEmptyState(
                            title = "Nessun job attivo",
                            subtitle = "Quando Toro elabora una richiesta, esegue Codex o sincronizza le email lo vedrai qui in tempo reale.",
                            icon = Icons.Rounded.CheckCircleOutline,
                        )
                    }
                }

                if (jobs.active.isNotEmpty()) {
                    item { Text("IN ESECUZIONE (${jobs.active.size})", style = ToroMonoLabel, color = ext.brass) }
                    items(jobs.active, key = { it.id }) { job ->
                        ToroCard(borderColor = ext.brass.copy(alpha = 0.55f)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                CuteThinkingDots(color = ext.brass)
                                Column(Modifier.weight(1f)) {
                                    Text(job.title, style = MaterialTheme.typography.titleSmall)
                                    Text(
                                        "${job.id} · ${formatElapsed(nowMs - job.startedAt)}",
                                        style = ToroMonoLabel,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                if (job.canCancel) {
                                    TextButton(onClick = { onCancelJob(job.id) }, enabled = !busy) {
                                        Text("Ferma", color = MaterialTheme.colorScheme.error)
                                    }
                                }
                            }
                            Spacer(Modifier.height(6.dp))
                            Text(job.phase, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.primary)
                            if (job.steps.isNotEmpty()) {
                                Spacer(Modifier.height(8.dp))
                                job.steps.forEach { step ->
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        modifier = Modifier.padding(vertical = 2.dp),
                                    ) {
                                        Icon(
                                            when (step.status) {
                                                "done" -> Icons.Rounded.CheckCircle
                                                "failed" -> Icons.Rounded.Cancel
                                                else -> Icons.Rounded.RadioButtonChecked
                                            },
                                            null,
                                            tint = when (step.status) {
                                                "done" -> ext.success
                                                "failed" -> MaterialTheme.colorScheme.error
                                                else -> ext.brass
                                            },
                                            modifier = Modifier.size(15.dp),
                                        )
                                        Text(
                                            listOfNotNull(step.label, step.detail).joinToString(" — "),
                                            style = MaterialTheme.typography.bodySmall,
                                        )
                                    }
                                }
                            }
                            job.sessionId?.let { sid ->
                                Spacer(Modifier.height(8.dp))
                                TextButton(onClick = { onOpenSession(sid) }) {
                                    Text("Apri sessione Codex")
                                }
                            }
                        }
                    }
                }

                if (jobs.pendingTriageWindows.isNotEmpty()) {
                    item { Text("FINESTRE TRIAGE IN ATTESA", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary) }
                    items(jobs.pendingTriageWindows) { win ->
                        ToroCard(contentPadding = PaddingValues(14.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Column(Modifier.weight(1f)) {
                                    Text("${win.projectSlug} · ${win.chatTitle}", style = MaterialTheme.typography.titleSmall)
                                    Text(
                                        "${win.messageCount} messaggi in coda",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                win.platform?.let { ChannelBadge(it) }
                            }
                        }
                    }
                }

                if (jobs.recent.isNotEmpty()) {
                    item { Text("RECENTI", style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                    items(jobs.recent, key = { "rec-${it.id}" }) { job ->
                        ToroCard(contentPadding = PaddingValues(14.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                Icon(
                                    when (job.status) {
                                        "completed" -> Icons.Rounded.CheckCircle
                                        "cancelled" -> Icons.Rounded.StopCircle
                                        else -> Icons.Rounded.Error
                                    },
                                    null,
                                    tint = when (job.status) {
                                        "completed" -> ext.success
                                        "cancelled" -> MaterialTheme.colorScheme.onSurfaceVariant
                                        else -> MaterialTheme.colorScheme.error
                                    },
                                    modifier = Modifier.size(18.dp),
                                )
                                Column(Modifier.weight(1f)) {
                                    Text(job.title, style = MaterialTheme.typography.titleSmall)
                                    val sub = job.summary ?: job.error ?: job.status
                                    Text(sub, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                                job.sessionId?.let { sid ->
                                    TextButton(onClick = { onOpenSession(sid) }) { Text("Sessione") }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
