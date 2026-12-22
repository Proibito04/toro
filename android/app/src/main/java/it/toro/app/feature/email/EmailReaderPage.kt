package it.toro.app.feature.email

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Reply
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import it.toro.app.core.chatgpt.AskChatgptButton
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.EmailDetail
import it.toro.app.data.formatTimestampCompact

/** One email on the whole screen: who and when, what Toro knows about them, the text, and the reply below. */
@Composable
internal fun EmailReaderPage(
    email: OpenEmail,
    isWorking: Boolean,
    isDrafting: Boolean,
    onBack: () -> Unit,
    onMarkUnread: () -> Unit,
    onDraft: (text: String?) -> Unit,
    onOpenDraft: (String) -> Unit,
    onAskChatgpt: () -> Unit,
    onOpenEmail: (String) -> Unit,
    onRetry: () -> Unit,
) {
    val item = email.item
    val detail = email.detail
    Column(Modifier.fillMaxSize().statusBarsPadding().dockOrKeyboardPadding(0.dp)) {
        ToroBackHeader(
            title = item.accountSlug.replaceFirstChar { it.uppercase() },
            onBack = onBack,
            working = isWorking || (detail == null && !email.failed),
        ) {
            if (!item.outgoing) IconButton(onClick = onMarkUnread) {
                Icon(Icons.Rounded.MarkEmailUnread, "Segna come non letta")
            }
        }

        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState())
                .padding(start = 20.dp, end = 20.dp, top = 8.dp, bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text(item.subject, style = MaterialTheme.typography.headlineSmall, modifier = Modifier.semantics { heading() })
            Sender(email)
            when {
                detail != null -> {
                    if (detail.context != null || detail.history.isNotEmpty()) ContextCard(detail, onOpenEmail)
                    EmailBody(detail)
                }
                email.failed -> ToroEmptyState(
                    title = "Non disponibile",
                    subtitle = "Toro non risponde. Controlla la connessione e riprova.",
                    icon = Icons.Rounded.CloudOff,
                    actionLabel = "Riprova",
                    onAction = onRetry,
                )
                // Until the whole text arrives, its first lines are already there
                else -> Text(item.snippet, style = MaterialTheme.typography.bodyLarge)
            }
        }

        if (detail != null && !item.outgoing) {
            if (detail.canReply) ReplyBar(item.id, detail.draftActionId, isWorking, isDrafting, onDraft, onOpenDraft, onAskChatgpt)
            else Text(
                "Questo mittente non legge le risposte.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 14.dp),
            )
        }
    }
}

@Composable
private fun Sender(email: OpenEmail) {
    val item = email.item
    val scheme = MaterialTheme.colorScheme
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            SenderMark(item.who.removePrefix("A: "), strong = false)
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(item.who, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                // The address itself: a name can say anything. Without a name it is already above
                if (!item.outgoing && item.who != item.fromAddress) Text(
                    item.fromAddress,
                    style = MaterialTheme.typography.bodySmall,
                    color = scheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(Modifier.width(8.dp))
            Text(formatTimestampCompact(item.sentAt), style = ToroMonoLabel, color = scheme.onSurfaceVariant)
        }
        email.detail?.answeredAt?.let { at ->
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Icon(Icons.AutoMirrored.Rounded.Reply, null, Modifier.size(16.dp), tint = ToroThemeTokens.colors.success)
                Text("Hai risposto · ${formatTimestampCompact(at)}", style = MaterialTheme.typography.labelMedium, color = ToroThemeTokens.colors.success)
            }
        }
    }
}

/** What Toro knows about this person. Two lines at first, so the email itself stays in view. */
@Composable
private fun ContextCard(detail: EmailDetail, onOpenEmail: (String) -> Unit) {
    val scheme = MaterialTheme.colorScheme
    var expanded by rememberSaveable(detail.item.id) { mutableStateOf(false) }
    val count = detail.history.size
    ToroCard(onClick = { expanded = !expanded }, contentPadding = PaddingValues(14.dp), modifier = Modifier.fillMaxWidth()) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            ToroCaption("Contesto", Modifier.weight(1f))
            Icon(
                if (expanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                if (expanded) "Riduci contesto" else "Espandi contesto",
                Modifier.size(18.dp),
                tint = scheme.onSurfaceVariant,
            )
        }
        Spacer(Modifier.height(4.dp))
        Text(
            detail.context ?: if (count == 1) "1 email precedente con questa persona" else "$count email precedenti con questa persona",
            style = MaterialTheme.typography.bodyMedium,
            maxLines = if (expanded) Int.MAX_VALUE else 2,
            overflow = TextOverflow.Ellipsis,
        )
        AnimatedVisibility(visible = expanded && count > 0) {
            Column(Modifier.padding(top = 8.dp)) {
                detail.history.forEach { earlier ->
                    HorizontalDivider(color = ToroThemeTokens.colors.subtleBorder)
                    Row(
                        Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).clickable { onOpenEmail(earlier.id) }
                            .heightIn(min = 44.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            (if (earlier.outgoing) "Tu: " else "") + earlier.subject,
                            style = MaterialTheme.typography.bodySmall,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        Text(formatTimestampCompact(earlier.sentAt), style = ToroMonoLabel, color = scheme.onSurfaceVariant)
                    }
                }
            }
        }
    }
}

