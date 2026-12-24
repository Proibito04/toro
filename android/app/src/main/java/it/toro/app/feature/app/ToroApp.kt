package it.toro.app.feature.app

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Chat
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewmodel.compose.viewModel
import it.toro.app.*
import it.toro.app.core.chatgpt.OpenChatgptEffect
import it.toro.app.core.network.ConnectionState
import it.toro.app.core.network.LiveTopic
import it.toro.app.core.network.ToroEventStream
import it.toro.app.core.theme.ToroMotion
import it.toro.app.core.ui.DockTab
import it.toro.app.core.ui.DockHeight
import it.toro.app.core.ui.ToroDock
import it.toro.app.data.workItems
import it.toro.app.data.RunNews
import it.toro.app.data.isOpaqueId
import it.toro.app.feature.automations.AutomationsScreen
import it.toro.app.feature.automations.AutomationsViewModel
import it.toro.app.feature.email.EmailViewModel
import it.toro.app.feature.hub.HubHostScreen
import it.toro.app.feature.hub.HubViewModel
import it.toro.app.feature.login.LoginScreen
import it.toro.app.feature.login.LoginViewModel
import it.toro.app.feature.login.SecureWindow
import it.toro.app.feature.onboarding.ConnectScreen
import it.toro.app.feature.projects.ProjectsScreen
import it.toro.app.feature.projects.ProjectsViewModel
import it.toro.app.feature.runs.RunScreen
import it.toro.app.feature.runs.RunViewModel
import it.toro.app.feature.today.ActiveDecisionSheet
import it.toro.app.feature.today.TodayScreen
import it.toro.app.feature.today.TodayViewModel
import it.toro.app.core.notifications.ToroNotifications
import it.toro.app.widget.ToroRemindersWidget
import kotlinx.coroutines.CancellationException

data class DeepLinkTarget(val kind: String, val id: String)

/** What fills the screen, from the main tabs to the pages that cover them */
private enum class Page { Tabs, Hub, Automations, Run, Login }

@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun ToroRootApp(
    api: ToroApi,
    eventStream: ToroEventStream,
    pendingShare: SharedInput?,
    onClearShare: () -> Unit,
    pendingDeepLink: DeepLinkTarget?,
    onClearDeepLink: () -> Unit,
    onReady: () -> Unit = {},
) {
    val configured by api.isConfigured.collectAsState()
    val appContext = LocalContext.current.applicationContext

    AnimatedContent(
        targetState = configured,
        modifier = Modifier.semantics { testTagsAsResourceId = true },
        transitionSpec = { fadeIn(ToroMotion.fastTween(220)) togetherWith fadeOut(ToroMotion.fastTween(160)) },
        label = "authShell",
    ) { isReady ->
        if (!isReady) {
            LaunchedEffect(Unit) { onReady() }
            ConnectScreen(
                api = api,
                onConnected = {
                    eventStream.restart()
                    ToroRemindersWidget.requestUpdate(appContext, fetchRemote = true)
                },
            )
        } else {
            ToroMainShell(
                api = api,
                eventStream = eventStream,
                pendingShare = pendingShare,
                onClearShare = onClearShare,
                pendingDeepLink = pendingDeepLink,
                onClearDeepLink = onClearDeepLink,
                onReady = onReady,
            )
        }
    }
}

