package it.toro.app.feature.today

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import it.toro.app.core.network.ConnectionState
import it.toro.app.core.chatgpt.OpenChatgptEffect
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroMotion
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.*
import it.toro.app.feature.projects.WorkMark
import it.toro.app.feature.runs.RunCard
import it.toro.app.feature.runs.rememberRunsTime
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.delay

@Composable
fun TodayScreen(
    model: TodayViewModel,
    connectionState: ConnectionState,
    onOpenChat: (String?) -> Unit,
    onOpenProject: (String) -> Unit,
    onOpenSession: (String) -> Unit,
    onOpenReminders: () -> Unit,
    onOpenHub: (String?) -> Unit,
    modifier: Modifier = Modifier,
    /** Jobs that wait for him to sign in to a site */
    logins: List<LoginRequest> = emptyList(),
    onOpenLogin: (String) -> Unit = {},
    onOpenRun: (String) -> Unit = {},
    workflowRequests: Map<String, String> = emptyMap(),
    onOpenWorkflow: (String) -> Unit = {},
    bottomInset: Dp = 0.dp,
) {
    val listState = rememberLazyListState()
    val state by model.state.collectAsState()
    val haptics = rememberToroHaptics()
    val snackbar = remember { SnackbarHostState() }
    var showSnoozed by rememberSaveable { mutableStateOf(false) }
    var showMuted by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(state.notice) {
        val msg = state.notice ?: return@LaunchedEffect
        snackbar.showSnackbar(msg, duration = SnackbarDuration.Short)
        model.dismissNotice()
    }

    // Partition single decisions vs multi-item groups while preserving urgent-first order
    val decisions = state.decisionsWithoutWorkflows(workflowRequests)
    val runs = state.jobs.runs
    val browserRequests = runs.asking.filterNot { it.id in workflowRequests }
    val (singleDecisions, groupedDecisions) = remember(decisions) {
        val byGroup = decisions.filter { it.groupId != null && !it.locked }.groupBy { it.groupId!! }
        val multiGroupIds = byGroup.filterValues { it.size > 1 }.keys
        val singles = decisions
            .filter { it.locked || it.groupId == null || it.groupId !in multiGroupIds }
            .sortedByDescending { it.isUrgent }
        val groups = multiGroupIds.map { gid -> gid to byGroup[gid].orEmpty() }
        singles to groups
    }

    val dateLine = remember {
        LocalDate.now()
            .format(DateTimeFormatter.ofPattern("EEEE d MMMM", Locale.ITALY))
            .replaceFirstChar { it.uppercase() }
    }

    Box(modifier.fillMaxSize()) {
        ToroPullToRefresh(
            isLoading = state.isLoading,
            onRefresh = model::refresh,
            modifier = Modifier.fillMaxSize(),
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxSize().testTag("todayList"),
                contentPadding = PaddingValues(bottom = bottomInset + 24.dp),
                state = listState,
            ) {
                // Editorial top header
                item(key = "header") {
                    TodayTopHeader(
                        dateLine = dateLine,
                        connectionState = connectionState,
                        offline = state.isOffline,
                        activeJobsCount = state.jobs.activeCount,
                        quietNow = state.alerts.quietNow,
                        onRetry = model::refresh,
                        onOpenJobs = {
                            haptics.tap()
                            model.setShowJobs(true)
                        },
                        onOpenHub = {
                            haptics.tap()
                            onOpenHub(null)
                        },
                    )
                }

                // Very first run: nothing stored on the phone yet
                if (state.isReady && !state.hasLoaded) {
                    item(key = "firstLoad") {
                        if (state.isOffline) {
                            ToroEmptyState(
                                title = "Toro non risponde",
                                subtitle = "Controlla che il server sia acceso e che il telefono sia sulla stessa rete privata.",
                                icon = Icons.Rounded.CloudOff,
                                actionLabel = "Riprova",
                                onAction = model::refresh,
                            )
                        } else {
                            ToroSkeleton(modifier = Modifier.padding(horizontal = 16.dp))
                        }
                    }
                }

                // A job is stopped until he signs in
                if (logins.isNotEmpty()) {
                    item(key = "loginsHeader") {
                        ToroSectionHeader(title = "Accessi richiesti", count = logins.size, modifier = Modifier.animateItem())
                    }
                    items(logins, key = { "login-${it.runId}" }, contentType = { "login" }) { login ->
                        LoginCard(
                            login = login,
                            onOpen = {
                                haptics.tap()
                                onOpenLogin(login.runId)
                            },
                            modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 5.dp),
                        )
                    }
                }

                if (workflowRequests.isNotEmpty()) {
                    item(key = "workflowsHeader") {
                        ToroSectionHeader("Automazioni in attesa", count = workflowRequests.size, modifier = Modifier.animateItem())
                    }
                    items(workflowRequests.keys.toList(), key = { "workflow-$it" }) { id ->
                        val run = runs.active.find { it.id == id } ?: runs.history.find { it.id == id }
                        ToroCard(
                            modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 5.dp)
                                .fillMaxWidth().testTag("workflowRequest-$id"),
                            borderColor = ToroThemeTokens.colors.filetto,
                            onClick = { haptics.tap(); onOpenWorkflow(id) },
                        ) {
                            Text(run?.goal ?: "Automazione · $id", style = MaterialTheme.typography.titleSmall)
                            Text("Apri la checklist per verificare la richiesta", style = MaterialTheme.typography.bodyMedium)
                        }
                    }
                }

                if (browserRequests.isNotEmpty()) {
                    item(key = "runsHeader") {
                        ToroSectionHeader(title = "Il browser aspetta te", count = browserRequests.size, modifier = Modifier.animateItem())
                    }
                    items(browserRequests, key = { "run-${it.id}" }, contentType = { "run" }) { run ->
                        val now by rememberRunsTime(runs)
                        RunCard(
                            run, now, onOpen = { haptics.tap(); onOpenRun(run.id) },
                            modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 5.dp),
                        )
                    }
                }

                // SECTION 1: Needs Decision (Approvals)
                if (decisions.isNotEmpty()) {
                    item(key = "decisionsHeader") {
                        ToroSectionHeader(
                            title = "Da decidere",
                            count = decisions.size,
                            modifier = Modifier.animateItem(),
                        )
                    }
                    items(singleDecisions, key = { "dec-${it.id}" }, contentType = { "decision" }) { decision ->
                        DecisionPreviewCard(
                            decision = decision,
                            busy = state.isWorking,
                            onOpen = {
                                haptics.tap()
                                model.openDecision(decision.id)
                            },
                            onQuickApprove = {
                                haptics.confirm()
                                model.approveDecision(decision)
                            },
                            onQuickReject = {
                                haptics.reject()
                                model.rejectDecision(decision)
                            },
                            modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 5.dp),
                        )
                    }
                    items(groupedDecisions, key = { "grp-${it.first}" }, contentType = { "group" }) { (groupId, items) ->
                        GroupedDecisionCard(
                            groupId = groupId,
                            items = items,
                            busy = state.isWorking,
                            onOpenItem = { model.openDecision(it.id) },
                            onResolveGroup = { selected, approve ->
                                if (approve) haptics.confirm() else haptics.reject()
                                model.resolveGroup(groupId, selected, approve)
                            },
                            modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 5.dp),
                        )
                    }
                }

                // SECTION 2: Waiting on you (Alerts)
                if (state.alerts.waiting.isNotEmpty() || state.alerts.snoozed.isNotEmpty() || state.alerts.muted.isNotEmpty()) {
                    item(key = "alertsHeader") {
                        Column(Modifier.animateItem().padding(top = 14.dp)) {
                            ToroSectionHeader(
                                title = "In attesa di risposta",
                                count = state.alerts.waiting.size,
                            )
                            if (state.alerts.snoozed.isNotEmpty() || state.alerts.muted.isNotEmpty()) {
                                LazyRow(
                                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 2.dp),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    if (state.alerts.snoozed.isNotEmpty()) {
                                        item(key = "chip-snoozed") {
                                            FilterChip(
                                                selected = showSnoozed,
                                                onClick = { haptics.tick(); showSnoozed = !showSnoozed },
                                                label = { Text("Rinviati (${state.alerts.snoozed.size})", maxLines = 1, softWrap = false) },
                                                shape = RoundedCornerShape(12.dp),
                                            )
                                        }
                                    }
                                    if (state.alerts.muted.isNotEmpty()) {
                                        item(key = "chip-muted") {
                                            FilterChip(
                                                selected = showMuted,
                                                onClick = { haptics.tick(); showMuted = !showMuted },
                                                label = { Text("Silenziati (${state.alerts.muted.size})", maxLines = 1, softWrap = false) },
                                                shape = RoundedCornerShape(12.dp),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                    items(state.alerts.waiting, key = { "alt-${it.id}" }, contentType = { "alert" }) { alert ->
                        AlertPreviewCard(
                            alert = alert,
                            busy = state.isWorking,
                            onOpen = {
                                haptics.tap()
                                model.openAlert(alert.id)
                            },
                            onDraft = {
                                haptics.tap()
                                model.draftAlertReply(alert)
                            },
                            onSnooze = {
                                haptics.tick()
                                model.snoozeAlert(alert, minutes = 120)
                            },
                            onDone = {
                                haptics.confirm()
                                model.dismissAlert(alert)
                            },
                            modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 5.dp),
                        )
                    }
                }

                // Expandable Snoozed alerts
                if (showSnoozed && state.alerts.snoozed.isNotEmpty()) {
                    item(key = "snoozedHeader") {
                        ToroSectionHeader(
                            title = "Avvisi rinviati",
                            count = state.alerts.snoozed.size,
                            modifier = Modifier.animateItem().padding(top = 12.dp),
                        )
                    }
                    items(state.alerts.snoozed, key = { "snz-${it.id}" }) { alert ->
                        ToroCard(
                            onClick = { model.openAlert(alert.id) },
                            modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 4.dp),
                            contentPadding = PaddingValues(14.dp),
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Column(Modifier.weight(1f)) {
                                    Text(alert.displayWho, style = MaterialTheme.typography.titleSmall)
                                    Text(
                                        "${alert.platform} · riappare ${formatTimestampCompact(alert.snoozedUntil)}",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                TextButton(onClick = { model.unsnoozeAlert(alert) }, enabled = !state.isWorking) {
                                    Text("Riporta su")
                                }
                            }
                        }
                    }
                }

                // Expandable Muted chats
                if (showMuted && state.alerts.muted.isNotEmpty()) {
                    item(key = "mutedHeader") {
                        ToroSectionHeader(
                            title = "Chat silenziate",
                            count = state.alerts.muted.size,
                            modifier = Modifier.animateItem().padding(top = 12.dp),
                        )
                    }
                    items(state.alerts.muted, key = { "mut-${it.id}" }) { muted ->
                        ToroCard(
                            modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 4.dp),
                            contentPadding = PaddingValues(14.dp),
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Column(Modifier.weight(1f)) {
                                    Text(muted.title, style = MaterialTheme.typography.titleSmall)
                                    Text(
                                        "Solo avvisi spenti · storico conservato",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                TextButton(onClick = { model.unmuteChat(muted.id) }, enabled = !state.isWorking) {
                                    Text("Riattiva")
                                }
                            }
                        }
                    }
                }

                // Calm All-Clear Hero when both Decisions & Alerts are empty
                if (state.hasLoaded && decisions.isEmpty() && state.alerts.waiting.isEmpty() && logins.isEmpty() &&
                    runs.asking.isEmpty() && workflowRequests.isEmpty()) {
                    item(key = "allClear") {
                        AllClearCard(
                            modifier = Modifier.animateItem(),
                            nextReminder = state.briefing.topReminders.firstOrNull(),
                            onAskToro = { onOpenChat(null) },
                            onOpenReminders = onOpenReminders,
                        )
                    }
                }

                // SECTION 3: Daily Briefing (Compact, purposeful, actionable)
                if (state.briefing.hasContent) {
                    item(key = "briefingHeader") {
                        ToroSectionHeader(
                            title = "Briefing del giorno",
                            modifier = Modifier.animateItem().padding(top = 18.dp),
                        )
                    }

                    item(key = "briefingStrip") {
                        BriefingSection(
                            briefing = state.briefing,
                            onOpenReminders = onOpenReminders,
                            onOpenEmails = { onOpenHub("emails") },
                            onOpenGoals = { onOpenHub("goals") },
                            onOpenSession = onOpenSession,
                            modifier = Modifier.animateItem(),
                        )
                    }
                }

                // Quick shortcuts to Hub modules (1-tap access)
                if (state.hasLoaded || state.isOffline) {
                    item(key = "quickTools") {
                        QuickToolsRow(onOpenHub = onOpenHub, modifier = Modifier.animateItem())
                    }
                }
            }
        }

        StatusBarScrim(Modifier.align(Alignment.TopCenter))

        SnackbarHost(
            snackbar,
            modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = bottomInset + 4.dp),
        )
    }

    OpenChatgptEffect(state.chatgptLink, model::chatgptOpened)

    // Detail sheets
    ActiveDecisionSheet(model, state, onOpenSession)

    state.activeAlert?.let { alert ->
        AlertDetailSheet(
            alert = alert,
            isWorking = state.isWorking,
            onDismiss = model::closeAlert,
            onDraft = { model.draftAlertReply(alert) },
            onManualReply = { text -> model.manualAlertReply(alert, text) },
            onAskChatgpt = { model.askChatgpt(alert) },
            onSnooze = { mins, until -> model.snoozeAlert(alert, mins, until) },
            onUnsnooze = { model.unsnoozeAlert(alert) },
            onMoveToReminder = { model.moveAlertToReminder(alert) },
            onMarkDone = { model.dismissAlert(alert) },
            onMute = { mins -> model.muteAlertChat(alert, mins) },
            onExclude = { model.excludeAlertChat(alert) },
            onOpenProject = { slug ->
                model.closeAlert()
                onOpenProject(slug)
            },
        )
    }

    if (state.showJobsSheet) {
        JobsSheet(
            jobs = state.jobs,
            busy = state.isWorking,
            onDismiss = { model.setShowJobs(false) },
            onRefresh = model::refresh,
            onCancelJob = model::cancelJob,
            onOpenAutomations = {
                model.setShowJobs(false)
                onOpenHub("automations")
            },
            onOpenRun = { id ->
                model.setShowJobs(false)
                if (id in workflowRequests) onOpenWorkflow(id) else onOpenRun(id)
            },
            onOpenSession = { sid ->
                model.setShowJobs(false)
                onOpenSession(sid)
            },
        )
    }
}

