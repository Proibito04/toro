package it.toro.app.feature.today

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import it.toro.app.core.chatgpt.AskChatgptButton
import it.toro.app.core.theme.ToroMonoBody
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroMotion
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.*

@Composable
fun DecisionDetailSheet(
    decision: DecisionItem,
    isWorking: Boolean,
    onDismiss: () -> Unit,
    onSaveEdit: (text: String?, dueAt: String?, clearDue: Boolean) -> Unit,
    onRestyle: () -> Unit,
    onAskChatgpt: (editedText: String?) -> Unit,
    onApprove: (text: String?, dueAt: String?, clearDue: Boolean) -> Unit,
    onReject: () -> Unit,
    onOpenSession: (String) -> Unit,
    onOpenRelatedDecision: (String) -> Unit,
    onRefresh: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val haptics = rememberToroHaptics()
    val ext = ToroThemeTokens.colors

    var draftText by rememberSaveable(decision.id, decision.version) {
        mutableStateOf(if (decision.isEditableText) decision.text.orEmpty() else "")
    }
    var showingOriginal by rememberSaveable(decision.id, decision.version) { mutableStateOf(false) }
    var showContext by rememberSaveable(decision.id) { mutableStateOf(false) }

    val displayedText = if (showingOriginal && !decision.originalText.isNullOrBlank()) {
        decision.originalText
    } else {
        draftText
    }
    val hasDiffOriginal = !decision.originalText.isNullOrBlank() &&
        decision.originalText.trim() != (decision.text ?: "").trim()
    val hasTextEdit = decision.isEditableText && draftText.trim() != (decision.text ?: "").trim()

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
            // Top bar
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (decision.isUrgent) PriorityPill("Urgente", urgent = true)
                        ChannelBadge(decision.channel ?: if (decision.isCodex) "Codex" else decision.typeLabel)
                        decision.projectSlug?.let { slug ->
                            Surface(shape = RoundedCornerShape(8.dp), color = MaterialTheme.colorScheme.primaryContainer) {
                                Text(
                                    slug,
                                    style = ToroMonoLabel,
                                    color = MaterialTheme.colorScheme.onPrimaryContainer,
                                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
                                )
                            }
                        }
                    }
                    Spacer(Modifier.height(6.dp))
                    Text(decision.typeLabel, style = MaterialTheme.typography.headlineSmall)
                }
                IconButton(onClick = onRefresh, enabled = !isWorking) {
                    Icon(Icons.Rounded.Refresh, contentDescription = "Aggiorna proposta")
                }
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Rounded.Close, contentDescription = "Chiudi")
                }
            }

            ToroProgressLine(isWorking)

            // Scrollable body
            Column(
                modifier = Modifier
                    .weight(1f, fill = false)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // Status pill when already resolved (executed/failed/rejected/expired)
                if (!decision.isPending) {
                    val (bg, fg, label) = when (decision.status) {
                        "executed" -> Triple(ext.successContainer, ext.success, if (decision.isCodex) "Codex avviato" else decision.executionLabel)
                        "approved" -> Triple(ext.accentContainer, ext.onAccentContainer, "Conferma registrata · verifica esito")
                        "failed" -> Triple(MaterialTheme.colorScheme.errorContainer, MaterialTheme.colorScheme.onErrorContainer, "Esito negativo o incerto · controlla prima di riprovare")
                        "expired" -> Triple(MaterialTheme.colorScheme.surfaceContainerHigh, MaterialTheme.colorScheme.onSurfaceVariant, "Proposta scaduta")
                        else -> Triple(MaterialTheme.colorScheme.surfaceContainerHigh, MaterialTheme.colorScheme.onSurfaceVariant, "Proposta scartata")
                    }
                    Surface(shape = RoundedCornerShape(14.dp), color = bg, modifier = Modifier.fillMaxWidth()) {
                        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Icon(
                                if (decision.status == "executed") Icons.Rounded.CheckCircle else Icons.Rounded.Info,
                                null,
                                tint = fg,
                            )
                            Text(label, style = MaterialTheme.typography.titleSmall, color = fg)
                        }
                    }
                }

                // Codex session + Ack / Final reply handoff actions (Hero Flow!)
                if (decision.sessionId != null || decision.ackActionId != null || decision.replyActionId != null) {
                    ToroCard(
                        containerColor = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.5f),
                        contentPadding = PaddingValues(14.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        ToroCaption("Avanzamento lavoro")
                        Spacer(Modifier.height(8.dp))
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            decision.sessionId?.let { sid ->
                                Button(
                                    onClick = { onOpenSession(sid) },
                                    shape = RoundedCornerShape(14.dp),
                                ) {
                                    Icon(Icons.Rounded.Terminal, null, Modifier.size(17.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Text("Segui sessione $sid")
                                }
                            }
                            decision.ackActionId?.let { ackId ->
                                FilledTonalButton(
                                    onClick = { onOpenRelatedDecision(ackId) },
                                    shape = RoundedCornerShape(14.dp),
                                ) {
                                    Icon(Icons.Rounded.Quickreply, null, Modifier.size(17.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Text("Primo riscontro")
                                }
                            }
                            decision.replyActionId?.let { replyId ->
                                Button(
                                    onClick = { onOpenRelatedDecision(replyId) },
                                    shape = RoundedCornerShape(14.dp),
                                ) {
                                    Icon(Icons.Rounded.MarkChatRead, null, Modifier.size(17.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Text("Risposta finale")
                                }
                            }
                        }
                    }
                }

                // Origin summary & reason
                if (decision.sender != null || decision.summary != null || decision.reason != null) {
                    ToroCard(contentPadding = PaddingValues(14.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                listOfNotNull(decision.sender, decision.chatTitle).distinct().joinToString(" · ").ifEmpty { "Origine" },
                                style = MaterialTheme.typography.titleSmall,
                                modifier = Modifier.weight(1f),
                            )
                            val wait = formatRelativeWait(decision.sentAt ?: decision.createdAt)
                            if (wait.isNotEmpty()) {
                                Text(wait, style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                        decision.summary?.let {
                            Spacer(Modifier.height(4.dp))
                            Text(it, style = MaterialTheme.typography.bodyMedium)
                        }
                        decision.reason?.let {
                            Spacer(Modifier.height(4.dp))
                            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        decision.originalMessage?.let { orig ->
                            Spacer(Modifier.height(10.dp))
                            OriginalMessage(decision.id, orig)
                        }
                        if (!decision.context.isNullOrBlank()) {
                            Spacer(Modifier.height(6.dp))
                            TextButton(
                                onClick = { showContext = !showContext },
                                contentPadding = PaddingValues(horizontal = 4.dp),
                            ) {
                                val context = if (decision.actionType == "send_email") "contesto" else "contesto chat"
                                Text(if (showContext) "Nascondi $context" else "Mostra $context")
                                Icon(
                                    if (showContext) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                                    null,
                                    Modifier.size(18.dp),
                                )
                            }
                            AnimatedVisibility(visible = showContext) {
                                Text(
                                    decision.context,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(top = 4.dp),
                                )
                            }
                        }
                    }
                }

                // Outgoing delivery envelope (Recipient, Account, Subject, Attachments)
                if (decision.recipient != null || decision.subject != null || decision.attachments.isNotEmpty()) {
                    ToroCard(contentPadding = PaddingValues(14.dp)) {
                        ToroCaption("Destinazione e allegati")
                        Spacer(Modifier.height(8.dp))
                        decision.accountSlug?.let {
                            EnvelopeRow("Account", it)
                        }
                        decision.recipient?.let {
                            EnvelopeRow("Destinatario", it)
                        }
                        decision.subject?.let {
                            EnvelopeRow("Oggetto", it)
                        }
                        if (decision.attachments.isNotEmpty()) {
                            Spacer(Modifier.height(6.dp))
                            decision.attachments.forEach { ReviewAttachment(it) }
                        }
                    }
                }

                // The title below is all he can edit, but not all that he approves
                decision.reminderPreview?.let {
                    ToroCard(contentPadding = PaddingValues(14.dp), modifier = Modifier.fillMaxWidth().testTag("reminderPreview")) {
                        ToroCaption("Promemoria proposto")
                        Spacer(Modifier.height(4.dp))
                        Text(it, style = MaterialTheme.typography.bodyLarge)
                    }
                }

                // Editable prompt / reply / email / reminder body
                if (decision.isEditableText) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                when {
                                    decision.isCodex -> "Prompt per Codex"
                                    decision.actionType == "send_email" -> "Corpo email"
                                    decision.isOutgoing -> "Testo da inviare"
                                    else -> "Titolo promemoria"
                                },
                                style = MaterialTheme.typography.titleSmall,
                                modifier = Modifier.weight(1f),
                            )
                            if (decision.isPending && decision.canRestyle) {
                                TextButton(
                                    onClick = {
                                        haptics.tick()
                                        showingOriginal = false
                                        onRestyle()
                                    },
                                    enabled = !isWorking,
                                ) {
                                    Icon(Icons.Rounded.AutoFixHigh, null, Modifier.size(16.dp))
                                    Spacer(Modifier.width(4.dp))
                                    Text("Riscrivi stile")
                                }
                            }
                            if (hasDiffOriginal) {
                                TextButton(
                                    onClick = {
                                        haptics.tick()
                                        showingOriginal = !showingOriginal
                                    },
                                ) {
                                    Text(if (showingOriginal) "Personalizzato" else "Originale")
                                }
                            }
                        }

                        AnimatedContent(
                            targetState = showingOriginal,
                            transitionSpec = { fadeIn(ToroMotion.fastTween(160)) togetherWith fadeOut(ToroMotion.fastTween(120)) },
                            label = "draftOriginalSwitch",
                        ) { isOrig ->
                            OutlinedTextField(
                                value = if (isOrig) decision.originalText.orEmpty() else draftText,
                                onValueChange = { if (!isOrig) draftText = it },
                                readOnly = !decision.isPending || isOrig || isWorking,
                                minLines = 3,
                                maxLines = 10,
                                textStyle = if (decision.isCodex) ToroMonoBody else MaterialTheme.typography.bodyLarge,
                                shape = RoundedCornerShape(14.dp),
                                modifier = Modifier.fillMaxWidth().testTag("decisionTextInput"),
                            )
                        }
                    }
                } else {
                    ToroCard(contentPadding = PaddingValues(14.dp)) {
                        if (decision.locked) {
                            ToroCaption("Automazione · contenuto non modificabile")
                            if (decision.isPending && !decision.canApprove) {
                                Text("Dati incompleti. Aggiorna la proposta.", color = MaterialTheme.colorScheme.error)
                            }
                        }
                        Text(if (decision.locked) decision.text ?: decision.previewText else decision.previewText,
                            style = MaterialTheme.typography.bodyLarge)
                    }
                }
            }

            // Sticky thumb-zone action bar for pending decisions
            if (decision.isPending) {
                Surface(
                    color = MaterialTheme.colorScheme.surfaceContainerLow,
                    border = BorderStroke(1.dp, ext.subtleBorder),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.padding(horizontal = 20.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (decision.isOutgoing && !decision.locked) {
                            AskChatgptButton(
                                onClick = {
                                    haptics.tap()
                                    onAskChatgpt(if (hasTextEdit) draftText else null)
                                },
                                enabled = !isWorking,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                            OutlinedButton(
                                onClick = {
                                    haptics.reject()
                                    onReject()
                                },
                                enabled = !isWorking,
                                shape = RoundedCornerShape(14.dp),
                                modifier = Modifier.heightIn(min = 50.dp),
                            ) {
                                Text("Scarta")
                            }
                            if (hasTextEdit) {
                                FilledTonalButton(
                                    onClick = {
                                        haptics.tick()
                                        onSaveEdit(draftText.trim(), decision.dueAt, false)
                                    },
                                    enabled = !isWorking && draftText.isNotBlank(),
                                    shape = RoundedCornerShape(14.dp),
                                    modifier = Modifier.heightIn(min = 50.dp),
                                ) {
                                    Text("Salva")
                                }
                            }
                            Button(
                                onClick = {
                                    haptics.confirm()
                                    onApprove(
                                        if (decision.isEditableText) displayedText.trim() else null,
                                        decision.dueAt,
                                        false,
                                    )
                                },
                                enabled = !isWorking && decision.canApprove && (!decision.isEditableText || displayedText.isNotBlank()),
                                shape = RoundedCornerShape(14.dp),
                                modifier = Modifier.weight(1f).heightIn(min = 50.dp).testTag("decisionApproveButton"),
                            ) {
                                Icon(
                                    when {
                                        decision.isCodex -> Icons.Rounded.PlayArrow
                                        decision.isOutgoing && !decision.authorizesStep -> Icons.AutoMirrored.Rounded.Send
                                        else -> Icons.Rounded.Check
                                    },
                                    null,
                                    Modifier.size(19.dp),
                                )
                                Spacer(Modifier.width(6.dp))
                                Text(
                                    when {
                                        decision.isCodex -> "Avvia Codex"
                                        decision.authorizesStep -> "Autorizza passaggio"
                                        decision.isOutgoing -> "Conferma e invia"
                                        else -> "Conferma"
                                    }
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

private const val FOLDED_LINES = 5

/** Long enough that it would push the text he is about to send below the button that sends it */
internal fun isLongMessage(text: String): Boolean = text.length > 320 || text.lineSequence().count() > 7

/** The message he is answering. An email is folded to its first lines, a chat message is shown whole. */
@Composable
private fun OriginalMessage(decisionId: String, text: String) {
    val long = remember(text) { isLongMessage(text) }
    var expanded by rememberSaveable(decisionId) { mutableStateOf(false) }
    val folded = long && !expanded
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(start = 12.dp, end = 12.dp, top = 12.dp, bottom = if (long) 0.dp else 12.dp)) {
            Text(
                // Folded, the empty lines would take the place of the words
                if (folded) remember(text) { text.replace(Regex("\\n\\s*\\n"), "\n") } else text,
                style = MaterialTheme.typography.bodyMedium,
                maxLines = if (folded) FOLDED_LINES else Int.MAX_VALUE,
                overflow = TextOverflow.Ellipsis,
            )
            if (long) TextButton(onClick = { expanded = !expanded }, contentPadding = PaddingValues(horizontal = 0.dp)) {
                Text(if (expanded) "Riduci messaggio" else "Mostra tutto il messaggio")
            }
        }
    }
}

@Composable
private fun EnvelopeRow(label: String, value: String) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            label,
            style = ToroMonoLabel,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.width(96.dp),
        )
        Text(
            value,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Medium,
            modifier = Modifier.weight(1f),
        )
    }
}
