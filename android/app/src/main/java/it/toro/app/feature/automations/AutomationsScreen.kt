package it.toro.app.feature.automations

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.selection.selectable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import it.toro.app.core.theme.ToroMonoBody
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.*
import java.util.Locale

@Composable
internal fun AutomationsScreen(
    state: AutomationsState,
    live: Boolean,
    runs: RunsSnapshot,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onSelect: (AutomationItem) -> Unit,
    onChecklist: (String) -> Unit,
    onSupervise: (String) -> Unit,
    onLogin: (String) -> Unit,
    onAct: (RunChecklist, WorkflowControl, String) -> Unit,
) {
    BackHandler(onBack = onBack)
    val title = when {
        state.runId != null -> "Esecuzione"
        state.selected != null -> state.selected.name
        else -> "Automazioni"
    }
    val supervised = remember(runs) { (runs.active + runs.history).associateBy { it.id } }
    Column(
        Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)
            .statusBarsPadding().navigationBarsPadding().imePadding(),
    ) {
        ToroBackHeader(title, onBack, working = state.loading || state.sending != null) {
            IconButton(onClick = onRefresh, enabled = !state.loading && state.sending == null) {
                Icon(Icons.Rounded.Refresh, "Aggiorna")
            }
        }
        // Keep the scroll position through live updates, and reset it when selecting another screen.
        key(state.selected?.id, state.runId) {
            LazyColumn(
                Modifier.fillMaxSize().testTag("automationsList"),
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                val problem = state.problem ?: if (!live) "Aggiornamenti sospesi. Attendi la riconnessione per intervenire." else null
                if (problem != null) item {
                    ToroCard(Modifier.fillMaxWidth(), onClick = onRefresh) {
                        Text(problem, color = MaterialTheme.colorScheme.error)
                        ToroCaption("Tocca per aggiornare")
                    }
                }
                state.notice?.let { notice -> item {
                    Text(notice, color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                } }
                when {
                    state.runId != null -> {
                        val detail = state.checklist
                        if (detail == null) {
                            if (state.loading) item { ToroSkeleton() }
                            return@LazyColumn
                        }
                        val run = detail.run
                        val card = supervised[run.id]
                        val enabled = state.canAct && live
                        val act = { action: WorkflowControl, answer: String -> onAct(detail, action, answer) }
                        item("progress") {
                            Progress(detail, state.selected?.name ?: card?.goal, enabled, onLogin, onSupervise,
                                card?.usesBrowser == true, act)
                        }
                        detail.input?.let { input -> item("input-${input.id}") {
                            InputCard(input, detail.stepLabel(input.stepId), enabled && detail.canAnswer) {
                                act(WorkflowControl.Answer, it)
                            }
                        } }
                        detail.approval?.let { approval -> item("approval-${approval.id}-${approval.version}") {
                            ApprovalCard(approval, detail.stepLabel(approval.stepId), enabled && detail.canDecide) {
                                act(it, "")
                            }
                        } }
                        itemsIndexed(detail.steps, key = { _, step -> "step-" + step.id }) { index, step ->
                            Step(index + 1, step)
                        }
                    }
                    state.selected != null -> {
                        val automation = state.selected
                        item { AutomationCard(automation) }
                        item { ToroCaption("Esecuzioni recenti") }
                        val history = state.history
                        if (history == null && state.loading) item { ToroSkeleton() }
                        if (history?.isEmpty() == true) item { Text("Ancora nessuna esecuzione.") }
                        items(history.orEmpty(), key = { it.id }) { run ->
                            val open: (() -> Unit)? = when {
                                automation.handler == "workflow" -> { { onChecklist(run.id) } }
                                run.id in supervised -> { { onSupervise(run.id) } }
                                else -> null
                            }
                            ToroCard(Modifier.fillMaxWidth().testTag("automationRun-${run.id}"), onClick = open) {
                                Text(run.label, style = MaterialTheme.typography.titleMedium)
                                RunStamp(run)
                                if (open != null) ToroCaption(if (automation.handler == "workflow") "Apri checklist" else "Segui attività")
                            }
                        }
                    }
                    else -> {
                        if (state.items == null && state.loading) item { ToroSkeleton() }
                        if (state.items?.isEmpty() == true) item {
                            ToroEmptyState("Nessuna automazione", "Le automazioni create con Toro compariranno qui.")
                        }
                        items(state.items.orEmpty(), key = { it.id }) { item ->
                            AutomationCard(item) { onSelect(item) }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun AutomationCard(item: AutomationItem, onClick: (() -> Unit)? = null) {
    ToroCard(Modifier.fillMaxWidth().testTag("automation-${item.id}"), onClick = onClick) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(item.name, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
            ToroTag(item.state)
        }
        Text(item.trigger, style = MaterialTheme.typography.bodyMedium)
        val next = formatTimestampCompact(item.nextAt)
        ToroCaption("Revisione ${item.revision}" + if (next.isEmpty()) "" else " · Prossima $next")
    }
}

@Composable
private fun RunStamp(run: AutomationRun) {
    Text(
        listOfNotNull(
            formatTimestampCompact(run.createdAt).ifEmpty { null }, "Revisione ${run.revision}",
            if (run.preview) "Anteprima" else null,
        ).joinToString(" · "),
        style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
private fun Progress(
    detail: RunChecklist,
    name: String?,
    enabled: Boolean,
    onLogin: (String) -> Unit,
    onSupervise: (String) -> Unit,
    hasBrowser: Boolean,
    act: (WorkflowControl, String) -> Unit,
) {
    val run = detail.run
    val total = detail.steps.size
    var confirmCancel by remember(detail) { mutableStateOf(false) }
    ToroCard(Modifier.fillMaxWidth()) {
        Text(name ?: run.automationId, style = MaterialTheme.typography.titleLarge)
        RunStamp(run)
        Spacer(Modifier.height(12.dp))
        Text(
            when {
                detail.canResume -> "In pausa"
                detail.paused -> "Pausa richiesta al termine del passaggio"
                detail.input != null -> "Serve una risposta"
                else -> run.label
            },
            style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
        )
        if (total > 0) {
            Text("${detail.completed} di $total passaggi conclusi", modifier = Modifier.testTag("workflowProgress"))
            LinearProgressIndicator(
                progress = { detail.completed.toFloat() / total }, modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
            )
        }
        if (run.status == "uncertain") {
            Text("Verifica l’esito sul servizio di destinazione prima di procedere.", color = MaterialTheme.colorScheme.error)
        }
        if (run.status == "failed" || (run.status == "review" && !detail.paused && detail.input == null)) {
            run.result?.let { Text(it, style = ToroMonoBody) }
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (run.status == "waiting_for_login") Button(onClick = { onLogin(run.id) }, enabled = enabled) { Text("Accedi") }
            if (detail.canPause || detail.canResume) {
                val action = if (detail.canPause) WorkflowControl.Pause else WorkflowControl.Resume
                FilledTonalButton(
                    onClick = { act(action, "") }, enabled = enabled, modifier = Modifier.testTag("workflow-${action.path}"),
                ) { Text(if (detail.canPause) "Metti in pausa" else "Riprendi") }
            }
            if (hasBrowser) OutlinedButton(onClick = { onSupervise(run.id) }, enabled = enabled) { Text("Supervisione") }
            if (run.active) TextButton(onClick = { confirmCancel = true }, enabled = enabled) { Text("Annulla esecuzione") }
        }
    }
    if (confirmCancel) AlertDialog(
        onDismissRequest = { confirmCancel = false },
        title = { Text("Annullare l’esecuzione?") },
        text = { Text("Toro fermerà i prossimi passaggi. Le azioni già eseguite resteranno valide.") },
        confirmButton = {
            TextButton(onClick = { confirmCancel = false; act(WorkflowControl.Cancel, "") }, enabled = enabled) { Text("Annulla esecuzione") }
        },
        dismissButton = { TextButton(onClick = { confirmCancel = false }) { Text("Indietro") } },
    )
}

@Composable
private fun InputCard(input: WorkflowInput, step: String, enabled: Boolean, onAnswer: (String) -> Unit) {
    // Answers stay in memory, scoped to this question, never in the saved activity bundle.
    var answer by remember(input) { mutableStateOf("") }
    ToroCard(Modifier.fillMaxWidth(), borderColor = ToroThemeTokens.colors.filetto) {
        ToroCaption("Ripresa da $step")
        Text(input.question, style = MaterialTheme.typography.titleMedium)
        Spacer(Modifier.height(8.dp))
        if (input.options.isEmpty()) {
            OutlinedTextField(
                value = answer, onValueChange = { if (it.length <= 4000) answer = it },
                label = { Text("La tua risposta") }, enabled = enabled, maxLines = 6,
                modifier = Modifier.fillMaxWidth().testTag("workflowAnswer"),
            )
        } else input.options.forEach { option ->
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp)
                    .selectable(answer == option, enabled, Role.RadioButton) { answer = option },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                RadioButton(selected = answer == option, onClick = null, enabled = enabled)
                Text(option, modifier = Modifier.padding(start = 8.dp))
            }
        }
        Button(
            onClick = { onAnswer(answer) }, enabled = enabled && input.accepts(answer.trim()),
            modifier = Modifier.fillMaxWidth().testTag("workflowSubmit"),
        ) { Text("Invia risposta") }
    }
}

@Composable
private fun ApprovalCard(approval: WorkflowApproval, step: String, enabled: Boolean, onDecision: (WorkflowControl) -> Unit) {
    ToroCard(Modifier.fillMaxWidth(), borderColor = ToroThemeTokens.colors.filetto) {
        ToroCaption(step)
        Text(if (approval.delivery) "Verifica invio" else "Verifica passaggio", style = MaterialTheme.typography.titleMedium)
        ChannelBadge(approval.channel)
        ToroCaption(if (approval.delivery) "Destinatario" else "Azione")
        Text(approval.recipient, style = ToroMonoBody)
        if (!approval.delivery) Text(approval.previewText)
        approval.text?.takeIf { it.isNotEmpty() }?.let {
            ToroCaption("Messaggio")
            Text(it)
        }
        approval.caption?.let {
            ToroCaption("Didascalia")
            Text(it.ifEmpty { "Nessuna" })
        }
        approval.attachment?.let { ReviewAttachment(it) }
        if (!approval.complete) {
            if (approval.delivery) Text(approval.previewText)
            Text("Dati incompleti. Aggiorna la richiesta prima di approvarla.", color = MaterialTheme.colorScheme.error)
        }
        Button(
            onClick = { onDecision(WorkflowControl.Approve) },
            enabled = enabled && approval.complete, modifier = Modifier.fillMaxWidth().testTag("workflowApprove"),
        ) { Text("Autorizza passaggio") }
        OutlinedButton(
            onClick = { onDecision(WorkflowControl.Reject) },
            enabled = enabled, modifier = Modifier.fillMaxWidth().testTag("workflowReject"),
        ) { Text("Rifiuta") }
    }
}

@Composable
private fun Step(number: Int, step: ChecklistStep) {
    val tone = when (step.status) {
        "succeeded" -> ToroThemeTokens.colors.success
        "failed", "uncertain" -> MaterialTheme.colorScheme.error
        "running", "waiting_for_input", "waiting_for_login", "waiting_for_approval" -> MaterialTheme.colorScheme.primary
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    ToroCard(Modifier.fillMaxWidth().testTag("workflowStep-${step.id}")) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("$number", style = ToroMonoBody, color = tone)
            Text(step.title ?: step.action, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
            if (step.aiUsed) ToroTag("AI")
        }
        if (step.title != null) Text(step.action, style = ToroMonoLabel)
        val time = step.durationMs?.let {
            when {
                it < 1000 -> "$it ms"
                it < 60_000 -> String.format(Locale.ITALY, "%.1f s", it / 1000.0)
                else -> spanLabel(it)
            }
        }
        Text(listOfNotNull(automationStatus(step.status), time).joinToString(" · "), color = tone)
        step.result?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
        step.error?.let { Text(it, style = ToroMonoBody, color = MaterialTheme.colorScheme.error) }
    }
}
