package it.toro.app.feature.projects

import androidx.compose.animation.AnimatedContent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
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
import it.toro.app.ChatViewModel
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroMotion
import it.toro.app.core.ui.*
import it.toro.app.data.DecisionItem
import it.toro.app.data.ProjectOptionItem
import it.toro.app.data.WorkItem
import it.toro.app.data.WorkPhase
import it.toro.app.data.WorkSource
import it.toro.app.data.formatTimestampCompact
import it.toro.app.data.workItems
import it.toro.app.rememberChatFilePicker

private enum class ProjectsPage(val depth: Int) { List(0), AllWork(1), Project(1), Session(2), Thread(2) }

private data class ProjectsDestination(val page: ProjectsPage, val id: String = "")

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
    chats: ChatViewModel,
    /** Proposals waiting for Edoardo, of every project */
    decisions: List<DecisionItem>,
    onOpenDecision: (String) -> Unit,
    /** What happened to a proposal opened from here, and its acknowledgement */
    decisionNotice: String?,
    onDecisionNoticeShown: () -> Unit,
    onOpenProjectChat: (String) -> Unit,
    onOpenProjectReminders: (String) -> Unit,
    modifier: Modifier = Modifier,
    bottomInset: Dp = 0.dp,
) {
    val state by model.state.collectAsState()
    val snackbar = remember { SnackbarHostState() }
    val pickFiles = rememberChatFilePicker(chats)
    var showRegisterDialog by rememberSaveable { mutableStateOf(false) }
    var showHostCodexDialog by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(state.notice) {
        val msg = state.notice ?: return@LaunchedEffect
        snackbar.showSnackbar(msg, duration = SnackbarDuration.Short)
        model.dismissNotice()
    }
    LaunchedEffect(decisionNotice) {
        val msg = decisionNotice ?: return@LaunchedEffect
        snackbar.showSnackbar(msg, duration = SnackbarDuration.Short)
        onDecisionNoticeShown()
    }

    val work = remember(state.t3Threads, state.sessions) { workItems(state.t3Threads, state.sessions) }
    val isT3Busy = state.t3Threads.any { it.phase.isOpen } || state.projectThreads.orEmpty().any { it.phase.isOpen } ||
        state.threadDetail?.thread?.phase?.isOpen == true
    PollWhile(isT3Busy, everyMs = if (state.selectedThreadId != null) 5_000L else 10_000L, action = model::pollThreads)

    val openWork: (WorkItem) -> Unit = { item ->
        if (item.source == WorkSource.T3) model.openThread(item.id) else model.openSession(item.id)
    }

    val list = rememberLazyListState()
    val sessionId = state.selectedSessionId
    val threadId = state.selectedThreadId
    val projectSlug = state.selectedProjectSlug
    val destination = when {
        sessionId != null -> ProjectsDestination(ProjectsPage.Session, sessionId)
        threadId != null -> ProjectsDestination(ProjectsPage.Thread, threadId)
        projectSlug != null -> ProjectsDestination(ProjectsPage.Project, projectSlug)
        state.isWorkOpen -> ProjectsDestination(ProjectsPage.AllWork)
        else -> ProjectsDestination(ProjectsPage.List)
    }
    AnimatedContent(
        targetState = destination,
        transitionSpec = { ToroMotion.push(forward = targetState.page.depth >= initialState.page.depth) },
        modifier = modifier,
        label = "projectsDestination",
    ) { (page, id) ->
        when (page) {
            ProjectsPage.Session -> CodexSessionScreen(
                sessionId = id,
                detail = keepLast(state.sessionDetail?.takeIf { it.session.id == id }),
                isWorking = state.isWorking,
                onBack = model::closeSession,
                onRefresh = model::refreshActiveSession,
                onContinue = { prompt -> model.continueCodexSession(id, prompt) },
                onStopTurn = { turnId -> model.cancelActiveTurn(id, turnId) },
            )
            ProjectsPage.Thread -> T3ThreadScreen(
                threadId = id,
                detail = keepLast(state.threadDetail?.takeIf { it.thread.threadId == id }),
                isWorking = state.isWorking,
                onBack = model::closeThread,
                onRefresh = model::refreshActiveThread,
                onSend = { text, onSent -> model.sendThreadMessage(id, text, onSent) },
                onAnswer = { requestId, answers -> model.answerThread(id, requestId, answers) },
                onStop = { model.stopThread(id) },
            )
            ProjectsPage.Project -> ProjectDetailScreen(
                slug = id,
                name = state.projects.firstOrNull { it.slug == id }?.name ?: id,
                detail = keepLast(state.projectDetail?.takeIf { it.slug == id }),
                thread = remember(id) { chats.thread(id) },
                decisions = decisions.filter { it.projectSlug == id },
                work = remember(state.projectThreads, state.t3Threads, state.sessions, state.projectDetail) { state.projectWork(id) },
                t3Access = state.t3Access,
                links = state.links.filter { it.projectSlug == id },
                linkableChats = state.linkableChats,
                isWorking = state.isWorking,
                onBack = model::closeProject,
                onRefresh = model::refresh,
                onOpenChat = { onOpenProjectChat(id) },
                onPickFiles = { pickFiles(id) },
                onOpenDecision = onOpenDecision,
                onOpenWork = openWork,
                onOpenReminders = { onOpenProjectReminders(id) },
                onStartCodex = { prompt, worktree -> model.startCodexSession(id, prompt, worktree) },
                onLoadLinkableChats = model::loadLinkableChats,
                onLinkChat = { convId, autoTriage, notes -> model.linkChat(id, convId, autoTriage, notes) },
                onUnlinkChat = model::unlinkChat,
                onRemoveProject = { model.removeProject(id) },
                onOpenFile = { ctx, file -> model.openProjectFile(ctx, id, file) },
            )
            ProjectsPage.AllWork -> AllWorkScreen(
                work = work,
                access = state.t3Access,
                isLoading = state.isLoading,
                onBack = model::closeWork,
                onRefresh = model::refresh,
                onOpen = openWork,
                onNewHostSession = { showHostCodexDialog = true },
            )
            ProjectsPage.List -> Box(Modifier.fillMaxSize()) {
                ToroPullToRefresh(state.isLoading, model::refresh, Modifier.fillMaxSize()) {
                    ProjectList(
                        state = state,
                        work = work,
                        list = list,
                        bottomInset = bottomInset,
                        onRefresh = model::refresh,
                        onRegister = { showRegisterDialog = true },
                        onRegisterFolder = { model.resolveOrRegisterProject(it) },
                        onOpenProject = model::openProject,
                        onOpenProjectChat = onOpenProjectChat,
                        onOpenWork = openWork,
                        onOpenAllWork = model::openWork,
                    )
                }
                StatusBarScrim(Modifier.align(Alignment.TopCenter))
            }
        }
    }

    // Shared by every page: a message must not disappear when a session opens
    Box(Modifier.fillMaxSize()) {
        val hasComposer = destination.page.depth == 2 || destination.page == ProjectsPage.Project
        SnackbarHost(
            snackbar,
            Modifier.align(Alignment.BottomCenter)
                .dockOrKeyboardPadding(if (destination.page == ProjectsPage.List) bottomInset else 0.dp)
                .padding(bottom = if (hasComposer) 72.dp else 4.dp),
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

/** Work that is going on, then the projects. Everything about one project is one tap further. */
@Composable
private fun ProjectList(
    state: ProjectsUiState,
    work: List<WorkItem>,
    list: LazyListState,
    bottomInset: Dp,
    onRefresh: () -> Unit,
    onRegister: () -> Unit,
    onRegisterFolder: (String) -> Unit,
    onOpenProject: (String) -> Unit,
    onOpenProjectChat: (String) -> Unit,
    onOpenWork: (WorkItem) -> Unit,
    onOpenAllWork: () -> Unit,
) {
    val haptics = rememberToroHaptics()
    var showFolders by rememberSaveable { mutableStateOf(false) }
    val openWork = remember(work) { work.filter { it.phase.isOpen } }
    val latestWork = remember(work) {
        work.filter { it.projectSlug != null }.groupBy { it.projectSlug }.mapValues { (_, items) -> items.first() }
    }
    // The projects he is working on come first; the others keep the order of the server
    val projects = remember(state.projects, latestWork) {
        state.registeredProjects.sortedByDescending { latestWork[it.slug]?.updatedMs ?: 0L }
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize().testTag("projectsList"),
        contentPadding = PaddingValues(bottom = bottomInset + 24.dp),
        state = list,
    ) {
        item(key = "header") {
            ToroScreenHeader(
                title = "Progetti",
                caption = when (val waiting = openWork.count { it.phase == WorkPhase.NeedsAnswer }) {
                    0 -> "Apri un progetto e scrivi cosa ti serve"
                    1 -> "Un lavoro aspetta una tua risposta"
                    else -> "$waiting lavori aspettano una tua risposta"
                },
                offline = state.isOffline,
                onRetry = onRefresh,
            ) {
                IconButton(onRegister, Modifier.size(48.dp)) { Icon(Icons.Rounded.Add, "Aggiungi progetto") }
            }
        }

        if (!state.hasLoaded) {
            item(key = "firstLoad") {
                if (state.isOffline) ToroEmptyState(
                    title = "Progetti non disponibili",
                    subtitle = "Toro non risponde e sul telefono non c’è ancora una copia dei progetti.",
                    icon = Icons.Rounded.CloudOff,
                    actionLabel = "Riprova",
                    onAction = onRefresh,
                ) else ToroSkeleton(rowHeight = 84.dp, modifier = Modifier.padding(horizontal = 16.dp, vertical = 5.dp))
            }
            return@LazyColumn
        }

        item(key = "workHeader") {
            ToroSectionHeader(
                title = "In corso",
                count = openWork.size,
                trailing = { TextButton(onClick = onOpenAllWork, Modifier.heightIn(min = 48.dp)) { Text("Tutti i lavori") } },
            )
        }
        item(key = "workNote") {
            WorkNote(
                state.t3Access, isEmpty = openWork.isEmpty(), emptyText = "Nessun lavoro in corso.",
                modifier = Modifier.padding(horizontal = 20.dp).padding(bottom = 4.dp),
            )
        }
        items(openWork, key = { it.key }) { item ->
            WorkRow(
                item,
                onClick = { haptics.tap(); onOpenWork(item) },
                showProject = true,
                modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 5.dp),
            )
        }

        item(key = "projectsHeader") {
            ToroSectionHeader(title = "I tuoi progetti", modifier = Modifier.padding(top = 12.dp))
        }
        if (projects.isEmpty()) {
            item(key = "emptyProjects") {
                ToroEmptyState(
                    title = "Nessun progetto",
                    subtitle = "Aggiungi una cartella del server: Toro ne userà codice, file e chat collegate.",
                    icon = Icons.Rounded.FolderOpen,
                    actionLabel = "Aggiungi progetto",
                    onAction = onRegister,
                )
            }
        }
        items(projects, key = { "reg-${it.slug}" }) { project ->
            ProjectCard(
                project = project,
                latest = latestWork[project.slug],
                onOpen = { haptics.tap(); onOpenProject(project.slug) },
                onOpenChat = { haptics.tap(); onOpenProjectChat(project.slug) },
                modifier = Modifier.animateItem().padding(horizontal = 16.dp, vertical = 5.dp),
            )
        }

        if (state.discoveredFolders.isNotEmpty()) {
            item(key = "foldersToggle") {
                DisclosureRow(
                    title = "Altre cartelle sul server",
                    summary = "${state.discoveredFolders.size} non ancora aggiunte",
                    icon = Icons.Rounded.FolderOpen,
                    expanded = showFolders,
                    onToggle = { showFolders = !showFolders },
                    modifier = Modifier.padding(top = 12.dp),
                )
            }
            if (showFolders) items(state.discoveredFolders, key = { "disc-${it.rootPath}" }) { folder ->
                ListItem(
                    headlineContent = { Text(folder.name) },
                    supportingContent = {
                        Text(folder.rootPath, style = ToroMonoLabel, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    },
                    trailingContent = {
                        FilledTonalButton(
                            onClick = { haptics.confirm(); onRegisterFolder(folder.slug) },
                            enabled = !state.isWorking,
                            modifier = Modifier.heightIn(min = 48.dp),
                        ) { Text("Aggiungi") }
                    },
                    colors = ListItemDefaults.colors(containerColor = MaterialTheme.colorScheme.background),
                    modifier = Modifier.animateItem(),
                )
            }
        }
    }
}

@Composable
private fun ProjectCard(
    project: ProjectOptionItem,
    latest: WorkItem?,
    onOpen: () -> Unit,
    onOpenChat: () -> Unit,
    modifier: Modifier = Modifier,
) {
    ToroCard(
        onClick = onOpen,
        contentPadding = PaddingValues(start = 16.dp, end = 8.dp, top = 12.dp, bottom = 12.dp),
        modifier = modifier.fillMaxWidth().testTag("projectCard-${project.slug}"),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(project.name, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                val line = if (latest == null) project.description
                else "${latest.statusLabel} · ${formatTimestampCompact(latest.updatedAt)}\n${latest.title}"
                if (line.isNotBlank()) {
                    Spacer(Modifier.height(2.dp))
                    Text(
                        line,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            IconButton(onClick = onOpenChat, modifier = Modifier.size(48.dp)) {
                Icon(Icons.Rounded.ChatBubbleOutline, contentDescription = "Apri chat di ${project.name}")
            }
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
        title = { Text("Aggiungi progetto") },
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
            ) { Text("Aggiungi") }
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
