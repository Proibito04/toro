package it.toro.app.feature.projects

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.CodexSessionSummary
import it.toro.app.data.ProjectOptionItem
import it.toro.app.data.formatTimestampCompact

@Composable
fun ProjectsScreen(
    model: ProjectsViewModel,
    onOpenProjectChat: (String) -> Unit,
    onOpenProjectReminders: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by model.state.collectAsState()
    val haptics = rememberToroHaptics()
    val snackbar = remember { SnackbarHostState() }
    var tab by rememberSaveable { mutableIntStateOf(0) } // 0 = Projects, 1 = Sessions
    var showRegisterDialog by rememberSaveable { mutableStateOf(false) }
    var showHostCodexDialog by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(state.notice) {
        val msg = state.notice ?: return@LaunchedEffect
        snackbar.showSnackbar(msg, duration = SnackbarDuration.Short)
        model.dismissNotice()
    }

    // Priority navigation: Codex Session Detail -> Project Detail -> Projects List
    if (state.selectedSessionId != null) {
        CodexSessionScreen(
            sessionId = state.selectedSessionId!!,
            detail = state.sessionDetail,
            isWorking = state.isWorking,
            onBack = model::closeSession,
            onRefresh = model::refreshActiveSession,
            onContinue = { prompt -> model.continueCodexSession(state.selectedSessionId!!, prompt) },
            onStopTurn = { turnId -> model.cancelActiveTurn(state.selectedSessionId!!, turnId) },
            modifier = modifier,
        )
        return
    }

    if (state.selectedProjectSlug != null) {
        ProjectDetailScreen(
            slug = state.selectedProjectSlug!!,
            detail = state.projectDetail,
            links = state.links.filter { it.projectSlug == state.selectedProjectSlug },
            linkableChats = state.linkableChats,
            isWorking = state.isWorking,
            onBack = model::closeProject,
            onRefresh = model::refresh,
            onOpenChat = { onOpenProjectChat(state.selectedProjectSlug!!) },
            onOpenReminders = { onOpenProjectReminders(state.selectedProjectSlug!!) },
            onOpenSession = model::openSession,
            onStartCodex = { prompt, worktree ->
                model.startCodexSession(state.selectedProjectSlug, prompt, worktree)
            },
            onLoadLinkableChats = model::loadLinkableChats,
            onLinkChat = { convId, autoTriage, notes ->
                model.linkChat(state.selectedProjectSlug!!, convId, autoTriage, notes)
            },
            onUnlinkChat = model::unlinkChat,
            onRemoveProject = { model.removeProject(state.selectedProjectSlug!!) },
            onOpenFile = { ctx, file -> model.openProjectFile(ctx, state.selectedProjectSlug!!, file) },
            modifier = modifier,
        )
        return
    }

    Box(modifier.fillMaxSize()) {
        PullToRefreshBox(
            isRefreshing = state.isLoading && state.isReady,
            onRefresh = { haptics.tick(); model.refresh() },
            modifier = Modifier.fillMaxSize(),
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxSize().testTag("projectsList"),
                contentPadding = PaddingValues(bottom = 112.dp),
            ) {
                item(key = "header") {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .statusBarsPadding()
                            .padding(start = 20.dp, end = 12.dp, top = 14.dp, bottom = 8.dp)
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(
                                    "WORKSPACE & CODEX",
                                    style = ToroMonoLabel,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                Spacer(Modifier.height(2.dp))
                                Text(
                                    "Progetti",
                                    style = MaterialTheme.typography.displaySmall,
                                    modifier = Modifier.semantics { heading() },
                                )
                            }
                            IconButton(onClick = { showRegisterDialog = true }) {
                                Icon(Icons.Rounded.CreateNewFolder, "Registra progetto")
                            }
                            IconButton(onClick = { showHostCodexDialog = true }) {
                                Icon(Icons.Rounded.Terminal, "Avvia Codex su host")
                            }
                        }
                        Spacer(Modifier.height(10.dp))
                        SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(end = 8.dp)) {
                            SegmentedButton(
                                selected = tab == 0,
                                onClick = { haptics.tick(); tab = 0 },
                                shape = SegmentedButtonDefaults.itemShape(0, 2),
                                label = { Text("Progetti (${state.registeredProjects.size})") },
                            )
                            SegmentedButton(
                                selected = tab == 1,
                                onClick = { haptics.tick(); tab = 1 },
                                shape = SegmentedButtonDefaults.itemShape(1, 2),
                                label = { Text("Codex (${state.sessions.size})") },
                            )
                        }
                    }
                }

                if (state.isOffline) {
                    item(key = "offline") {
                        OfflineNoticePill("Copia locale · dati da aggiornare", model::refresh)
                    }
                }

                if (tab == 0) {
                    if (state.registeredProjects.isEmpty() && state.discoveredFolders.isEmpty() && state.isReady) {
                        item(key = "emptyProjects") {
                            ToroEmptyState(
                                title = "Nessun progetto registrato",
                                subtitle = "Registra una cartella locale del server Toro per collegare chat, file e sessioni Codex.",
                                icon = Icons.Rounded.FolderOpen,
                                actionLabel = "Registra progetto",
                                onAction = { showRegisterDialog = true },
                            )
                        }
                    }

                    items(state.registeredProjects, key = { "reg-${it.slug}" }) { project ->
                        val linkedCount = state.links.count { it.projectSlug == project.slug }
                        val runningCount = state.sessions.count { it.projectSlug == project.slug && it.isRunning }
                        RegisteredProjectCard(
                            project = project,
                            linkedCount = linkedCount,
                            runningWorkers = runningCount,
                            onOpen = { haptics.tap(); model.openProject(project.slug) },
                            onOpenChat = { haptics.tap(); onOpenProjectChat(project.slug) },
                            modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 5.dp),
                        )
                    }

                    if (state.discoveredFolders.isNotEmpty()) {
                        item(key = "discoveredHeader") {
                            ToroSectionHeader(
                                title = "Cartelle rilevate sul server",
                                count = state.discoveredFolders.size,
                                modifier = Modifier.padding(top = 14.dp),
                            )
                        }
                        items(state.discoveredFolders, key = { "disc-${it.slug}" }) { folder ->
                            ToroCard(
                                modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 4.dp),
                                contentPadding = PaddingValues(14.dp),
                            ) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Column(Modifier.weight(1f)) {
                                        Text(folder.slug, style = MaterialTheme.typography.titleSmall)
                                        Text(
                                            folder.rootPath,
                                            style = ToroMonoLabel,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    FilledTonalButton(
                                        onClick = { haptics.confirm(); model.resolveOrRegisterProject(folder.slug) },
                                        enabled = !state.isWorking,
                                        shape = RoundedCornerShape(12.dp),
                                    ) {
                                        Icon(Icons.Rounded.Add, null, Modifier.size(16.dp))
                                        Spacer(Modifier.width(4.dp))
                                        Text("Registra")
                                    }
                                }
                            }
                        }
                    }
                } else {
                    if (state.sessions.isEmpty() && state.isReady) {
                        item(key = "emptySessions") {
                            ToroEmptyState(
                                title = "Nessuna sessione Codex",
                                subtitle = "Avvia una sessione da un progetto, dall'host o approvando una proposta in Oggi.",
                                icon = Icons.Rounded.Terminal,
                                actionLabel = "Nuova sessione",
                                onAction = { showHostCodexDialog = true },
                            )
                        }
                    }
                    items(state.sessions, key = { "ses-${it.id}" }) { session ->
                        SessionListCard(
                            session = session,
                            onClick = { haptics.tap(); model.openSession(session.id) },
                            modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 5.dp),
                        )
                    }
                }
            }
        }

        StatusBarScrim(Modifier.align(Alignment.TopCenter))

        SnackbarHost(snackbar, modifier = Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(bottom = 90.dp))
    }

    if (showRegisterDialog) {
        RegisterProjectDialog(
            busy = state.isWorking,
            onDismiss = { showRegisterDialog = false },
            onRegister = { name, path ->
                showRegisterDialog = false
                model.resolveOrRegisterProject(name, path.takeIf(String::isNotBlank))
            },
        )
    }

    if (showHostCodexDialog) {
        StartCodexDialog(
            projectSlug = null,
            busy = state.isWorking,
            onDismiss = { showHostCodexDialog = false },
            onStart = { prompt, worktree ->
                showHostCodexDialog = false
                model.startCodexSession(null, prompt, worktree)
            },
        )
    }
}