/** The proposal he opened, over whatever screen he opened it from */
@Composable
fun ActiveDecisionSheet(model: TodayViewModel, state: TodayUiState, onOpenSession: (String) -> Unit) {
    val decision = state.activeDecision ?: return
    DecisionDetailSheet(
        decision = decision,
        isWorking = state.isWorking,
        onDismiss = model::closeDecision,
        onSaveEdit = { text, dueAt, clearDue -> model.saveDecisionEdit(decision, text, dueAt, clearDue) },
        onRestyle = { model.restyleDecision(decision) },
        onAskChatgpt = { text -> model.askChatgpt(decision, text) },
        onApprove = { text, dueAt, clearDue -> model.approveDecision(decision, text, dueAt, clearDue) },
        onReject = { model.rejectDecision(decision) },
        onOpenSession = { sid ->
            model.closeDecision()
            onOpenSession(sid)
        },
        onOpenRelatedDecision = { id -> model.openDecision(id) },
        onRefresh = { model.openDecision(decision.id) },
    )
}

@Composable
private fun TodayTopHeader(
    dateLine: String,
    connectionState: ConnectionState,
    offline: Boolean,
    activeJobsCount: Int,
    quietNow: Boolean,
    onRetry: () -> Unit,
    onOpenJobs: () -> Unit,
    onOpenHub: () -> Unit,
) {
    val ext = ToroThemeTokens.colors
    val scheme = MaterialTheme.colorScheme
    ToroScreenHeader(
        title = "Oggi",
        caption = if (quietNow) "$dateLine · in silenzio" else dateLine,
        offline = offline,
        onRetry = onRetry,
    ) {
        // Same width whether or not Toro is connected, so it does not twitch at every start
        Surface(
            onClick = onOpenJobs,
            shape = CircleShape,
            color = if (activeJobsCount > 0) ext.accentContainer else scheme.background,
            border = BorderStroke(1.dp, ext.subtleBorder),
            modifier = Modifier.height(40.dp).testTag("jobsPill"),
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (activeJobsCount > 0) {
                    CuteThinkingDots(color = ext.onAccentContainer, dotSize = 5.dp)
                    Text("$activeJobsCount in corso", style = MaterialTheme.typography.labelMedium, color = ext.onAccentContainer)
                } else {
                    Box(
                        Modifier.size(7.dp).clip(CircleShape).background(
                            if (connectionState == ConnectionState.Live) ext.success else scheme.outline
                        )
                    )
                    Text("Attività", style = MaterialTheme.typography.labelMedium, color = scheme.onSurfaceVariant)
                }
            }
        }
        IconButton(
            onClick = onOpenHub,
            modifier = Modifier.size(48.dp).testTag("openHubButton"),
        ) {
            Icon(Icons.Rounded.GridView, contentDescription = "Strumenti e impostazioni")
        }
    }
}

