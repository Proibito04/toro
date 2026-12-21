package it.toro.app.feature.projects

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import it.toro.app.core.theme.ToroMonoBody
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.CodexSessionDetail
import it.toro.app.data.formatElapsed
import it.toro.app.renderChatText

@Composable
fun CodexSessionScreen(
    sessionId: String,
    detail: CodexSessionDetail?,
    isWorking: Boolean,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onContinue: (String) -> Unit,
    onStopTurn: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    BackHandler { onBack() }
    val clipboard = LocalClipboardManager.current
    val haptics = rememberToroHaptics()
    val ext = ToroThemeTokens.colors
    var followUp by rememberSaveable(sessionId) { mutableStateOf("") }
    var copiedResume by remember { mutableStateOf(false) }

    Column(modifier.fillMaxSize().statusBarsPadding().dockOrKeyboardPadding(0.dp)) {
        ToroBackHeader(
            title = detail?.session?.title ?: "Sessione Codex",
            onBack = onBack,
            working = detail == null || isWorking || detail.session.isRunning,
            subtitle = {
                Text(
                    listOfNotNull(detail?.projectSlug, sessionId).joinToString(" · "),
                    style = ToroMonoLabel,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            },
        ) {
            IconButton(onClick = onRefresh, modifier = Modifier.size(48.dp)) {
                Icon(Icons.Rounded.Refresh, "Aggiorna sessione")
            }
        }

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (detail == null) item(key = "firstLoad") { ToroSkeleton(rows = 3) }
            detail?.let { d ->
                item(key = "meta") {
                    ToroCard(contentPadding = PaddingValues(14.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            LivePulseDot(
                                color = if (d.session.isRunning) ext.accent else ext.success,
                                pulsing = d.session.isRunning,
                            )
                            Text(
                                if (d.session.isRunning) "In esecuzione…" else "Stato: ${d.session.status}",
                                style = MaterialTheme.typography.titleSmall,
                                modifier = Modifier.weight(1f),
                            )
                            if (d.session.isRunning && !d.turnId.isNullOrBlank()) {
                                OutlinedButton(
                                    onClick = { haptics.reject(); onStopTurn(d.turnId) },
                                    enabled = !isWorking,
                                    colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                                    shape = RoundedCornerShape(12.dp),
                                ) {
                                    Icon(Icons.Rounded.Stop, null, Modifier.size(16.dp))
                                    Spacer(Modifier.width(4.dp))
                                    Text("Interrompi turno")
                                }
                            }
                        }
                        d.session.codexThreadId?.let { tid ->
                            val cmd = "cd ${d.session.worktreePath ?: d.session.cwd} && codex resume $tid"
                            Spacer(Modifier.height(10.dp))
                            Surface(
                                onClick = {
                                    clipboard.setText(AnnotatedString(cmd))
                                    copiedResume = true
                                    haptics.tick()
                                },
                                shape = RoundedCornerShape(12.dp),
                                color = ext.codeSurface,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Row(Modifier.padding(10.dp), verticalAlignment = Alignment.CenterVertically) {
                                    Text(cmd, style = ToroMonoBody, modifier = Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis)
                                    Spacer(Modifier.width(8.dp))
                                    Icon(
                                        if (copiedResume) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                                        contentDescription = "Copia comando resume",
                                        modifier = Modifier.size(16.dp),
                                    )
                                }
                            }
                        }
                    }
                }

                items(d.turns, key = { it.id }) { turn ->
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        // User prompt card
                        Surface(
                            shape = RoundedCornerShape(18.dp, 6.dp, 18.dp, 18.dp),
                            color = ext.bubbleMine,
                            contentColor = ext.onBubbleMine,
                            modifier = Modifier.fillMaxWidth().padding(start = 24.dp),
                        ) {
                            SelectionContainer {
                                Column(Modifier.padding(14.dp)) {
                                    ToroCaption("Tu", color = ext.onBubbleMine.copy(alpha = 0.8f))
                                    Spacer(Modifier.height(4.dp))
                                    Text(turn.prompt, style = MaterialTheme.typography.bodyLarge)
                                }
                            }
                        }

                        // Codex response card
                        ToroCard(contentPadding = PaddingValues(14.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                ToroCaption("Codex", color = MaterialTheme.colorScheme.onSurface)
                                ToroCaption(turn.status)
                                turn.durationMs?.let { dur ->
                                    Text("· ${formatElapsed(dur)}", style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            }
                            Spacer(Modifier.height(6.dp))
                            if (turn.status == "inProgress" && turn.responseText.isBlank()) {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    CuteThinkingDots()
                                    Text("Codex sta lavorando…", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            } else {
                                SelectionContainer {
                                    Text(renderChatText(turn.responseText.ifBlank { "(nessun output)" }), style = MaterialTheme.typography.bodyLarge)
                                }
                            }
                            if (!turn.gitDiffStat.isNullOrBlank()) {
                                Spacer(Modifier.height(10.dp))
                                Surface(
                                    shape = RoundedCornerShape(12.dp),
                                    color = ext.codeSurface,
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Text(turn.gitDiffStat, style = ToroMonoBody, modifier = Modifier.padding(10.dp))
                                }
                            }
                        }
                    }
                }
            }
        }

        val running = detail?.session?.isRunning == true
        HorizontalDivider(color = ext.subtleBorder)
        ToroComposer(
            value = followUp,
            onValueChange = { followUp = it },
            placeholder = if (running) "Codex sta lavorando…" else "Continua questa sessione…",
            actionIcon = Icons.AutoMirrored.Rounded.Send,
            actionLabel = "Invia follow-up a Codex",
            actionEnabled = !isWorking && !running && followUp.isNotBlank(),
            onAction = {
                haptics.confirm()
                val text = followUp.trim()
                followUp = ""
                onContinue(text)
            },
            maxLines = 4,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
        )
    }
}
