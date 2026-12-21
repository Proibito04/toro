package it.toro.app.feature.projects

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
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

    Column(modifier.fillMaxSize().imePadding()) {
        Row(
            Modifier.fillMaxWidth().statusBarsPadding().padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Indietro") }
            Column(Modifier.weight(1f)) {
                Text(
                    detail?.session?.title ?: "Sessione Codex",
                    style = MaterialTheme.typography.titleLarge,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(detail?.projectSlug ?: "host", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
                    Text("·", style = ToroMonoLabel)
                    Text(sessionId, style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            IconButton(onClick = onRefresh) { Icon(Icons.Rounded.Refresh, "Aggiorna sessione") }
        }

        if (detail == null || isWorking || detail.session.isRunning) {
            LinearProgressIndicator(Modifier.fillMaxWidth())
        }

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            detail?.let { d ->
                item(key = "meta") {
                    ToroCard(contentPadding = PaddingValues(14.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            LivePulseDot(
                                color = if (d.session.isRunning) ext.brass else ext.success,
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
                                    Text("TU", style = ToroMonoLabel, color = ext.onBubbleMine.copy(alpha = 0.72f))
                                    Spacer(Modifier.height(4.dp))
                                    Text(turn.prompt, style = MaterialTheme.typography.bodyLarge)
                                }
                            }
                        }

                        // Codex response card
                        ToroCard(contentPadding = PaddingValues(14.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text("CODEX", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
                                Text(turn.status, style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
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

        // Thumb-zone Follow-up Composer
        Surface(
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            border = BorderStroke(1.dp, ext.subtleBorder),
            modifier = Modifier.fillMaxWidth().navigationBarsPadding(),
        ) {
            Row(
                Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.Bottom,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedTextField(
                    value = followUp,
                    onValueChange = { followUp = it },
                    placeholder = { Text("Continua questa sessione Codex…") },
                    enabled = !isWorking && detail?.session?.isRunning != true,
                    maxLines = 4,
                    shape = RoundedCornerShape(22.dp),
                    modifier = Modifier.weight(1f),
                )
                FilledIconButton(
                    onClick = {
                        val text = followUp.trim()
                        if (text.isNotEmpty()) {
                            haptics.confirm()
                            followUp = ""
                            onContinue(text)
                        }
                    },
                    enabled = !isWorking && followUp.isNotBlank() && detail?.session?.isRunning != true,
                    modifier = Modifier.size(48.dp),
                ) {
                    Icon(Icons.AutoMirrored.Rounded.Send, "Invia follow-up a Codex")
                }
            }
        }
    }
}