/** Fades one card while its own action is on its way; the rest of the page keeps its colors */
@Composable
private fun rememberActing(busy: Boolean): MutableState<Boolean> {
    val acting = remember { mutableStateOf(false) }
    LaunchedEffect(acting.value, busy) {
        if (acting.value && !busy) {
            delay(400)
            acting.value = false
        }
    }
    return acting
}

private fun Modifier.dimWhile(active: Boolean): Modifier = composed {
    val alpha by animateFloatAsState(if (active) 0.5f else 1f, ToroMotion.fastTween(160), label = "acting")
    graphicsLayer { this.alpha = alpha }
}

@Composable
private fun DecisionPreviewCard(
    decision: DecisionItem,
    busy: Boolean,
    onOpen: () -> Unit,
    onQuickApprove: () -> Unit,
    onQuickReject: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val ext = ToroThemeTokens.colors
    var acting by rememberActing(busy)
    ToroCard(
        onClick = onOpen,
        borderColor = if (decision.isUrgent) ext.filetto else ext.subtleBorder,
        modifier = modifier.dimWhile(acting).fillMaxWidth().testTag("decisionCard-${decision.id}"),
    ) {
        // Top metadata row: Urgency, channel, project, wait time
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            if (decision.isUrgent) {
                PriorityPill("Urgente", urgent = true)
            }
            ChannelBadge(decision.channel ?: if (decision.isCodex) "Codex" else decision.typeLabel)
            Box(Modifier.weight(1f)) { decision.projectSlug?.let { ToroTag(it, mono = true) } }
            val wait = formatRelativeWait(decision.sentAt ?: decision.createdAt)
            if (wait.isNotEmpty()) {
                Text(wait, style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }

        Spacer(Modifier.height(10.dp))

        // Who & headline
        val headline = when {
            decision.sender != null && decision.chatTitle != null -> "${decision.sender} · ${decision.chatTitle}"
            decision.sender != null -> decision.sender
            decision.recipient != null -> "${decision.typeLabel} · ${decision.recipient}"
            else -> decision.typeLabel
        }
        Text(
            headline,
            style = MaterialTheme.typography.titleMedium,
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )

        val reasonText = when {
            decision.phase == "ack" -> "Primo riscontro rapido · ${decision.summary ?: "pronto da confermare"}"
            decision.phase == "reply" -> "Risposta a lavoro concluso · pronta da verificare"
            else -> decision.summary ?: decision.reason ?: decision.subject
        }
        if (!reasonText.isNullOrBlank()) {
            Spacer(Modifier.height(3.dp))
            Text(
                reasonText,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        // Preview snippet: outgoing drafts show the proposed reply; Codex/other show original message or preview
        val rawSnippet = if (decision.isOutgoing) {
            decision.text ?: decision.previewText
        } else {
            decision.originalMessage ?: decision.text ?: decision.previewText
        }
        val snippet = remember(rawSnippet) {
            rawSnippet.trim().replace(Regex("\\n{2,}"), "\n")
        }
        if (snippet.isNotBlank()) {
            Spacer(Modifier.height(10.dp))
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = MaterialTheme.colorScheme.background,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    snippet,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(12.dp),
                )
            }
        }

        if (decision.attachments.isNotEmpty()) {
            Spacer(Modifier.height(8.dp))
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(Icons.Rounded.AttachFile, null, Modifier.size(15.dp), tint = MaterialTheme.colorScheme.primary)
                Text(
                    decision.attachments.joinToString(", ") { att ->
                        val sz = formatBytes(att.sizeBytes)
                        if (sz.isNotEmpty()) "${att.filename} ($sz)" else att.filename
                    },
                    style = ToroMonoLabel,
                    color = MaterialTheme.colorScheme.primary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        Spacer(Modifier.height(12.dp))

        // Action row (clear, thumb-friendly 48dp targets)
        Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Button(
                onClick = onOpen,
                shape = RoundedCornerShape(14.dp),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
                modifier = Modifier.weight(1f).heightIn(min = 48.dp),
            ) {
                Text(
                    when {
                        decision.isCodex -> "Rivedi e avvia"
                        decision.isOutgoing -> "Rivedi bozza"
                        else -> "Rivedi"
                    },
                    textAlign = TextAlign.Center,
                )
            }
            if (!decision.isOutgoing && !decision.locked) {
                FilledTonalIconButton(
                    onClick = { if (!busy) { acting = true; onQuickApprove() } },
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.size(48.dp),
                ) {
                    Icon(Icons.Rounded.Check, contentDescription = "Approva ${decision.typeLabel}")
                }
            }
            if (!decision.locked) OutlinedIconButton(
                onClick = { if (!busy) { acting = true; onQuickReject() } },
                shape = RoundedCornerShape(14.dp),
                border = BorderStroke(1.dp, ext.subtleBorder),
                modifier = Modifier.size(48.dp),
            ) {
                Icon(Icons.Rounded.Close, contentDescription = "Scarta ${decision.typeLabel}")
            }
        }
    }
}

@Composable
private fun GroupedDecisionCard(
    groupId: String,
    items: List<DecisionItem>,
    busy: Boolean,
    onOpenItem: (DecisionItem) -> Unit,
    onResolveGroup: (List<DecisionItem>, Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val selectedIds = remember(groupId, items) {
        mutableStateMapOf<String, Boolean>().apply { items.forEach { put(it.id, true) } }
    }
    val chosen = items.filter { selectedIds[it.id] == true }

    var acting by rememberActing(busy)
    ToroCard(modifier = modifier.dimWhile(acting).fillMaxWidth()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                "Proposte collegate (${items.size})",
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.weight(1f),
            )
            items.firstOrNull()?.projectSlug?.let { ToroTag(it, mono = true) }
        }
        Spacer(Modifier.height(8.dp))
        items.forEach { item ->
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .clickable { onOpenItem(item) }
                    .padding(vertical = 4.dp),
            ) {
                Checkbox(
                    checked = selectedIds[item.id] == true,
                    onCheckedChange = { selectedIds[item.id] = it },
                )
                Column(Modifier.weight(1f).padding(end = 6.dp)) {
                    ToroCaption(item.typeLabel)
                    Text(
                        item.previewText,
                        style = MaterialTheme.typography.bodyMedium,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Icon(Icons.Rounded.ChevronRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
            Button(
                onClick = { if (!busy) { acting = true; onResolveGroup(chosen, true) } },
                enabled = chosen.isNotEmpty(),
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier.weight(1f).heightIn(min = 48.dp),
            ) {
                Text("Approva (${chosen.size})")
            }
            OutlinedButton(
                onClick = { if (!busy) { acting = true; onResolveGroup(items, false) } },
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier.heightIn(min = 48.dp),
            ) {
                Text("Scarta")
            }
        }
    }
}

@Composable
private fun LoginCard(login: LoginRequest, onOpen: () -> Unit, modifier: Modifier = Modifier) {
    ToroCard(onClick = onOpen, modifier = modifier.fillMaxWidth().testTag("loginCard-${login.runId}")) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Icon(Icons.Rounded.LockOpen, null, tint = MaterialTheme.colorScheme.primary)
            Column(Modifier.weight(1f)) {
                Text(login.provider, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    listOf(login.maskedAccount, login.job).filter(String::isNotBlank).joinToString(" · "),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Icon(Icons.Rounded.ChevronRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

private val BLANK_LINES = Regex("\\n\\s*\\n")

@Composable
private fun AlertPreviewCard(
    alert: AlertItem,
    busy: Boolean,
    onOpen: () -> Unit,
    onDraft: () -> Unit,
    onSnooze: () -> Unit,
    onDone: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val ext = ToroThemeTokens.colors
    var acting by rememberActing(busy)
    ToroCard(
        onClick = onOpen,
        borderColor = if (alert.isUrgent) ext.filetto else ext.subtleBorder,
        modifier = modifier.dimWhile(acting).fillMaxWidth().testTag("alertCard-${alert.id}"),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            if (alert.isUrgent) PriorityPill(if (alert.reason == "mention") "@Menzione" else "VIP", urgent = true)
            ChannelBadge(alert.platform)
            Box(Modifier.weight(1f)) { alert.projectSlugs.firstOrNull()?.let { ToroTag(it, mono = true) } }
            Text(
                formatDurationCompact(alert.waitingMs),
                style = ToroMonoLabel,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        Spacer(Modifier.height(9.dp))

        val titleLine = if (alert.senderName != null && alert.senderName != alert.title) {
            "${alert.senderName} · ${alert.title}"
        } else {
            alert.displayWho
        }
        Text(
            titleLine,
            style = MaterialTheme.typography.titleMedium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )

        if (alert.summary.isNotBlank()) {
            Spacer(Modifier.height(3.dp))
            Text(
                alert.summary,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        alert.messages.lastOrNull()?.content?.takeIf(String::isNotBlank)?.let { quote ->
            Spacer(Modifier.height(8.dp))
            Text(
                // The blank line after an email subject would hide the message itself
                "“${quote.replace(BLANK_LINES, "\n")}”",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.8f),
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        Spacer(Modifier.height(10.dp))
        // Wraps with large text instead of cutting a label
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            FilledTonalButton(
                onClick = { if (!busy) { acting = alert.draftActionId == null; onDraft() } },
                shape = RoundedCornerShape(14.dp),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
                modifier = Modifier.heightIn(min = 48.dp),
            ) {
                Icon(Icons.Rounded.AutoAwesome, null, Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text(if (alert.draftActionId != null) "Bozza pronta" else "Bozza AI")
            }
            OutlinedButton(
                onClick = { if (!busy) { acting = true; onSnooze() } },
                shape = RoundedCornerShape(14.dp),
                border = BorderStroke(1.dp, ext.subtleBorder),
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                modifier = Modifier.heightIn(min = 48.dp),
            ) {
                Text("Rinvia 2 h")
            }
            TextButton(
                onClick = { if (!busy) { acting = true; onDone() } },
                shape = RoundedCornerShape(14.dp),
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                modifier = Modifier.heightIn(min = 48.dp).semantics { contentDescription = "Segna gestito ${alert.displayWho}" },
            ) {
                Text("Gestito")
            }
        }
    }
}

@Composable
private fun AllClearCard(
    nextReminder: Pair<String, String?>?,
    onAskToro: () -> Unit,
    onOpenReminders: () -> Unit,
    modifier: Modifier = Modifier,
) {
    ToroCard(
        modifier = modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
        contentPadding = PaddingValues(20.dp),
    ) {
        Text("Tutto risolto.", style = MaterialTheme.typography.headlineSmall)
        Spacer(Modifier.height(6.dp))
        Text(
            if (nextReminder != null) {
                "Prossimo impegno: ${nextReminder.first}" +
                    (nextReminder.second?.let { " · ${formatTimestampCompact(it)}" } ?: "")
            } else {
                "Nessuna decisione in sospeso e nessuno in attesa di risposta."
            },
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(14.dp))
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = onAskToro, shape = RoundedCornerShape(14.dp), modifier = Modifier.heightIn(min = 48.dp)) {
                Text("Chiedi a Toro")
            }
            OutlinedButton(
                onClick = onOpenReminders, shape = RoundedCornerShape(14.dp), modifier = Modifier.heightIn(min = 48.dp),
            ) {
                Text("Promemoria")
            }
        }
    }
}

@Composable
private fun BriefingSection(
    briefing: BriefingSnapshot,
    onOpenReminders: () -> Unit,
    onOpenEmails: () -> Unit,
    onOpenGoals: () -> Unit,
    onOpenSession: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val ext = ToroThemeTokens.colors
    Column(
        modifier = modifier.fillMaxWidth().padding(horizontal = 16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // Priority / Unread emails preview
        if (briefing.emails.isNotEmpty()) {
            ToroCard(onClick = onOpenEmails, contentPadding = PaddingValues(14.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Rounded.MailOutline, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Email da leggere", style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                    Text("${briefing.emails.size}", style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Spacer(Modifier.height(8.dp))
                briefing.emails.take(2).forEach { mail ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(vertical = 3.dp),
                    ) {
                        if (mail.priority || mail.isFlagged) {
                            Box(Modifier.size(7.dp).clip(CircleShape).background(ext.accent))
                            Spacer(Modifier.width(7.dp))
                        }
                        Column(Modifier.weight(1f)) {
                            Text(mail.subject, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(mail.fromName, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }

        // Recent Codex Sessions preview
        if (briefing.sessions.isNotEmpty()) {
            ToroCard(contentPadding = PaddingValues(14.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Rounded.Terminal, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Sessioni Codex recenti", style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                }
                Spacer(Modifier.height(8.dp))
                briefing.sessions.take(3).forEach { session ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .clickable { onOpenSession(session.id) }
                            .padding(vertical = 6.dp, horizontal = 4.dp),
                    ) {
                        WorkMark(codexPhase(session.status))
                        Spacer(Modifier.width(8.dp))
                        Column(Modifier.weight(1f)) {
                            Text(session.title, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(
                                "${session.projectSlug} · ${codexStatusLabel(session.status)}",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Icon(Icons.Rounded.ChevronRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
        }

        // Goals + Reminders compact duo row (only when meaningful items exist)
        if (briefing.topReminders.isNotEmpty() || briefing.goals.isNotEmpty()) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth().height(IntrinsicSize.Min)) {
                if (briefing.topReminders.isNotEmpty()) {
                    ToroCard(onClick = onOpenReminders, modifier = Modifier.weight(1f).fillMaxHeight(), contentPadding = PaddingValues(14.dp)) {
                        ToroCaption("Promemoria")
                        Spacer(Modifier.height(6.dp))
                        Text(
                            briefing.topReminders.first().first,
                            style = MaterialTheme.typography.titleSmall,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Spacer(Modifier.height(4.dp))
                        Text(
                            "${briefing.openRemindersCount} aperti",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                if (briefing.goals.isNotEmpty()) {
                    ToroCard(onClick = onOpenGoals, modifier = Modifier.weight(1f).fillMaxHeight(), contentPadding = PaddingValues(14.dp)) {
                        ToroCaption("Obiettivi")
                        Spacer(Modifier.height(6.dp))
                        Text(
                            briefing.goals.first().title,
                            style = MaterialTheme.typography.titleSmall,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Spacer(Modifier.height(4.dp))
                        Text(
                            "${briefing.goals.size} attivi",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun QuickToolsRow(onOpenHub: (String?) -> Unit, modifier: Modifier = Modifier) {
    val chips = listOf(
        Triple("emails", "Email", Icons.Rounded.MailOutline),
        Triple("automations", "Automazioni", Icons.Rounded.Checklist),
        Triple("notes", "Note", Icons.Rounded.EditNote),
        Triple("memories", "Memorie", Icons.Rounded.Psychology),
        Triple("goals", "Obiettivi", Icons.Rounded.Flag),
        Triple("contexts", "Chat e contesti", Icons.Rounded.Forum),
        Triple("rules", "Regole", Icons.Rounded.Tune),
    )
    LazyRow(
        modifier = modifier,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        items(chips, key = { it.first }) { (route, label, icon) ->
            AssistChip(
                onClick = { onOpenHub(route) },
                label = { Text(label) },
                leadingIcon = { Icon(icon, null, Modifier.size(17.dp)) },
                shape = RoundedCornerShape(14.dp),
            )
        }
    }
}