@Composable
private fun EmailBody(detail: EmailDetail) {
    val scheme = MaterialTheme.colorScheme
    val link = scheme.secondary
    var showQuoted by rememberSaveable(detail.item.id) { mutableStateOf(false) }
    val body = remember(detail.body, link) { emailText(detail.body, link) }
    SelectionContainer {
        Text(body, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.fillMaxWidth().testTag("emailBody"))
    }
    if (detail.quoted.isNotBlank()) {
        Column {
            TextButton(onClick = { showQuoted = !showQuoted }, contentPadding = PaddingValues(horizontal = 4.dp)) {
                Icon(if (showQuoted) Icons.Rounded.ExpandLess else Icons.Rounded.MoreHoriz, null, Modifier.size(18.dp))
                Spacer(Modifier.width(6.dp))
                Text(if (showQuoted) "Nascondi messaggi precedenti" else "Mostra messaggi precedenti")
            }
            AnimatedVisibility(visible = showQuoted) {
                val quoted = remember(detail.quoted, link) { emailText(detail.quoted, link) }
                SelectionContainer {
                    Text(quoted, style = MaterialTheme.typography.bodyMedium, color = scheme.onSurfaceVariant)
                }
            }
        }
    }
}

/** The same choices as on a waiting message: write it, let Toro draft it, or ask ChatGPT. */
@Composable
private fun ReplyBar(
    emailId: String,
    draftId: String?,
    isWorking: Boolean,
    isDrafting: Boolean,
    onDraft: (text: String?) -> Unit,
    onOpenDraft: (String) -> Unit,
    onAskChatgpt: () -> Unit,
) {
    val haptics = rememberToroHaptics()
    var reply by rememberSaveable(emailId) { mutableStateOf("") }
    var submitted by rememberSaveable(emailId) { mutableStateOf(false) }
    // His words are in the draft now: left here, they could be sent twice. If it failed, they stay
    LaunchedEffect(draftId) {
        if (draftId != null && submitted) {
            reply = ""
            submitted = false
        }
    }
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        border = BorderStroke(1.dp, ToroThemeTokens.colors.subtleBorder),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            // Every state is as tall as the text field, so the email above does not move
            when {
                isDrafting -> Row(
                    Modifier.fillMaxWidth().heightIn(min = 56.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    CuteThinkingDots()
                    Text("Toro sta scrivendo la bozza…", style = MaterialTheme.typography.bodyMedium)
                }
                // One reply per email: the one that waits is opened, not written again
                draftId != null -> Button(
                    onClick = { haptics.tap(); onOpenDraft(draftId) },
                    enabled = !isWorking,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("emailOpenDraft"),
                ) {
                    Icon(Icons.Rounded.Drafts, null, Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Apri bozza")
                }
                else -> Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Bottom) {
                    OutlinedTextField(
                        value = reply,
                        onValueChange = { reply = it },
                        placeholder = { Text("Scrivi la risposta…", maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        maxLines = 6,
                        enabled = !isWorking,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.weight(1f).testTag("emailReply"),
                    )
                    if (reply.isNotBlank()) FilledIconButton(
                        onClick = { haptics.confirm(); submitted = true; onDraft(reply) },
                        enabled = !isWorking,
                        modifier = Modifier.padding(bottom = 4.dp).size(48.dp),
                    ) {
                        Icon(Icons.AutoMirrored.Rounded.Send, "Prepara bozza di risposta")
                    } else Button(
                        onClick = { haptics.tap(); onDraft(null) },
                        enabled = !isWorking,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.heightIn(min = 56.dp).testTag("emailDraft"),
                    ) {
                        Icon(Icons.Rounded.AutoAwesome, null, Modifier.size(17.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Bozza AI")
                    }
                }
            }
            if (reply.isBlank() || draftId != null) AskChatgptButton(
                onClick = { haptics.tap(); onAskChatgpt() },
                enabled = !isWorking,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}
