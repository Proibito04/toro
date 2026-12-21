package it.toro.app.feature.today

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowForward
import androidx.compose.material.icons.automirrored.rounded.Chat
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import it.toro.app.core.network.ConnectionState
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.*
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.Locale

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
) {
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
    val (singleDecisions, groupedDecisions) = remember(state.decisions) {
        val byGroup = state.decisions.filter { it.groupId != null }.groupBy { it.groupId!! }
        val multiGroupIds = byGroup.filterValues { it.size > 1 }.keys
        val singles = state.decisions
            .filter { it.groupId == null || it.groupId !in multiGroupIds }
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
        PullToRefreshBox(
            isRefreshing = state.isLoading && state.isReady,
            onRefresh = {
                haptics.tick()
                model.refresh()
            },
            modifier = Modifier.fillMaxSize(),
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxSize().testTag("todayList"),
                contentPadding = PaddingValues(bottom = 120.dp),
            ) {
                // Editorial top header
                item(key = "header") {
                    TodayTopHeader(
                        dateLine = dateLine,
                        connectionState = connectionState,
                        activeJobsCount = state.jobs.active.size,
                        quietNow = state.alerts.quietNow,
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

                if (state.isOffline) {
                    item(key = "offline") {
                        OfflineNoticePill(
                            message = if (state.decisions.isEmpty() && state.alerts.waiting.isEmpty()) {
                                "Server non raggiungibile"
                            } else {
                                "Copia locale · dati da aggiornare"
                            },
                            onRetry = model::refresh,
                        )
                    }
                }

                // Live running jobs strip when active
                if (state.jobs.active.isNotEmpty()) {
                    item(key = "liveJobs") {
                        LiveJobsBanner(
                            jobs = state.jobs.active,
                            onClick = { model.setShowJobs(true) },
                        )
                    }
                }

                // SECTION 1: Needs Decision (Approvals)
                if (state.decisions.isNotEmpty()) {
                    item(key = "decisionsHeader") {
                        ToroSectionHeader(
                            title = "Richiede una decisione",
                            count = state.decisions.size,
                            modifier = Modifier.padding(top = 8.dp),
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
                        Column(Modifier.padding(top = 14.dp)) {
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
                                                label = { Text("Rinviati (${state.alerts.snoozed.size})", style = ToroMonoLabel, maxLines = 1, softWrap = false) },
                                                shape = RoundedCornerShape(12.dp),
                                            )
                                        }
                                    }
                                    if (state.alerts.muted.isNotEmpty()) {
                                        item(key = "chip-muted") {
                                            FilterChip(
                                                selected = showMuted,
                                                onClick = { haptics.tick(); showMuted = !showMuted },
                                                label = { Text("Silenziati (${state.alerts.muted.size})", style = ToroMonoLabel, maxLines = 1, softWrap = false) },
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
                            modifier = Modifier.padding(top = 12.dp),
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
                            modifier = Modifier.padding(top = 12.dp),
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
                if (state.isReady && !state.isLoading && state.decisions.isEmpty() && state.alerts.waiting.isEmpty()) {
                    item(key = "allClear") {
                        AllClearCard(
                            nextReminder = state.briefing.topReminders.firstOrNull(),
                            onAskToro = { onOpenChat(null) },
                            onOpenReminders = onOpenReminders,
                        )
                    }
                }

                // SECTION 3: Daily Briefing (Compact, purposeful, actionable)
                item(key = "briefingHeader") {
                    ToroSectionHeader(
                        title = "Briefing del giorno",
                        modifier = Modifier.padding(top = 18.dp),
                    )
                }

                item(key = "briefingStrip") {
                    BriefingSection(
                        briefing = state.briefing,
                        onOpenReminders = onOpenReminders,
                        onOpenEmails = { onOpenHub("emails") },
                        onOpenGoals = { onOpenHub("goals") },
                        onOpenSession = onOpenSession,
                        onOpenChat = { onOpenChat(null) },
                    )
                }

                // Quick shortcuts to Hub modules (1-tap access)
                item(key = "quickTools") {
                    QuickToolsRow(onOpenHub = onOpenHub)
                }
            }
        }

        StatusBarScrim(Modifier.align(Alignment.TopCenter))

        SnackbarHost(
            snackbar,
            modifier = Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(bottom = 90.dp),
        )
    }

    // Detail sheets
    state.activeDecision?.let { decision ->
        DecisionDetailSheet(
            decision = decision,
            isWorking = state.isWorking,
            onDismiss = model::closeDecision,
            onSaveEdit = { text, dueAt, clearDue -> model.saveDecisionEdit(decision, text, dueAt, clearDue) },
            onRestyle = { model.restyleDecision(decision) },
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

    state.activeAlert?.let { alert ->
        AlertDetailSheet(
            alert = alert,
            isWorking = state.isWorking,
            onDismiss = model::closeAlert,
            onDraft = { model.draftAlertReply(alert) },
            onManualReply = { text -> model.manualAlertReply(alert, text) },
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
            onOpenSession = { sid ->
                model.setShowJobs(false)
                onOpenSession(sid)
            },
        )
    }
}

@Composable
private fun TodayTopHeader(
    dateLine: String,
    connectionState: ConnectionState,
    activeJobsCount: Int,
    quietNow: Boolean,
    onOpenJobs: () -> Unit,
    onOpenHub: () -> Unit,
) {
    val ext = ToroThemeTokens.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .padding(start = 20.dp, end = 12.dp, top = 14.dp, bottom = 10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            PorticoMark(
                size = 24.dp,
                tint = MaterialTheme.colorScheme.primary,
                alive = activeJobsCount > 0,
            )
            Spacer(Modifier.width(10.dp))
            Text(
                dateLine.uppercase(),
                style = ToroMonoLabel,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.weight(1f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )

            // Live activity / Jobs pill
            Surface(
                onClick = onOpenJobs,
                shape = RoundedCornerShape(999.dp),
                color = if (activeJobsCount > 0) ext.brassContainer else MaterialTheme.colorScheme.surfaceContainerHigh,
                border = BorderStroke(1.dp, if (activeJobsCount > 0) ext.brass.copy(alpha = 0.45f) else ext.subtleBorder),
                modifier = Modifier.heightIn(min = 38.dp).testTag("jobsPill"),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (activeJobsCount > 0) {
                        CuteThinkingDots(color = ext.onBrassContainer, dotSize = 5.dp)
                        Text(
                            "$activeJobsCount in corso",
                            style = ToroMonoLabel,
                            color = ext.onBrassContainer,
                        )
                    } else {
                        LivePulseDot(
                            color = when (connectionState) {
                                ConnectionState.Live -> ext.success
                                ConnectionState.Connecting -> ext.brass
                                else -> MaterialTheme.colorScheme.onSurfaceVariant
                            },
                            size = 6.dp,
                            pulsing = connectionState == ConnectionState.Connecting,
                        )
                        Text(
                            if (connectionState == ConnectionState.Live) "Live" else "Attività",
                            style = ToroMonoLabel,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }

            Spacer(Modifier.width(4.dp))
            IconButton(
                onClick = onOpenHub,
                modifier = Modifier.size(48.dp).testTag("openHubButton"),
            ) {
                Icon(Icons.Rounded.GridView, contentDescription = "Strumenti e impostazioni")
            }
        }

        Spacer(Modifier.height(6.dp))
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                "Oggi",
                style = MaterialTheme.typography.displaySmall,
                color = MaterialTheme.colorScheme.onBackground,
                modifier = Modifier.semantics { heading() },
            )
            if (quietNow) {
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = MaterialTheme.colorScheme.surfaceContainerHigh,
                ) {
                    Row(
                        Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(Icons.Rounded.Bedtime, null, Modifier.size(13.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        Text("Fascia silenzio", style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
        }
    }
}

@Composable
private fun LiveJobsBanner(
    jobs: List<TrackedJobItem>,
    onClick: () -> Unit,
) {
    val ext = ToroThemeTokens.colors
    val lead = jobs.first()
    ToroCard(
        onClick = onClick,
        containerColor = ext.brassContainer.copy(alpha = 0.65f),
        borderColor = ext.brass.copy(alpha = 0.5f),
        contentPadding = PaddingValues(14.dp),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            CuteThinkingDots(color = ext.onBrassContainer)
            Column(Modifier.weight(1f)) {
                Text(
                    lead.title,
                    style = MaterialTheme.typography.titleSmall,
                    color = ext.onBrassContainer,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    lead.phase + if (jobs.size > 1) " · +${jobs.size - 1} altro" else "",
                    style = MaterialTheme.typography.bodySmall,
                    color = ext.onBrassContainer.copy(alpha = 0.85f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Icon(Icons.AutoMirrored.Rounded.ArrowForward, null, tint = ext.onBrassContainer, modifier = Modifier.size(18.dp))
        }
    }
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
    ToroCard(
        onClick = onOpen,
        borderColor = if (decision.isUrgent) ext.brass.copy(alpha = 0.65f) else ext.subtleBorder,
        modifier = modifier.fillMaxWidth().testTag("decisionCard-${decision.id}"),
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
            decision.projectSlug?.let { slug ->
                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = MaterialTheme.colorScheme.primaryContainer,
                ) {
                    Text(
                        slug,
                        style = ToroMonoLabel,
                        color = MaterialTheme.colorScheme.onPrimaryContainer,
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
                    )
                }
            }
            Spacer(Modifier.weight(1f))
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
            decision.phase == "reply" -> "Risposta finale dopo Codex · pronta da verificare"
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
                shape = RoundedCornerShape(14.dp),
                color = MaterialTheme.colorScheme.surfaceContainerLow,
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
                enabled = !busy,
                shape = RoundedCornerShape(14.dp),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
                modifier = Modifier.weight(1f).heightIn(min = 44.dp),
            ) {
                Text(
                    when {
                        decision.isCodex -> "Rivedi e avvia"
                        decision.isOutgoing -> "Rivedi bozza"
                        else -> "Rivedi"
                    },
                    maxLines = 1,
                )
            }
            if (!decision.isOutgoing) {
                FilledTonalIconButton(
                    onClick = onQuickApprove,
                    enabled = !busy,
                    modifier = Modifier.size(44.dp),
                ) {
                    Icon(Icons.Rounded.Check, contentDescription = "Approva ${decision.typeLabel}")
                }
            }
            OutlinedIconButton(
                onClick = onQuickReject,
                enabled = !busy,
                border = BorderStroke(1.dp, ext.subtleBorder),
                modifier = Modifier.size(44.dp),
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

    ToroCard(modifier = modifier.fillMaxWidth()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                "Proposte collegate (${items.size})",
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.weight(1f),
            )
            items.firstOrNull()?.projectSlug?.let { slug ->
                Surface(shape = RoundedCornerShape(8.dp), color = MaterialTheme.colorScheme.primaryContainer) {
                    Text(
                        slug,
                        style = ToroMonoLabel,
                        color = MaterialTheme.colorScheme.onPrimaryContainer,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                    )
                }
            }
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
                    enabled = !busy,
                )
                Column(Modifier.weight(1f).padding(end = 6.dp)) {
                    Text(item.typeLabel, style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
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
                onClick = { onResolveGroup(chosen, true) },
                enabled = !busy && chosen.isNotEmpty(),
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier.weight(1f).heightIn(min = 44.dp),
            ) {
                Text("Approva (${chosen.size})")
            }
            OutlinedButton(
                onClick = { onResolveGroup(items, false) },
                enabled = !busy,
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier.heightIn(min = 44.dp),
            ) {
                Text("Scarta")
            }
        }
    }
}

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
    ToroCard(
        onClick = onOpen,
        borderColor = if (alert.isUrgent) ext.brass.copy(alpha = 0.55f) else ext.subtleBorder,
        modifier = modifier.fillMaxWidth().testTag("alertCard-${alert.id}"),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            if (alert.isUrgent) PriorityPill(if (alert.reason == "mention") "@Menzione" else "VIP", urgent = true)
            ChannelBadge(alert.platform)
            alert.projectSlugs.firstOrNull()?.let { slug ->
                Surface(shape = RoundedCornerShape(8.dp), color = MaterialTheme.colorScheme.secondaryContainer) {
                    Text(
                        slug,
                        style = ToroMonoLabel,
                        color = MaterialTheme.colorScheme.onSecondaryContainer,
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
                    )
                }
            }
            Spacer(Modifier.weight(1f))
            Text(
                formatDurationCompact(alert.waitingMs),
                style = ToroMonoLabel,
                color = if (alert.isUrgent) ext.brass else MaterialTheme.colorScheme.onSurfaceVariant,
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
                "“$quote”",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.8f),
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            FilledTonalButton(
                onClick = onDraft,
                enabled = !busy,
                shape = RoundedCornerShape(13.dp),
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                modifier = Modifier.heightIn(min = 42.dp),
            ) {
                Icon(Icons.Rounded.AutoAwesome, null, Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("Bozza AI")
            }
            OutlinedButton(
                onClick = onSnooze,
                enabled = !busy,
                shape = RoundedCornerShape(13.dp),
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                modifier = Modifier.heightIn(min = 42.dp),
            ) {
                Text("+2 h")
            }
            Spacer(Modifier.weight(1f))
            IconButton(onClick = onDone, enabled = !busy) {
                Icon(Icons.Rounded.Done, contentDescription = "Segna gestito ${alert.displayWho}")
            }
        }
    }
}

@Composable
private fun AllClearCard(
    nextReminder: Pair<String, String?>?,
    onAskToro: () -> Unit,
    onOpenReminders: () -> Unit,
) {
    ToroCard(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
        containerColor = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.45f),
    ) {
        PorticoMark(size = 28.dp, tint = MaterialTheme.colorScheme.primary)
        Spacer(Modifier.height(12.dp))
        Text("Tutto risolto.", style = MaterialTheme.typography.headlineMedium)
        Spacer(Modifier.height(4.dp))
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
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = onAskToro, shape = RoundedCornerShape(14.dp)) {
                Text("Chiedi a Toro")
            }
            OutlinedButton(onClick = onOpenReminders, shape = RoundedCornerShape(14.dp)) {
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
    onOpenChat: () -> Unit,
) {
    val ext = ToroThemeTokens.colors
    Column(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // Priority / Unread emails preview
        if (briefing.emails.isNotEmpty()) {
            ToroCard(onClick = onOpenEmails, contentPadding = PaddingValues(14.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Rounded.MailOutline, null, tint = ext.email, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Email da leggere", style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                    Text("${briefing.emails.size}", style = ToroMonoLabel, color = ext.email)
                }
                Spacer(Modifier.height(8.dp))
                briefing.emails.take(2).forEach { mail ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(vertical = 3.dp),
                    ) {
                        if (mail.priority || mail.isFlagged) {
                            Box(Modifier.size(7.dp).clip(CircleShape).background(ext.brass))
                            Spacer(Modifier.width(7.dp))
                        }
                        Column(Modifier.weight(1f)) {
                            Text(mail.subject, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(mail.fromAddr, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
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
                        LivePulseDot(
                            color = if (session.isRunning) ext.brass else ext.success,
                            size = 6.dp,
                            pulsing = session.isRunning,
                        )
                        Spacer(Modifier.width(8.dp))
                        Column(Modifier.weight(1f)) {
                            Text(session.title, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(
                                "${session.projectSlug} · ${if (session.isRunning) "in esecuzione" else session.status}",
                                style = ToroMonoLabel,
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
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                if (briefing.topReminders.isNotEmpty()) {
                    ToroCard(onClick = onOpenReminders, modifier = Modifier.weight(1f), contentPadding = PaddingValues(14.dp)) {
                        Text("PROMEMORIA", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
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
                    ToroCard(onClick = onOpenGoals, modifier = Modifier.weight(1f), contentPadding = PaddingValues(14.dp)) {
                        Text("OBIETTIVI", style = ToroMonoLabel, color = ext.brass)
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
private fun QuickToolsRow(onOpenHub: (String?) -> Unit) {
    val chips = listOf(
        Triple("emails", "Email", Icons.Rounded.MailOutline),
        Triple("notes", "Note", Icons.Rounded.EditNote),
        Triple("memories", "Memorie", Icons.Rounded.Psychology),
        Triple("goals", "Obiettivi", Icons.Rounded.Flag),
        Triple("contexts", "Chat e contesti", Icons.Rounded.Forum),
        Triple("rules", "Regole", Icons.Rounded.Tune),
    )
    LazyRow(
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
