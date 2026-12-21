package it.toro.app.feature.hub

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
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
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*

@Composable
fun HubHostScreen(
    api: ToroApi,
    model: HubViewModel,
    initialSection: String?,
    onBack: () -> Unit,
    onOpenDecision: (String) -> Unit,
    onDisconnected: () -> Unit,
) {
    var section by rememberSaveable(initialSection) { mutableStateOf(initialSection) }
    val state by model.state.collectAsState()
    val snackbar = remember { SnackbarHostState() }

    LaunchedEffect(state.notice) {
        val msg = state.notice ?: return@LaunchedEffect
        snackbar.showSnackbar(msg, duration = SnackbarDuration.Short)
        model.dismissNotice()
    }

    LaunchedEffect(state.createdDecisionId) {
        val id = model.consumeCreatedDecision() ?: return@LaunchedEffect
        onBack()
        onOpenDecision(id)
    }

    BackHandler {
        if (section != null && initialSection == null) section = null else onBack()
    }

    Box(Modifier.fillMaxSize()) {
        when (section) {
            "emails" -> EmailsScreen(model, state, onBack = { if (initialSection == null) section = null else onBack() })
            "notes" -> NotesScreen(model, state, onBack = { if (initialSection == null) section = null else onBack() })
            "memories" -> MemoriesScreen(model, state, onBack = { if (initialSection == null) section = null else onBack() })
            "goals" -> GoalsScreen(model, state, onBack = { if (initialSection == null) section = null else onBack() })
            "contexts" -> ContextsScreen(model, state, onBack = { if (initialSection == null) section = null else onBack() })
            "rules" -> RulesSystemScreen(api, model, state, onBack = { if (initialSection == null) section = null else onBack() }, onDisconnected = onDisconnected)
            else -> HubDirectoryScreen(
                api = api,
                onBack = onBack,
                onSelect = { section = it },
            )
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
            HubEntry("notes", "Note", "Note sincronizzate con il calendario e quaderni", Icons.Rounded.EditNote),
            HubEntry("memories", "Memorie", "Fatti, preferenze e decisioni del secondo cervello", Icons.Rounded.Psychology),
            HubEntry("goals", "Obiettivi", "Traguardi attivi, priorità e progressi", Icons.Rounded.Flag),
            HubEntry("contexts", "Chat e contesti", "Telegram, WhatsApp, contesti AI, silenziate ed escluse", Icons.Rounded.Forum),
            HubEntry("rules", "Regole, Modelli e Server", "Regola di importanza, modelli AI, MCP, tema e connessione", Icons.Rounded.Tune),
        )
    }

    Column(Modifier.fillMaxSize().statusBarsPadding()) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Indietro") }
            Text("Strumenti Toro", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.weight(1f))
        }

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
                        Surface(
                            shape = RoundedCornerShape(14.dp),
                            color = MaterialTheme.colorScheme.primaryContainer,
                        ) {
                            Icon(item.icon, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(10.dp).size(22.dp))
                        }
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
                    Text("ASPETTO", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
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
