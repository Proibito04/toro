package it.toro.app.feature.projects

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.T3Access
import it.toro.app.data.WorkItem
import it.toro.app.data.WorkPhase
import it.toro.app.data.formatTimestampCompact
import kotlinx.coroutines.delay

/** Calls [action] every [everyMs] while [active] and the app is on screen */
@Composable
internal fun PollWhile(active: Boolean, everyMs: Long, action: () -> Unit) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val latest by rememberUpdatedState(action)
    LaunchedEffect(active, everyMs, lifecycle) {
        if (active) lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                delay(everyMs)
                latest()
            }
        }
    }
}

/** The state is always written next to it, so the mark itself is silent for TalkBack */
@Composable
internal fun WorkMark(phase: WorkPhase, modifier: Modifier = Modifier) {
    val ext = ToroThemeTokens.colors
    val scheme = MaterialTheme.colorScheme
    Box(modifier.size(22.dp), contentAlignment = Alignment.Center) {
        when (phase) {
            WorkPhase.Active -> LivePulseDot(color = ext.accent, size = 8.dp)
            WorkPhase.NeedsAnswer -> Icon(Icons.Rounded.PriorityHigh, null, Modifier.size(20.dp), tint = scheme.primary)
            WorkPhase.Done -> Icon(Icons.Rounded.CheckCircle, null, Modifier.size(20.dp), tint = ext.success)
            WorkPhase.Failed -> Icon(Icons.Rounded.Error, null, Modifier.size(20.dp), tint = scheme.error)
            WorkPhase.Stopped -> Icon(Icons.Rounded.StopCircle, null, Modifier.size(20.dp), tint = scheme.onSurfaceVariant)
            WorkPhase.Idle -> Box(Modifier.size(8.dp).background(scheme.outline, CircleShape))
        }
    }
}

@Composable
internal fun WorkRow(
    work: WorkItem,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    showProject: Boolean = false,
) {
    val ext = ToroThemeTokens.colors
    ToroCard(
        onClick = onClick,
        borderColor = if (work.phase == WorkPhase.NeedsAnswer) ext.filetto else ext.subtleBorder,
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
        modifier = modifier.fillMaxWidth().testTag("work-${work.key}"),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            WorkMark(work.phase)
            Column(Modifier.weight(1f)) {
                Text(work.title, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Spacer(Modifier.height(2.dp))
                Text(
                    listOfNotNull(
                        work.statusLabel,
                        work.projectLabel.takeIf { showProject },
                        work.agent,
                        formatTimestampCompact(work.updatedAt).takeIf(String::isNotEmpty),
                    ).joinToString(" · "),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Icon(Icons.Rounded.ChevronRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** Says when the lists may miss something, instead of passing an incomplete list off as "nothing" */
@Composable
internal fun WorkNote(access: T3Access, isEmpty: Boolean, emptyText: String, modifier: Modifier = Modifier) {
    val text = when {
        access == T3Access.Unavailable -> "T3 non risponde: qui potrebbero mancare i suoi lavori più recenti."
        isEmpty -> emptyText
        else -> return
    }
    Text(
        text,
        modifier = modifier,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

/** The work of every project, and the sessions Codex runs on the server outside of any project */
@Composable
internal fun AllWorkScreen(
    work: List<WorkItem>,
    access: T3Access,
    isLoading: Boolean,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onOpen: (WorkItem) -> Unit,
    onNewHostSession: () -> Unit,
    modifier: Modifier = Modifier,
) {
    BackHandler { onBack() }
    val haptics = rememberToroHaptics()
    var menu by remember { mutableStateOf(false) }

    Column(modifier.fillMaxSize().statusBarsPadding()) {
        ToroBackHeader(title = "Tutti i lavori", onBack = onBack, working = isLoading) {
            Box {
                IconButton(onClick = { menu = true }, modifier = Modifier.size(48.dp)) {
                    Icon(Icons.Rounded.MoreVert, "Altre azioni")
                }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(text = { Text("Aggiorna") }, onClick = { menu = false; onRefresh() })
                    DropdownMenuItem(
                        text = { Text("Nuova sessione Codex sul server") },
                        onClick = { menu = false; onNewHostSession() },
                    )
                }
            }
        }
        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth().testTag("allWorkList"),
            contentPadding = PaddingValues(
                start = 16.dp, end = 16.dp, top = 8.dp,
                bottom = 24.dp + WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding(),
            ),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            item(key = "note") {
                WorkNote(
                    access, isEmpty = work.isEmpty(),
                    emptyText = "Ancora nessun lavoro. Apri un progetto e scrivi a Toro cosa ti serve.",
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
            }
            items(work, key = { it.key }) { item ->
                WorkRow(item, onClick = { haptics.tap(); onOpen(item) }, showProject = true)
            }
        }
    }
}
