package it.toro.app.feature.runs

import android.graphics.Bitmap
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.SearchOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import it.toro.app.core.network.ConnectionState
import it.toro.app.core.theme.ToroMonoBody
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.*
import it.toro.app.feature.login.RemotePage
import it.toro.app.feature.login.SecureWindow
import it.toro.app.feature.login.WatchForeground
import it.toro.app.feature.login.rememberPage
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.delay

/** One run in full: what Toro does, what it waits for, and his hand on it. */
@Composable
fun RunScreen(model: RunViewModel, onDone: () -> Unit, onSignIn: (String) -> Unit, connectionState: ConnectionState) {
    WatchForeground(model::onForeground, model::onBackground)
    val latest by model.state.collectAsState()
    val state = if (connectionState == ConnectionState.Live) latest else latest.copy(isOffline = true)
    val picture by rememberPage(model.frame)
    val back = { if (state.page != null) model.closePage() else onDone() }
    BackHandler(onBack = back)
    if (state.page != null || state.dashboardUrl != null) SecureWindow()
    RunContent(
        state = state,
        picture = picture,
        onBack = back,
        onAct = { action -> state.run?.let { model.act(action, it.item.revision) } },
        onOpenPage = { model.look(drives = true) },
        onInput = model::send,
        onSignIn = onSignIn,
        onRefresh = model::refresh,
        onShowDashboardLink = model::showDashboardLink,
        onDismissDashboardLink = model::dismissDashboardLink,
    )
}

@Composable
internal fun RunContent(
    state: RunUiState,
    picture: Bitmap?,
    onBack: () -> Unit,
    onAct: (RunAction) -> Unit,
    onOpenPage: () -> Unit,
    onInput: (ViewerInput) -> Unit,
    onSignIn: (String) -> Unit,
    onRefresh: () -> Unit,
    onShowDashboardLink: () -> Unit,
    onDismissDashboardLink: () -> Unit,
) {
    val page = state.page
    val run = state.run
    Column(
        Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding()
            .testTag("runPage"),
    ) {
        ToroBackHeader(
            title = if (page == null) "Attività" else if (page.drives) "Hai il controllo" else "Solo visione",
            onBack = onBack,
            working = state.asking != null || (page != null && page.stage != PageStage.Live) ||
                (page == null && run == null && state.problem == null && !state.isOffline),
            // The picture has no address bar: this one comes from Toro, not from the page
            subtitle = page?.origin?.let { origin ->
                {
                    Text(
                        origin,
                        style = ToroMonoLabel,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.testTag("runOrigin"),
                    )
                }
            },
        ) {
            if (page?.drives == true) {
                TextButton(onClick = { onAct(RunAction.Return) }, enabled = state.asking == null && !state.isOffline) { Text("Restituisci") }
            }
        }
        when {
            page != null -> RemotePage(
                page = picture.takeIf { page.stage == PageStage.Live },
                live = page.stage == PageStage.Live && picture != null,
                description = if (page.drives) "Pagina aperta sul server. La controlli tu." else "Pagina aperta sul server, in sola visione",
                waiting = when (page.stage) {
                    PageStage.Reconnecting -> "Connessione persa. Mi ricollego e intanto non invio niente."
                    else -> "Apro la pagina sul server…"
                },
                onInput = if (page.drives && !state.isOffline && state.asking == null) onInput else null,
            )
            run != null -> Detail(state, run, onAct, onOpenPage, onSignIn, onRefresh, onShowDashboardLink)
            state.problem != null -> ToroEmptyState(
                title = "Attività non disponibile",
                subtitle = state.problem,
                icon = Icons.Rounded.SearchOff,
                actionLabel = "Riprova",
                onAction = onRefresh,
                modifier = Modifier.weight(1f),
            )
            state.isOffline -> ToroEmptyState(
                title = "Toro non risponde",
                subtitle = "Il telefono non raggiunge Toro. L'attività può andare avanti sul server.",
                icon = Icons.Rounded.CloudOff,
                actionLabel = "Riprova",
                onAction = onRefresh,
                modifier = Modifier.weight(1f),
            )
            else -> ToroSkeleton(modifier = Modifier.padding(16.dp))
        }
    }
    state.dashboardUrl?.let { DashboardLinkDialog(it, onDismissDashboardLink) }
}

