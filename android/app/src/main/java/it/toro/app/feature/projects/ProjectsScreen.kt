package it.toro.app.feature.projects

import androidx.compose.animation.AnimatedContent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroMotion
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.CodexSessionSummary
import it.toro.app.data.ProjectOptionItem
import it.toro.app.data.formatTimestampCompact

private data class ProjectsDestination(val depth: Int, val id: String)

/** The page sliding away keeps showing what it had, although the model has already dropped it */
@Composable
private fun <T : Any> keepLast(value: T?): T? {
    val last = remember { arrayOfNulls<Any>(1) }
    if (value != null) last[0] = value
    @Suppress("UNCHECKED_CAST")
    return last[0] as T?
}

@Composable
fun ProjectsScreen(
    model: ProjectsViewModel,
    onOpenProjectChat: (String) -> Unit,
    onOpenProjectReminders: (String) -> Unit,
    modifier: Modifier = Modifier,
    bottomInset: Dp = 0.dp,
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

    val list = rememberLazyListState()
    val destination = when {
        state.selectedSessionId != null -> ProjectsDestination(2, state.selectedSessionId.orEmpty())
        state.selectedProjectSlug != null -> ProjectsDestination(1, state.selectedProjectSlug.orEmpty())
        else -> ProjectsDestination(0, "")
    }
    AnimatedContent(
        targetState = destination,
        transitionSpec = { ToroMotion.push(forward = targetState.depth >= initialState.depth) },
        modifier = modifier,
        label = "projectsDestination",
    ) { (depth, id) ->
        when (depth) {
            2 -> CodexSessionScreen(
                sessionId = id,
                detail = keepLast(state.sessionDetail?.takeIf { it.session.id == id }),
                isWorking = state.isWorking,
                onBack = model::closeSession,
                onRefresh = model::refreshActiveSession,
                onContinue = { prompt -> model.continueCodexSession(id, prompt) },
                onStopTurn = { turnId -> model.cancelActiveTurn(id, turnId) },
            )
            1 -> ProjectDetailScreen(
                slug = id,
                detail = keepLast(state.projectDetail?.takeIf { it.slug == id }),
                links = state.links.filter { it.projectSlug == id },
                linkableChats = state.linkableChats,
                isWorking = state.isWorking,
                onBack = model::closeProject,
                onRefresh = model::refresh,
                onOpenChat = { onOpenProjectChat(id) },
                onOpenReminders = { onOpenProjectReminders(id) },
                onOpenSession = model::openSession,
                onStartCodex = { prompt, worktree -> model.startCodexSession(id, prompt, worktree) },
                onLoadLinkableChats = model::loadLinkableChats,
                onLinkChat = { convId, autoTriage, notes -> model.linkChat(id, convId, autoTriage, notes) },
                onUnlinkChat = model::unlinkChat,
                onRemoveProject = { model.removeProject(id) },
                onOpenFile = { ctx, file -> model.openProjectFile(ctx, id, file) },
            )
            else -> Box(Modifier.fillMaxSize()) {
                ToroPullToRefresh(state.isLoading, model::refresh, Modifier.fillMaxSize()) {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize().testTag("projectsList"),
                        contentPadding = PaddingValues(bottom = bottomInset + 24.dp),
                        state = list,
                    ) {
                        item(key = "header") {
                                ToroScreenHeader(
                                    title = "Progetti",
                                    caption = "Cartelle, chat collegate e Codex",
                                    offline = state.isOffline,
                                    onRetry = model::refresh,
                                ) {
                                    IconButton({ showRegisterDialog = true }, Modifier.size(48.dp)) {
                                        Icon(Icons.Rounded.CreateNewFolder, "Registra progetto")
                                    }
                                    IconButton({ showHostCodexDialog = true }, Modifier.size(48.dp)) {
                                        Icon(Icons.Rounded.Terminal, "Avvia Codex su host")
                                    }
                                }
                                SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 8.dp)) {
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

                        if (!state.hasLoaded) {
                            item(key = "firstLoad") {
                                if (state.isOffline) ToroEmptyState(
                                    title = "Progetti non disponibili",
                                    subtitle = "Toro non risponde e sul telefono non c’è ancora una copia dei progetti.",
                                    icon = Icons.Rounded.CloudOff,
                                    actionLabel = "Riprova",
                                    onAction = model::refresh,
                                ) else ToroSkeleton(rowHeight = 124.dp, modifier = Modifier.padding(horizontal = 16.dp, vertical = 5.dp))
                            }
                        } else if (tab == 0) {
                            if (state.registeredProjects.isEmpty() && state.discoveredFolders.isEmpty()) {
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
                                        modifier = Modifier.animateItem().padding(top = 14.dp),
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
                                            Spacer(Modifier.width(12.dp))
                                            FilledTonalButton(
                                                onClick = { haptics.confirm(); model.resolveOrRegisterProject(folder.slug) },
                                                enabled = !state.isWorking,
                                                shape = RoundedCornerShape(14.dp),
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
                            if (state.sessions.isEmpty()) {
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
            }
        }
    }

    // Shared by the three levels: a message must not disappear when a session opens
    Box(Modifier.fillMaxSize()) {
        SnackbarHost(
            snackbar,
            Modifier.align(Alignment.BottomCenter)
                .dockOrKeyboardPadding(if (destination.depth == 0) bottomInset else 0.dp)
                .padding(bottom = if (destination.depth == 2) 72.dp else 4.dp),
        )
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
        borderColor = if (runningWorkers > 0) ext.filetto else ext.subtleBorder,
        modifier = modifier.fillMaxWidth().testTag("projectCard-${project.slug}"),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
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
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            FilledTonalIconButton(onClick = onOpenChat, modifier = Modifier.size(48.dp)) {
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
                ToroCaption(if (linkedCount == 1) "1 chat collegata" else "$linkedCount chat collegate")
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
        borderColor = if (session.isRunning) ext.filetto else ext.subtleBorder,
        modifier = modifier.fillMaxWidth(),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            LivePulseDot(
                color = if (session.isRunning) ext.accent else if (session.status == "failed") MaterialTheme.colorScheme.error else ext.success,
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