@Composable
private fun RegisteredProjectCard(
    project: ProjectOptionItem,
    linkedCount: Int,
    runningWorkers: Int,
    onOpen: () -> Unit,
    onOpenChat: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val ext = ToroThemeTokens.colors
    ToroCard(
        onClick = onOpen,
        borderColor = if (runningWorkers > 0) ext.brass.copy(alpha = 0.6f) else ext.subtleBorder,
        modifier = modifier.fillMaxWidth().testTag("projectCard-${project.slug}"),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = MaterialTheme.colorScheme.primaryContainer,
            ) {
                Icon(
                    Icons.Rounded.FolderCopy,
                    null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.padding(10.dp).size(20.dp),
                )
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(project.name, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (runningWorkers > 0) {
                        PriorityPill("$runningWorkers attivi", urgent = true)
                    }
                }
                Text(
                    project.slug,
                    style = ToroMonoLabel,
                    color = MaterialTheme.colorScheme.primary,
                )
            }
            FilledTonalIconButton(onClick = onOpenChat, modifier = Modifier.size(44.dp)) {
                Icon(Icons.Rounded.ChatBubbleOutline, contentDescription = "Apri chat di ${project.slug}", modifier = Modifier.size(19.dp))
            }
        }
        if (project.description.isNotBlank()) {
            Spacer(Modifier.height(8.dp))
            Text(
                project.description,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Spacer(Modifier.height(8.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                project.rootPath,
                style = ToroMonoLabel,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (linkedCount > 0) {
                Text("$linkedCount chat", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
            }
        }
    }
}

@Composable
internal fun SessionListCard(
    session: CodexSessionSummary,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val ext = ToroThemeTokens.colors
    ToroCard(
        onClick = onClick,
        borderColor = if (session.isRunning) ext.brass.copy(alpha = 0.65f) else ext.subtleBorder,
        modifier = modifier.fillMaxWidth(),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            LivePulseDot(
                color = if (session.isRunning) ext.brass else if (session.status == "failed") MaterialTheme.colorScheme.error else ext.success,
                size = 7.dp,
                pulsing = session.isRunning,
            )
            Text(session.projectSlug, style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
            Text("·", style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(session.id, style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Spacer(Modifier.weight(1f))
            Text(formatTimestampCompact(session.updatedAt), style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Spacer(Modifier.height(6.dp))
        Text(session.title, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (session.lastResponse.isNotBlank()) {
            Spacer(Modifier.height(4.dp))
            Text(
                session.lastResponse,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun RegisterProjectDialog(
    busy: Boolean,
    onDismiss: () -> Unit,
    onRegister: (name: String, path: String) -> Unit,
) {
    var name by rememberSaveable { mutableStateOf("") }
    var path by rememberSaveable { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Registra progetto") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("Nome o slug") },
                    placeholder = { Text("es. toro-web") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = path,
                    onValueChange = { path = it },
                    label = { Text("Percorso sul server (opzionale)") },
                    placeholder = { Text("es. ~/projects/toro-web") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        },
        confirmButton = {
            Button(
                onClick = { onRegister(name, path) },
                enabled = !busy && name.isNotBlank(),
            ) { Text("Registra") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Annulla") }
        },
    )
}

@Composable
internal fun StartCodexDialog(
    projectSlug: String?,
    busy: Boolean,
    onDismiss: () -> Unit,
    onStart: (prompt: String, useWorktree: Boolean) -> Unit,
) {
    var prompt by rememberSaveable { mutableStateOf("") }
    var useWorktree by rememberSaveable { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (projectSlug != null) "Avvia Codex · $projectSlug" else "Avvia Codex su host") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = prompt,
                    onValueChange = { prompt = it },
                    label = { Text("Istruzione per Codex") },
                    placeholder = { Text("Descrivi il compito o il bug da analizzare…") },
                    minLines = 3,
                    maxLines = 8,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (projectSlug != null) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked = useWorktree, onCheckedChange = { useWorktree = it })
                        Text("Usa git worktree isolato", style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        },
        confirmButton = {
            Button(
                onClick = { onStart(prompt, useWorktree) },
                enabled = !busy && prompt.isNotBlank(),
            ) { Text("Avvia") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Annulla") }
        },
    )
}