@Composable
private fun ColumnScope.Detail(
    state: RunUiState,
    run: RunDetail,
    onAct: (RunAction) -> Unit,
    onOpenPage: () -> Unit,
    onSignIn: (String) -> Unit,
    onRefresh: () -> Unit,
    onShowDashboardLink: () -> Unit,
) {
    val item = run.item
    val now by rememberServerTime(run)
    var confirmCancel by remember(item.id, item.revision) { mutableStateOf(false) }
    Column(
        Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        if (state.isOffline) {
            // About this phone only: the worker and the browser have their own lines below
            ToroCard(Modifier.fillMaxWidth().testTag("runOffline"), onClick = onRefresh) {
                Text("Il telefono non raggiunge Toro", style = MaterialTheme.typography.titleSmall)
                Text(
                    "Questo è l'ultimo stato ricevuto. L'attività può andare avanti sul server. Tocca per riprovare.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        state.notice?.let {
            Text(
                it,
                style = MaterialTheme.typography.bodyLarge,
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.testTag("runNotice").semantics { liveRegion = LiveRegionMode.Polite },
            )
        }
        ToroCard(Modifier.fillMaxWidth()) {
            Text(item.goal, style = MaterialTheme.typography.headlineSmall)
            Text(
                item.headline,
                style = MaterialTheme.typography.titleMedium,
                color = item.tone(),
                modifier = Modifier.testTag("runState").semantics { liveRegion = LiveRegionMode.Polite },
            )
            Spacer(Modifier.height(8.dp))
            Text(run.summary, style = MaterialTheme.typography.bodyLarge)
            item.control.label?.takeIf { it != item.stateLabel }?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
            run.advice?.let {
                Spacer(Modifier.height(6.dp))
                Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }

        Actions(item, state, onAct, onOpenPage, onSignIn, onCancel = { confirmCancel = true })

        Facts(
            "Adesso",
            "Passo" to item.step?.label,
            "Pagina" to item.place,
            "Ultimo progresso" to if (item.isOver) null else spanLabel(now - item.progressAt) + " fa",
            "Attesa" to item.wait?.label?.takeIf { it != item.step?.label },
            "Limite" to (item.wait?.until ?: item.step?.deadlineAt)?.let { deadline(it, now) },
            "Il controllo è di" to if (item.isOver) null
                else if (item.control.state != "owner") "Toro" else if (item.control.mine) "Questo telefono" else "Un altro tuo dispositivo",
            "Scadenza del controllo" to item.control.until?.takeIf { item.control.state == "owner" }?.let { deadline(it, now) },
            "Schede" to run.tabs.joinToString(", ") {
                it.place + (if (it.isActing) " (in uso)" else "") + (if (it.isPopup) " (aperta da un'altra)" else "")
            },
            "Lavoratore" to when (item.worker) {
                "ok" -> "Attivo"
                "lost" -> "Non risponde"
                else -> if (item.isOver) null else "In attesa"
            },
            "Browser" to when (item.browser) {
                "connected" -> "Collegato"
                "lost" -> "Interrotto"
                else -> null
            },
            "Durata" to spanLabel(if (item.isOver) run.elapsedMs else now - item.createdAt),
            "Di cui in attesa" to run.waitedMs.takeIf { it >= 1000 }?.let(::spanLabel),
            "Tentativi" to item.attempts.takeIf { it > 1 }?.toString(),
            "Tipo" to if (item.isPreview) "Anteprima, senza effetti" else null,
        )
        Facts(
            if (item.isOver) "Che cosa ha fatto Toro" else "Che cosa sta facendo Toro",
            "Verificato" to run.verified.joinToString(", ").ifEmpty { "Ancora niente" },
            "Tentato" to run.attempted,
            "Prossimo passo proposto" to run.next,
            "Perché" to run.reason,
            "Domanda per te" to run.question,
        )
        if (run.isBudgetUnknown) {
            Text(
                "Il consumo dell'assistente non è disponibile.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        run.budget?.let { budget ->
            Facts(
                "Uso dell'assistente",
                "Modo" to budget.mode,
                *budget.items.map { it.label to it.usage() }.toTypedArray(),
                "Fermato per" to budget.stop,
                "Estensioni concesse" to budget.extensions.takeIf { it > 0 }?.toString(),
            )
        }
        Timeline(run.timeline, openAtFirst = item.isOver)
        TextButton(onClick = onShowDashboardLink, enabled = !state.isOffline, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("runDashboardLink")) {
            Text("Apri sul computer")
        }
    }

    if (confirmCancel) {
        AlertDialog(
            onDismissRequest = { confirmCancel = false },
            title = { Text("Annullare l'attività?") },
            text = {
                Text("Toro fermerà i prossimi passaggi. L'annullamento non ritira le azioni già inviate al sito.")
            },
            confirmButton = {
                TextButton(onClick = { confirmCancel = false; onAct(RunAction.Cancel) }, enabled = !state.isOffline) { Text("Annulla attività") }
            },
            dismissButton = { TextButton(onClick = { confirmCancel = false }) { Text("Continua") } },
        )
    }
}

/** Only what Toro allows in this state. The first one is what helps the run most. */
@Composable
private fun Actions(
    item: RunItem,
    state: RunUiState,
    onAct: (RunAction) -> Unit,
    onOpenPage: () -> Unit,
    onSignIn: (String) -> Unit,
    onCancel: () -> Unit,
) {
    val haptics = rememberToroHaptics()
    val links = LocalUriHandler.current
    val request = item.requestUrl
    val enabled = state.asking == null && !state.isOffline
    val main: Pair<String, () -> Unit>? = when {
        item.waitsForLogin -> "Accedi" to { onSignIn(item.id) }
        request != null -> (when (item.needKind) {
            "teach" -> "Apri le procedure"
            null -> "Apri la richiesta"
            else -> "Rispondi nella richiesta"
        }) to {
            runCatching { links.openUri(request) }
            Unit
        }
        item.control.isMine -> "Apri la pagina" to onOpenPage
        else -> null
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        main?.let { (label, open) ->
            Button(
                onClick = { haptics.tap(); open() },
                enabled = enabled,
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp).testTag("runMain"),
            ) { Text(label) }
        }
        if (request != null && item.control.isMine) {
            FilledTonalButton(
                onClick = { haptics.tap(); onOpenPage() },
                enabled = enabled,
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("runOpenPage"),
            ) { Text("Apri la pagina") }
        }
        // Offline the state may be old, and Toro could not hear him anyway
        RunAction.entries.filter { it in item.allowed }.forEach { action ->
            if (action == RunAction.Cancel) {
                TextButton(
                    onClick = onCancel,
                    enabled = enabled,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("run-cancel"),
                ) { Text(action.label, color = if (enabled) MaterialTheme.colorScheme.error else LocalContentColor.current) }
            } else {
                FilledTonalButton(
                    onClick = { haptics.tap(); onAct(action) },
                    enabled = enabled,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("run-${action.wire}"),
                ) { Text(action.label) }
            }
        }
    }
}

@Composable
private fun Facts(title: String, vararg facts: Pair<String, String?>) {
    val known = facts.filter { !it.second.isNullOrBlank() }
    if (known.isEmpty()) return
    ToroCard(Modifier.fillMaxWidth()) {
        Text(title, style = MaterialTheme.typography.titleSmall)
        known.forEach { (label, value) ->
            Column(Modifier.semantics(mergeDescendants = true) {}) {
                ToroCaption(label, Modifier.padding(top = 8.dp))
                Text(value!!, style = MaterialTheme.typography.bodyMedium)
            }
        }
    }
}

@Composable
private fun Timeline(events: List<RunEvent>, openAtFirst: Boolean) {
    if (events.isEmpty()) return
    var open by rememberSaveable { mutableStateOf(openAtFirst) }
    ToroCard(Modifier.fillMaxWidth()) {
        TextButton(onClick = { open = !open }, contentPadding = PaddingValues(0.dp), modifier = Modifier.heightIn(min = 48.dp).testTag("runTimeline")) {
            Text(if (open) "Nascondi cronologia" else "Mostra cronologia")
        }
        if (open) events.forEach { event ->
            Column(Modifier.padding(vertical = 5.dp).semantics(mergeDescendants = true) {}) {
                Text(listOfNotNull(event.outcome, event.text).joinToString(": "), style = MaterialTheme.typography.bodyMedium)
                Text(
                    "${clockLabel(event.at)} · ${event.actor} · ${event.ref}",
                    style = ToroMonoLabel,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun DashboardLinkDialog(url: String, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(securePolicy = SecureFlagPolicy.SecureOn),
        title = { Text("Apri sul computer") },
        text = {
            Column {
                Text("Apri questo indirizzo sul computer collegato alla rete privata.")
                Spacer(Modifier.height(12.dp))
                SelectionContainer {
                    Text(url, style = ToroMonoBody, modifier = Modifier.testTag("runDashboardUrl"))
                }
                Spacer(Modifier.height(12.dp))
                Text(
                    "Se richiesto, inserisci la chiave della dashboard sul computer.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("Fatto") } },
    )
}

/** A run in a list */
@Composable
fun RunCard(run: RunItem, now: Long, onOpen: () -> Unit, modifier: Modifier = Modifier) {
    val ext = ToroThemeTokens.colors
    val waitsForHim = run.needKind != null && !run.isOver
    ToroCard(
        onClick = onOpen,
        borderColor = if (waitsForHim || run.isWrong) ext.filetto else ext.subtleBorder,
        modifier = modifier.fillMaxWidth().testTag("run-card-${run.id}"),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(run.goal, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
            if (run.isPreview) ToroTag("Anteprima")
        }
        Text(run.headline, style = MaterialTheme.typography.bodyMedium, color = run.tone())
        run.wait?.label?.takeIf { run.state == "queued" && it != run.headline }?.let {
            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        run.place?.let { Text(it, style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        Text(
            if (run.isOver) "Conclusa ${spanLabel(now - run.updatedAt)} fa" else "Ultimo progresso ${spanLabel(now - run.progressAt)} fa",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun RunItem.tone() = when {
    isWrong || needKind != null && !isOver -> MaterialTheme.colorScheme.error
    outcome == "success" -> ToroThemeTokens.colors.success
    isOver -> MaterialTheme.colorScheme.onSurfaceVariant
    else -> MaterialTheme.colorScheme.primary
}

private fun RunBudgetItem.usage(): String {
    val used = used ?: return "Non disponibile"
    val show = { value: Long -> if (id == "activeMs") spanLabel(value) else value.toString() }
    return if (limit == null) show(used) else "${show(used)} di ${show(limit)}"
}

private fun deadline(at: Long, now: Long) = if (at > now) "tra ${spanLabel(at - now)}" else "tempo scaduto"

private val CLOCK = DateTimeFormatter.ofPattern("HH:mm:ss")
private fun clockLabel(at: Long): String = Instant.ofEpochMilli(at).atZone(ZoneId.systemDefault()).format(CLOCK)

/**
 * Toro's clock, running on while this is on screen. The phone's own can be wrong, and the times of a
 * run are only a few seconds apart.
 */
@Composable
private fun rememberServerTime(run: RunDetail): State<Long> {
    val shift = remember(run) {
        if (run.item.isOver) 0L else run.item.createdAt + run.elapsedMs - System.currentTimeMillis()
    }
    return rememberNow(shift, !run.item.isOver)
}

@Composable
internal fun rememberRunsTime(runs: RunsSnapshot): State<Long> =
    rememberNow(runs.clockOffset, runs.inBrowser.isNotEmpty() || runs.browserHistory.isNotEmpty())

@Composable
fun rememberNow(shift: Long, isRunning: Boolean = true): State<Long> =
    produceState(System.currentTimeMillis() + shift, shift, isRunning) {
        while (true) {
            value = System.currentTimeMillis() + shift
            if (!isRunning) break
            delay(1_000)
        }
    }
