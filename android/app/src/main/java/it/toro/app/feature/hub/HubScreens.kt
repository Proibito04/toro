package it.toro.app.feature.hub

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import it.toro.app.ToroApi
import it.toro.app.core.theme.ThemeMode
import it.toro.app.core.theme.ToroMotion
import it.toro.app.core.ui.*
import it.toro.app.feature.email.EmailViewModel
import it.toro.app.feature.email.EmailsScreen

@Composable
fun HubHostScreen(
    api: ToroApi,
    model: HubViewModel,
    emails: EmailViewModel,
    initialSection: String?,
    onBack: () -> Unit,
    onOpenDecision: (String) -> Unit,
    /** What happened to a proposal opened from here, and its acknowledgement */
    decisionNotice: String?,
    onDecisionNoticeShown: () -> Unit,
    onDisconnected: () -> Unit,
    onOpenAutomations: () -> Unit,
) {
    var section by rememberSaveable(initialSection) { mutableStateOf(initialSection) }
    val state by model.state.collectAsState()
    val emailState by emails.state.collectAsState()
    val snackbar = remember { SnackbarHostState() }

    LaunchedEffect(state.notice) {
        val msg = state.notice ?: return@LaunchedEffect
        snackbar.showSnackbar(msg, duration = SnackbarDuration.Short)
        model.dismissNotice()
    }

    LaunchedEffect(emailState.notice) {
        val msg = emailState.notice ?: return@LaunchedEffect
        snackbar.showSnackbar(msg, duration = SnackbarDuration.Short)
        emails.dismissNotice()
    }

    LaunchedEffect(decisionNotice) {
        val msg = decisionNotice ?: return@LaunchedEffect
        snackbar.showSnackbar(msg, duration = SnackbarDuration.Short)
        onDecisionNoticeShown()
    }

    // The draft opens over the email, so closing it leads back there
    LaunchedEffect(emailState.readyDraftId) {
        val id = emailState.readyDraftId ?: return@LaunchedEffect
        emails.draftShown()
        onOpenDecision(id)
    }

    BackHandler {
        if (section != null && initialSection == null) section = null else onBack()
    }

    Box(Modifier.fillMaxSize()) {
        AnimatedContent(
            targetState = section,
            transitionSpec = { ToroMotion.push(forward = targetState != null) },
            label = "hubSection",
        ) { shown ->
            val back = { if (initialSection == null) section = null else onBack() }
            when (shown) {
                "emails" -> EmailsScreen(emails, back)
                "notes" -> NotesScreen(model, state, back)
                "memories" -> MemoriesScreen(model, state, back)
                "goals" -> GoalsScreen(model, state, back)
                "contexts" -> ContextsScreen(model, state, back)
                "rules" -> RulesSystemScreen(api, model, state, back, onDisconnected)
                else -> HubDirectoryScreen(api = api, onBack = onBack, onSelect = {
                    if (it == "automations") onOpenAutomations() else section = it
                })
            }
        }
        SnackbarHost(snackbar, modifier = Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(12.dp))
    }
}

private data class HubEntry(val id: String, val title: String, val subtitle: String, val icon: ImageVector)

@Composable
private fun HubDirectoryScreen(
    api: ToroApi,
    onBack: () -> Unit,
    onSelect: (String) -> Unit,
) {
    val haptics = rememberToroHaptics()
    val themeMode by api.themeMode.collectAsState()
    val entries = remember {
        listOf(
            HubEntry("emails", "Email", "Posta sincronizzata, lettura e bozze con conferma", Icons.Rounded.MailOutline),
            HubEntry("automations", "Automazioni", "Esecuzioni, checklist e richieste di intervento", Icons.Rounded.Checklist),
            HubEntry("notes", "Note", "Note sincronizzate con il calendario e quaderni", Icons.Rounded.EditNote),
            HubEntry("memories", "Memorie", "Fatti, preferenze e decisioni del secondo cervello", Icons.Rounded.Psychology),
            HubEntry("goals", "Obiettivi", "Traguardi attivi, priorità e progressi", Icons.Rounded.Flag),
            HubEntry("contexts", "Chat e contesti", "Telegram, WhatsApp, contesti AI, silenziate ed escluse", Icons.Rounded.Forum),
            HubEntry("rules", "Regole, modelli e server", "Regola di importanza, modelli AI, MCP, tema e connessione", Icons.Rounded.Tune),
        )
    }

    Column(Modifier.fillMaxSize().statusBarsPadding()) {
        ToroBackHeader("Strumenti", onBack, working = false)

        LazyColumn(
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 6.dp, bottom = 32.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier.navigationBarsPadding(),
        ) {
            items(entries, key = { it.id }) { item ->
                ToroCard(
                    onClick = { haptics.tap(); onSelect(item.id) },
                    contentPadding = PaddingValues(16.dp),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                        Icon(item.icon, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(24.dp))
                        Column(Modifier.weight(1f)) {
                            Text(item.title, style = MaterialTheme.typography.titleMedium)
                            Text(item.subtitle, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        Icon(Icons.Rounded.ChevronRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }

            item(key = "themeQuick") {
                Spacer(Modifier.height(6.dp))
                ToroCard(contentPadding = PaddingValues(16.dp)) {
                    Text("Aspetto", style = MaterialTheme.typography.titleMedium)
                    Spacer(Modifier.height(8.dp))
                    SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                        listOf(
                            ThemeMode.System to "Sistema",
                            ThemeMode.Light to "Chiaro",
                            ThemeMode.Dark to "Scuro",
                        ).forEachIndexed { idx, (mode, label) ->
                            SegmentedButton(
                                selected = themeMode == mode,
                                onClick = { haptics.tick(); api.setThemeMode(mode) },
                                shape = SegmentedButtonDefaults.itemShape(idx, 3),
                                label = { Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                            )
                        }
                    }
                }
            }
        }
    }
}
