package it.toro.app.feature.projects

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.*
import it.toro.app.renderChatText

/** One T3 thread: what was asked, what the agent answered, and what it is waiting for */
@Composable
internal fun T3ThreadScreen(
    threadId: String,
    detail: T3ThreadDetail?,
    isWorking: Boolean,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onSend: (text: String, onSent: () -> Unit) -> Unit,
    onAnswer: (requestId: String, answers: Map<String, String>) -> Unit,
    onStop: () -> Unit,
    modifier: Modifier = Modifier,
) {
    BackHandler { onBack() }
    val haptics = rememberToroHaptics()
    val ext = ToroThemeTokens.colors
    var followUp by rememberSaveable(threadId) { mutableStateOf("") }
    val phase = detail?.thread?.phase
    val list = rememberLazyListState()

    // Open on the result, not on the first request
    var positioned by rememberSaveable(threadId) { mutableStateOf(false) }
    LaunchedEffect(detail != null) {
        if (detail != null && !positioned) {
            positioned = true
            val question = if (detail.thread.phase == WorkPhase.NeedsAnswer) 1 else 0
            val lastMessage = detail.messages.size + if (detail.hasEarlier) 1 else 0 // the status comes first
            list.scrollToItem(lastMessage + question)
        }
    }

    Column(modifier.fillMaxSize().statusBarsPadding().dockOrKeyboardPadding(0.dp)) {
        ToroBackHeader(
            title = detail?.thread?.title ?: "Lavoro T3",
            onBack = onBack,
            working = detail == null || isWorking || phase == WorkPhase.Active,
            subtitle = {
                Text(
                    listOfNotNull(
                        t3AgentLabel(detail?.thread?.provider.orEmpty()),
                        detail?.thread?.projectName ?: detail?.thread?.projectSlug,
                    ).joinToString(" · "),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            },
        ) {
            IconButton(onClick = onRefresh, modifier = Modifier.size(48.dp)) {
                Icon(Icons.Rounded.Refresh, "Aggiorna lavoro")
            }
        }

        LazyColumn(
            state = list,
            modifier = Modifier.weight(1f).fillMaxWidth().testTag("t3Messages"),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (detail == null) item(key = "firstLoad") { ToroSkeleton(rows = 3) }
            detail?.let { d ->
                item(key = "status") {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        WorkMark(d.thread.phase)
                        Column(Modifier.weight(1f)) {
                            Text(
                                t3StatusLabel(d.thread.status, d.thread.waitingForInput),
                                style = MaterialTheme.typography.titleSmall,
                            )
                            d.branch?.let {
                                Text(it, style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                        if (d.thread.phase.isOpen) {
                            OutlinedButton(
                                onClick = { haptics.reject(); onStop() },
                                enabled = !isWorking,
                                colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                                modifier = Modifier.heightIn(min = 48.dp),
                            ) { Text("Interrompi") }
                        }
                    }
                }
                if (d.hasEarlier) item(key = "earlier") {
                    ToroCaption("I messaggi precedenti sono in T3.")
                }
                items(d.messages, key = { "m-${it.position}" }) { message -> T3MessageCard(message) }
                if (d.thread.phase == WorkPhase.NeedsAnswer) {
                    if (d.requests.isEmpty()) item(key = "permission") {
                        ToroCard(borderColor = ext.filetto) {
                            Text(
                                "Aspetta un permesso che Toro non può dare: rispondi in T3.",
                                style = MaterialTheme.typography.bodyMedium,
                            )
                        }
                    }
                    items(d.requests, key = { "q-${it.requestId}" }) { request ->
                        T3QuestionCard(request, enabled = !isWorking) { onAnswer(request.requestId, it) }
                    }
                }
            }
        }

        HorizontalDivider(color = ext.subtleBorder)
        val waiting = phase == WorkPhase.NeedsAnswer
        ToroComposer(
            value = followUp,
            onValueChange = { followUp = it },
            placeholder = if (waiting) "Rispondi prima alla domanda" else "Continua questo lavoro…",
            actionIcon = Icons.AutoMirrored.Rounded.Send,
            actionLabel = "Invia a T3",
            actionEnabled = detail != null && !isWorking && !waiting && followUp.isNotBlank(),
            onAction = {
                haptics.confirm()
                onSend(followUp) { followUp = "" }
            },
            enabled = !waiting,
            maxLines = 4,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
        )
    }
}

@Composable
private fun T3MessageCard(message: T3Message) {
    val ext = ToroThemeTokens.colors
    Surface(
        shape = if (message.isMine) RoundedCornerShape(18.dp, 6.dp, 18.dp, 18.dp) else RoundedCornerShape(16.dp),
        color = if (message.isMine) ext.bubbleMine else ext.cardSurface,
        contentColor = if (message.isMine) ext.onBubbleMine else MaterialTheme.colorScheme.onSurface,
        modifier = Modifier.fillMaxWidth().padding(start = if (message.isMine) 24.dp else 0.dp),
    ) {
        SelectionContainer {
            Column(Modifier.padding(14.dp)) {
                val text = remember(message.text) { renderChatText(message.text) }
                Text(text, style = MaterialTheme.typography.bodyLarge)
                if (message.truncated) {
                    Spacer(Modifier.height(6.dp))
                    Text("Testo accorciato: il resto è in T3.", style = MaterialTheme.typography.bodySmall)
                }
            }
        }
    }
}

/** Every question of a request goes back in one answer: a choice, or his own words */
@Composable
private fun T3QuestionCard(request: T3QuestionRequest, enabled: Boolean, onAnswer: (Map<String, String>) -> Unit) {
    val ext = ToroThemeTokens.colors
    val haptics = rememberToroHaptics()
    val answers = remember(request.requestId) { mutableStateMapOf<String, String>() }
    val isComplete = request.questions.isNotEmpty() && request.questions.all { !answers[it.id].isNullOrBlank() }

    ToroCard(borderColor = ext.filetto) {
        request.questions.forEachIndexed { index, question ->
            if (index > 0) Spacer(Modifier.height(16.dp))
            val answer = answers[question.id].orEmpty()
            Text(question.text, style = MaterialTheme.typography.titleMedium)
            Spacer(Modifier.height(8.dp))
            if (question.options.isNotEmpty()) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    question.options.forEach { option ->
                        FilterChip(
                            selected = answer == option,
                            onClick = { haptics.tick(); answers[question.id] = option },
                            label = { Text(option) },
                        )
                    }
                }
            }
            OutlinedTextField(
                value = if (answer in question.options) "" else answer,
                onValueChange = { answers[question.id] = it },
                label = { Text(if (question.options.isEmpty()) "La tua risposta" else "Oppure scrivi tu") },
                modifier = Modifier.fillMaxWidth(),
            )
        }
        Spacer(Modifier.height(12.dp))
        Button(
            onClick = { haptics.confirm(); onAnswer(answers.mapValues { it.value.trim() }) },
            enabled = enabled && isComplete,
            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        ) { Text("Rispondi") }
    }
}