@Composable
private fun ToroMainShell(
    api: ToroApi,
    eventStream: ToroEventStream,
    pendingShare: SharedInput?,
    onClearShare: () -> Unit,
    pendingDeepLink: DeepLinkTarget?,
    onClearDeepLink: () -> Unit,
    onReady: () -> Unit,
) {
    val factory = remember(api) {
        object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>): T = when (modelClass) {
                TodayViewModel::class.java -> TodayViewModel(api) as T
                ChatViewModel::class.java -> ChatViewModel(api) as T
                ProjectsViewModel::class.java -> ProjectsViewModel(api) as T
                ReminderViewModel::class.java -> ReminderViewModel(api) as T
                HubViewModel::class.java -> HubViewModel(api) as T
                EmailViewModel::class.java -> EmailViewModel(api) as T
                LoginViewModel::class.java -> LoginViewModel(api) as T
                RunViewModel::class.java -> RunViewModel(api) as T
                AutomationsViewModel::class.java -> AutomationsViewModel(api) as T
                else -> error("Unknown ViewModel: $modelClass")
            }
        }
    }

    val todayVm: TodayViewModel = viewModel(factory = factory)
    val chatVm: ChatViewModel = viewModel(factory = factory)
    val projectsVm: ProjectsViewModel = viewModel(factory = factory)
    val reminderVm: ReminderViewModel = viewModel(factory = factory)
    val hubVm: HubViewModel = viewModel(factory = factory)
    val emailVm: EmailViewModel = viewModel(factory = factory)
    val loginVm: LoginViewModel = viewModel(factory = factory)
    val runVm: RunViewModel = viewModel(factory = factory)
    val automationsVm: AutomationsViewModel = viewModel(factory = factory)

    val todayState by todayVm.state.collectAsState()
    val projectsState by projectsVm.state.collectAsState()
    val reminderState by reminderVm.state.collectAsState()
    val loginState by loginVm.state.collectAsState()
    val runState by runVm.state.collectAsState()
    val automations by automationsVm.state.collectAsState()
    var workflowRequests by remember { mutableStateOf(emptyMap<String, String>()) }
    var workflowUpdates by remember { mutableIntStateOf(0) }
    val connectionState by eventStream.connectionState.collectAsState()
    val appContext = LocalContext.current.applicationContext

    var selectedTab by rememberSaveable { mutableIntStateOf(0) } // 0=Oggi, 1=Chat, 2=Progetti, 3=Promemoria
    var hubOpen by rememberSaveable { mutableStateOf(false) }
    var hubInitialSection by rememberSaveable { mutableStateOf<String?>(null) }
    // Chat or reminders opened from a project: going back returns to that project
    var openedFromProject by rememberSaveable { mutableStateOf(false) }
    var reminderComposerFocusNonce by rememberSaveable { mutableIntStateOf(0) }

    // Nothing is drawn until the local copy has been read (a few ms, behind the splash), so title,
    // cards and badges appear together instead of one after the other
    var firstScreenReady by remember { mutableStateOf(false) }
    if (todayState.isReady && projectsState.isReady && reminderState.isReady) firstScreenReady = true
    LaunchedEffect(firstScreenReady) {
        if (!firstScreenReady) return@LaunchedEffect
        // Let the restored content be composed and measured before the splash leaves
        repeat(2) { withFrameNanos { } }
        onReady()
    }
    LaunchedEffect(reminderVm) { reminderVm.refresh() }

    // Subscribe to real-time SSE events from Toro backend
    LaunchedEffect(eventStream) {
        eventStream.start()
        eventStream.events.collect { event ->
            when (event.topic) {
                LiveTopic.Connected -> {
                    runVm.refresh()
                    automationsVm.refresh()
                    todayVm.refresh()
                    projectsVm.refresh()
                    reminderVm.refresh()
                    ToroRemindersWidget.requestUpdate(appContext, fetchRemote = true)
                }
                LiveTopic.Jobs -> {
                    todayVm.refresh()
                    projectsVm.refresh()
                }
                LiveTopic.Runs -> {
                    todayVm.refreshJobs()
                    runVm.onNews(RunNews.read(event.payload))
                }
                LiveTopic.Workflows -> {
                    automationsVm.refresh()
                    todayVm.refreshJobs()
                    workflowUpdates++
                }
                LiveTopic.Decisions, LiveTopic.Alerts -> {
                    todayVm.refresh()
                    if (event.topic == LiveTopic.Decisions) {
                        emailVm.onDecisionsChanged()
                        automationsVm.refresh()
                    }
                }
                LiveTopic.Logins -> {
                    loginVm.refresh()
                    todayVm.refresh() // and with it the notification
                }
                LiveTopic.Reminders -> {
                    reminderVm.refresh()
                    todayVm.refresh()
                    ToroRemindersWidget.requestUpdate(appContext, fetchRemote = true)
                }
            }
        }
    }

    LaunchedEffect(runVm) {
        runVm.changed.collect {
            todayVm.refreshJobs()
            automationsVm.refresh()
        }
    }

    LaunchedEffect(automationsVm) {
        automationsVm.changed.collect {
            todayVm.refreshJobs()
            workflowUpdates++
        }
    }

    // Sign-in requests come and go with the rest of Today
    LaunchedEffect(loginVm, todayState.syncedAt) { loginVm.refresh() }
    LaunchedEffect(loginVm) {
        loginVm.handled.collect { key ->
            ToroNotifications.dismiss(appContext, key)
            todayVm.refresh()
        }
    }

    // An item handled elsewhere (reply from the phone, Telegram, Toro withdrew the draft) loses its notification
    LaunchedEffect(todayState.syncedAt, todayState.jobs.runs.attention, workflowUpdates) {
        if (todayState.syncedAt > 0L || workflowUpdates > 0) {
            try {
                workflowRequests = ToroNotifications.sync(appContext, api, forToday = true)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Offline: the next refresh or the background check catches up
            }
        }
    }

    // Cross-screen refresh when decisions or alerts change reminders/projects
    LaunchedEffect(todayVm) {
        todayVm.changes.collect {
            reminderVm.refresh()
            projectsVm.refresh()
            ToroRemindersWidget.requestUpdate(appContext, fetchRemote = true)
        }
    }

    // Keep Home Screen Reminders Widget synchronized whenever open reminders finish loading
    LaunchedEffect(reminderState.items, reminderState.filter.isDone, reminderState.filter.projectSlug, reminderState.filter.category) {
        if (!reminderState.filter.isDone && reminderState.filter.projectSlug == null && reminderState.filter.category == null && reminderState.isReady) {
            ToroRemindersWidget.requestUpdate(appContext, fetchRemote = false)
        }
    }

    // Handle notification & widget deep links
    LaunchedEffect(pendingDeepLink) {
        val target = pendingDeepLink ?: return@LaunchedEffect
        if (target.kind != "login") loginVm.leave()
        runVm.leave()
        automationsVm.leave()
        hubOpen = false
        openedFromProject = false
        when (target.kind) {
            "today" -> selectedTab = 0
            "decision" -> {
                selectedTab = 0
                if (target.id.isNotBlank()) todayVm.openDecision(target.id)
            }
            "alert" -> {
                selectedTab = 0
                if (target.id.isNotBlank()) todayVm.openAlert(target.id)
            }
            // Any app can send this link, so it only shows the request: "Accedi" is his
            "login" -> {
                selectedTab = 0
                if (target.id.isNotBlank()) loginVm.open(target.id)
            }
            // External intents may select a run. Only the owner can request a view or a control.
            "run" -> {
                selectedTab = 0
                todayVm.setShowJobs(false)
                if (isOpaqueId(target.id)) runVm.open(target.id)
            }
            "workflow" -> {
                selectedTab = 0
                todayVm.setShowJobs(false)
                automationsVm.fromNotification(target.id)
            }
            "session" -> {
                selectedTab = 2
                if (target.id.isNotBlank()) projectsVm.openSession(target.id, fromOutside = true)
            }
            "reminder" -> {
                selectedTab = 3
                if (target.id.isNotBlank()) reminderVm.select(reminderId = target.id) else reminderVm.refresh()
            }
            "reminders" -> {
                selectedTab = 3
                reminderVm.closeDetail()
                reminderVm.refresh()
            }
            "reminder_new" -> {
                selectedTab = 3
                reminderVm.closeDetail()
                reminderVm.refresh()
                reminderComposerFocusNonce++
            }
            "project" -> {
                selectedTab = 2
                if (target.id.isNotBlank()) projectsVm.openProject(target.id)
            }
        }
        onClearDeepLink()
    }

    // The bar stays in place on the main tabs, also behind the keyboard, and leaves only full-screen details
    val loginOpen = loginState.open != null
    val runOpen = runState.runId != null
    val inNestedView = hubOpen || loginOpen || runOpen || automations.open ||
        (selectedTab == 2 && projectsState.isNested) ||
        (selectedTab == 3 && reminderState.detail != null)
    val dockInset = DockHeight + WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    val tabStates = rememberSaveableStateHolder()
    BackHandler(enabled = selectedTab != 0 && !inNestedView) {
        if (openedFromProject && projectsState.selectedProjectSlug != null) {
            // The list goes back to all the reminders: the project's filter belonged to this visit
            if (selectedTab == 3) reminderVm.select()
            selectedTab = 2
        } else {
            selectedTab = 0
        }
        openedFromProject = false
    }

    val openRemindersCount = remember(reminderState.items, reminderState.filter.isDone) {
        if (reminderState.filter.isDone) 0 else reminderState.items.count { it.isOpen }
    }

    val todayCount = todayState.badgeCountWith(workflowRequests) + loginState.items.size
    val tabs = remember(todayCount, todayState.urgentCount, projectsState.sessions, projectsState.t3Threads, openRemindersCount) {
        val openWork = workItems(projectsState.t3Threads, projectsState.sessions).count { it.phase.isOpen }
        listOf(
            DockTab("today", "Oggi", Icons.Rounded.WbSunny, badgeCount = todayCount, badgeUrgent = todayState.urgentCount > 0, badgeDescription = "$todayCount in attesa"),
            DockTab("chat", "Chat", Icons.AutoMirrored.Rounded.Chat),
            DockTab("projects", "Progetti", Icons.Rounded.FolderCopy, badgeCount = openWork, badgeUrgent = openWork > 0, badgeDescription = "$openWork in corso"),
            DockTab("reminders", "Promemoria", Icons.Rounded.TaskAlt, badgeCount = openRemindersCount, badgeDescription = "$openRemindersCount aperti"),
        )
    }

    Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
        if (!firstScreenReady) return@Box
        if (automations.open || todayState.activeDecision?.locked == true) SecureWindow()
        AnimatedContent(
            targetState = when {
                loginOpen -> Page.Login
                runOpen -> Page.Run
                automations.open -> Page.Automations
                hubOpen -> Page.Hub
                else -> Page.Tabs
            },
            transitionSpec = { ToroMotion.push(forward = targetState > initialState) },
            label = "page",
        ) { page ->
            if (page == Page.Login) LoginScreen(loginVm, onDone = loginVm::leave)
            else if (page == Page.Run) RunScreen(runVm, onDone = runVm::leave, onSignIn = loginVm::open,
                connectionState = connectionState)
            else if (page == Page.Automations) AutomationsScreen(
                state = automations,
                live = connectionState == ConnectionState.Live,
                runs = todayState.jobs.runs,
                onBack = automationsVm::back,
                onRefresh = automationsVm::refresh,
                onSelect = automationsVm::history,
                onChecklist = automationsVm::checklist,
                onSupervise = runVm::open,
                onLogin = loginVm::open,
                onAct = automationsVm::act,
            )
            else if (page == Page.Hub) HubHostScreen(
                api = api,
                model = hubVm,
                emails = emailVm,
                initialSection = hubInitialSection,
                onBack = {
                    hubOpen = false
                    hubInitialSection = null
                    todayVm.refresh() // emails read or drafted meanwhile
                },
                onOpenDecision = todayVm::openDecision,
                decisionNotice = todayState.notice,
                onDecisionNoticeShown = todayVm::dismissNotice,
                onOpenAutomations = automationsVm::open,
                onDisconnected = {
                    hubOpen = false
                    eventStream.stop()
                    ToroRemindersWidget.requestUpdate(appContext, fetchRemote = false)
                },
            )
            else AnimatedContent(
                targetState = selectedTab,
                transitionSpec = { ToroMotion.switch() },
                label = "mainTab",
            ) { tab ->
                tabStates.SaveableStateProvider(tab) { when (tab) {
                    0 -> TodayScreen(
                        model = todayVm,
                        connectionState = connectionState,
                        onOpenChat = { slug ->
                            chatVm.select(slug)
                            selectedTab = 1
                        },
                        onOpenProject = { slug ->
                            projectsVm.openProject(slug)
                            selectedTab = 2
                        },
                        onOpenSession = { sid ->
                            projectsVm.openSession(sid, fromOutside = true)
                            selectedTab = 2
                        },
                        onOpenReminders = { selectedTab = 3 },
                        onOpenHub = { section ->
                            if (section == "automations") automationsVm.open()
                            else {
                                hubInitialSection = section
                                hubOpen = true
                            }
                        },
                        workflowRequests = workflowRequests,
                        onOpenWorkflow = automationsVm::fromNotification,
                        logins = loginState.items,
                        onOpenLogin = loginVm::open,
                        onOpenRun = runVm::open,
                        bottomInset = dockInset,
                    )
                    1 -> ChatPage(
                        model = chatVm,
                        projects = projectsState.projectJsonList,
                        runs = todayState.jobs.runs,
                        onOpenRun = runVm::open,
                        onChanged = {
                            todayVm.refresh()
                            reminderVm.refresh()
                            projectsVm.refresh()
                        },
                        onDecisions = {
                            selectedTab = 0
                            todayVm.refresh()
                        },
                        bottomInset = dockInset,
                    )
                    2 -> ProjectsScreen(
                        model = projectsVm,
                        chats = chatVm,
                        decisions = todayState.openDecisions,
                        onOpenDecision = todayVm::openDecision,
                        decisionNotice = todayState.notice,
                        onDecisionNoticeShown = todayVm::dismissNotice,
                        onOpenProjectChat = { slug ->
                            chatVm.select(slug)
                            openedFromProject = true
                            selectedTab = 1
                        },
                        onOpenProjectReminders = { slug ->
                            reminderVm.select(projectSlug = slug)
                            openedFromProject = true
                            selectedTab = 3
                        },
                        bottomInset = dockInset,
                    )
                    else -> ReminderPage(
                        model = reminderVm,
                        onChanged = {
                            todayVm.refresh()
                            ToroRemindersWidget.requestUpdate(appContext, fetchRemote = true)
                        },
                        onAsk = { slug, question ->
                            chatVm.select(slug)
                            chatVm.selected.value.edit(question)
                            selectedTab = 1
                        },
                        bottomInset = dockInset,
                        focusComposerNonce = reminderComposerFocusNonce,
                    )
                } }
            }
        }

        LaunchedEffect(hubOpen) { if (!hubOpen) emailVm.close() }
        if (!loginOpen && !runOpen && !automations.open && (hubOpen || selectedTab == 2)) {
            // Today shows its own sheets; over the emails and a project only the proposal opened from there
            OpenChatgptEffect(todayState.chatgptLink, todayVm::chatgptOpened)
            ActiveDecisionSheet(todayVm, todayState) { sessionId ->
                // From a project, going back returns to it
                projectsVm.openSession(sessionId, fromOutside = hubOpen)
                hubOpen = false
                selectedTab = 2
            }
            val draftOpen = todayState.activeDecision != null
            var wasOpen by remember { mutableStateOf(false) }
            LaunchedEffect(draftOpen) {
                if (hubOpen && wasOpen && !draftOpen) emailVm.refreshOpen()
                wasOpen = draftOpen
            }
        }

        AnimatedVisibility(
            visible = !inNestedView,
            enter = fadeIn(ToroMotion.fastTween(140)),
            exit = fadeOut(ToroMotion.fastTween(90)),
            modifier = Modifier.align(Alignment.BottomCenter),
        ) {
            ToroDock(
                tabs = tabs,
                selectedIndex = selectedTab,
                onSelect = { idx ->
                    openedFromProject = false
                    selectedTab = idx
                    when (idx) {
                        0 -> todayVm.refresh()
                        1 -> chatVm.refresh()
                        2 -> projectsVm.refresh()
                        3 -> reminderVm.refresh()
                    }
                },
            )
        }

        pendingShare?.let { share ->
            ShareDialog(
                input = share,
                projects = projectsState.projectJsonList,
                model = chatVm,
                onDismiss = onClearShare,
                onOpenChat = {
                    hubOpen = false
                    selectedTab = 1
                },
            )
        }
    }
}
