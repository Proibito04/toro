package it.toro.app.feature.email

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import it.toro.app.core.chatgpt.OpenChatgptEffect
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroMotion
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.EmailAccountItem
import it.toro.app.data.EmailItem

/** The inbox, and the open email on top of it. The list keeps its place while he reads. */
@Composable
fun EmailsScreen(model: EmailViewModel, onBack: () -> Unit) {
    val state by model.state.collectAsState()
    val list = rememberLazyListState()
    LaunchedEffect(model) { model.start() }
    OpenChatgptEffect(state.chatgptLink, model::chatgptOpened)
    BackHandler(enabled = state.open != null) { model.close() }

    AnimatedContent(
        targetState = state.open,
        contentKey = { it?.item?.id },
        transitionSpec = { ToroMotion.push(forward = targetState != null) },
        label = "emailReader",
    ) { shown ->
        if (shown == null) {
            EmailListPage(model, state, list, onBack)
        } else {
            EmailReaderPage(
                email = shown,
                isWorking = state.isWorking,
                isDrafting = state.isDrafting,
                onBack = model::close,
                onMarkUnread = model::markUnread,
                onDraft = model::draft,
                onOpenDraft = model::showDraft,
                onAskChatgpt = model::askChatgpt,
                onOpenEmail = model::openById,
                onRetry = model::refreshOpen,
            )
        }
    }
}

@Composable
private fun EmailListPage(model: EmailViewModel, state: EmailUiState, list: LazyListState, onBack: () -> Unit) {
    var composing by rememberSaveable { mutableStateOf(false) }
    var choosingAccounts by rememberSaveable { mutableStateOf(false) }

    EmailListContent(
        state = state,
        list = list,
        onBack = onBack,
        onSearch = model::search,
        onToggleUnread = model::toggleUnread,
        onSelectAccount = model::selectAccount,
        onOpen = model::open,
        onRefresh = { model.sync() },
        onRetry = { model.load() },
        onLoadMore = model::loadMore,
        onListening = { choosingAccounts = true },
        onDismissHint = model::dismissListeningHint,
        onCompose = { composing = true },
    )

    if (choosingAccounts) ListeningDialog(state, model::setListening) { choosingAccounts = false }
    if (composing) ComposeDialog(
        accounts = state.accounts,
        initial = state.account ?: state.accounts.firstOrNull()?.slug.orEmpty(),
        onDismiss = { composing = false },
        onCreate = { account, to, cc, subject, body ->
            composing = false
            model.compose(account, to, cc, subject, body)
        },
    )
}

@Composable
internal fun EmailListContent(
    state: EmailUiState,
    list: LazyListState,
    onBack: () -> Unit,
    onSearch: (String) -> Unit,
    onToggleUnread: () -> Unit,
    onSelectAccount: (String?) -> Unit,
    onOpen: (EmailItem) -> Unit,
    onRefresh: () -> Unit,
    onRetry: () -> Unit,
    onLoadMore: () -> Unit,
    onListening: () -> Unit,
    onDismissHint: () -> Unit,
    onCompose: () -> Unit,
) {
    val haptics = rememberToroHaptics()
    val listening = state.accounts.any { it.listening }
    val sections = remember(state.messages, state.query) {
        // A search is sorted by how well it matches, not by date
        if (state.query.isBlank()) state.messages.groupBy { emailSection(it.sentAt) } else mapOf("" to state.messages)
    }
    val nearEnd by remember(list) {
        derivedStateOf { (list.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0) >= list.layoutInfo.totalItemsCount - 6 }
    }
    LaunchedEffect(nearEnd, state.messages.size, state.hasMore) { if (nearEnd && state.hasMore) onLoadMore() }

    Column(Modifier.fillMaxSize().statusBarsPadding().dockOrKeyboardPadding(0.dp)) {
        ToroBackHeader("Email", onBack, working = state.isLoading || state.isSyncing || state.isWorking) {
            IconButton(onClick = onListening, enabled = state.accounts.isNotEmpty()) {
                Icon(
                    if (listening) Icons.Rounded.NotificationsActive else Icons.Rounded.NotificationsNone,
                    "Account che Toro ascolta",
                )
            }
            IconButton(onClick = onCompose, enabled = state.accounts.isNotEmpty()) {
                Icon(Icons.Rounded.Edit, "Nuova email")
            }
        }

        SearchField(state.query, onSearch, Modifier.padding(horizontal = 16.dp, vertical = 6.dp))

        LazyRow(
            contentPadding = PaddingValues(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            item(key = "unread") {
                EmailChip(if (state.unread > 0) "Non lette · ${state.unread}" else "Non lette", state.unreadOnly) {
                    haptics.tick()
                    onToggleUnread()
                }
            }
            if (state.accounts.size > 1) items(state.accounts, key = { it.slug }) { account ->
                val selected = state.account == account.slug
                EmailChip(account.slug, selected) {
                    haptics.tick()
                    onSelectAccount(if (selected) null else account.slug)
                }
            }
        }

        ToroPullToRefresh(isLoading = state.isSyncing || state.isLoading, onRefresh = onRefresh, modifier = Modifier.weight(1f)) {
            LazyColumn(
                state = list,
                contentPadding = PaddingValues(top = 4.dp, bottom = 24.dp),
                modifier = Modifier.fillMaxSize().testTag("emailList"),
            ) {
                if (!state.hasLoaded) item(key = "first") {
                    if (state.loadFailed) ToroEmptyState(
                        title = "Non disponibile",
                        subtitle = "Toro non risponde. Controlla la connessione e riprova.",
                        icon = Icons.Rounded.CloudOff,
                        actionLabel = "Riprova",
                        onAction = onRetry,
                    ) else ToroSkeleton(rowHeight = 72.dp, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
                }
                if (state.hasLoaded && state.showListeningHint && state.accounts.isNotEmpty() && !listening) {
                    item(key = "hint") { ListeningHint(onListening, onDismissHint) }
                }
                if (state.hasLoaded && state.messages.isEmpty()) item(key = "empty") { EmptyInbox(state) }
                sections.forEach { (section, emails) ->
                    if (section.isNotEmpty()) item(key = "section-$section", contentType = "section") {
                        ToroCaption(section, Modifier.padding(start = 20.dp, top = 16.dp, bottom = 4.dp))
                    }
                    items(emails, key = { it.id }, contentType = { "email" }) { email ->
                        EmailRow(email, showAccount = state.account == null && state.accounts.size > 1) {
                            haptics.tap()
                            onOpen(email)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun EmailRow(email: EmailItem, showAccount: Boolean, onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val unread = !email.isRead && !email.outgoing
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .semantics { if (unread) stateDescription = "Non letta" }
            .padding(start = 6.dp, end = 16.dp, top = 11.dp, bottom = 11.dp),
    ) {
        // Always there, so names line up whether or not an email was read
        Box(Modifier.width(14.dp).height(40.dp), contentAlignment = Alignment.Center) {
            if (unread) Box(Modifier.size(8.dp).clip(CircleShape).background(ToroThemeTokens.colors.accent))
        }
        SenderMark(email.who.removePrefix("A: "), strong = unread)
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    email.who,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = if (unread) FontWeight.Bold else FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (email.isFlagged) Icon(Icons.Rounded.Star, "Contrassegnata", Modifier.size(15.dp), tint = scheme.primary)
                Text(emailTime(email.sentAt), style = ToroMonoLabel, color = scheme.onSurfaceVariant)
            }
            Text(
                email.subject,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = if (unread) FontWeight.SemiBold else FontWeight.Normal,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    email.snippet,
                    style = MaterialTheme.typography.bodySmall,
                    color = scheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (email.hasDraft) ToroTag("Bozza pronta", containerColor = scheme.primaryContainer, contentColor = scheme.onPrimaryContainer)
                else if (showAccount) Text(email.accountSlug, style = ToroMonoLabel, color = scheme.onSurfaceVariant)
            }
        }
    }
}

/** Initials on a quiet fill. It repeats the name next to it, so a screen reader skips it. */
@Composable
internal fun SenderMark(name: String, strong: Boolean, size: Dp = 40.dp) {
    val scheme = MaterialTheme.colorScheme
    Box(
        Modifier.size(size).clip(CircleShape)
            .background(if (strong) scheme.primaryContainer else scheme.surfaceContainerHigh)
            .clearAndSetSemantics { },
        contentAlignment = Alignment.Center,
    ) {
        Text(
            initials(name),
            style = MaterialTheme.typography.labelLarge,
            color = if (strong) scheme.onPrimaryContainer else scheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun SearchField(query: String, onSearch: (String) -> Unit, modifier: Modifier = Modifier) {
    OutlinedTextField(
        value = query,
        onValueChange = onSearch,
        placeholder = { Text("Cerca nelle email") },
        leadingIcon = { Icon(Icons.Rounded.Search, null) },
        trailingIcon = if (query.isEmpty()) null else {
            { IconButton(onClick = { onSearch("") }) { Icon(Icons.Rounded.Close, "Cancella ricerca") } }
        },
        singleLine = true,
        shape = RoundedCornerShape(26.dp),
        colors = OutlinedTextFieldDefaults.colors(
            unfocusedContainerColor = ToroThemeTokens.colors.cardSurface,
            focusedContainerColor = ToroThemeTokens.colors.cardSurface,
            unfocusedBorderColor = ToroThemeTokens.colors.subtleBorder,
        ),
        modifier = modifier.fillMaxWidth(),
    )
}

@Composable
private fun EmailChip(label: String, selected: Boolean, onClick: () -> Unit) {
    FilterChip(
        selected = selected,
        onClick = onClick,
        label = { Text(label, maxLines = 1, softWrap = false) },
        shape = RoundedCornerShape(12.dp),
    )
}

@Composable
private fun ListeningHint(onOpen: () -> Unit, onDismiss: () -> Unit) {
    ToroCard(
        onClick = onOpen,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
        contentPadding = PaddingValues(start = 14.dp, top = 6.dp, bottom = 6.dp, end = 4.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                "Toro può avvisarti delle email importanti. Scegli gli account.",
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = onDismiss) { Icon(Icons.Rounded.Close, "Non ora", Modifier.size(18.dp)) }
        }
    }
}

@Composable
private fun EmptyInbox(state: EmailUiState) {
    val (title, subtitle) = when {
        state.query.isNotBlank() -> "Nessun risultato" to "Nessuna email contiene “${state.query.trim()}”."
        state.unreadOnly -> "Tutto letto" to "Non ci sono email da leggere."
        state.accounts.isEmpty() -> "Nessun account" to "Collega un account IMAP/SMTP in Toro per leggere la posta da qui."
        else -> "Nessuna email" to "Trascina verso il basso per aggiornare."
    }
    ToroEmptyState(title = title, subtitle = subtitle, icon = Icons.Rounded.MailOutline)
}

@Composable
private fun ListeningDialog(state: EmailUiState, onChange: (EmailAccountItem, Boolean) -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Ascolto email") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    "Toro legge le email che arrivano da ora in poi: salta newsletter e spam, tiene un breve contesto di ogni mittente per 90 giorni, ti avvisa e prepara le bozze. Non invia nulla senza la tua conferma.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                state.accounts.forEach { account ->
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Column(Modifier.weight(1f)) {
                            Text(account.slug, style = MaterialTheme.typography.titleSmall)
                            Text(
                                account.emailAddress,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Switch(checked = account.listening, onCheckedChange = { onChange(account, it) }, enabled = !state.isWorking)
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("Fatto") } },
    )
}

@Composable
private fun ComposeDialog(
    accounts: List<EmailAccountItem>,
    initial: String,
    onDismiss: () -> Unit,
    onCreate: (account: String, to: String, cc: String, subject: String, body: String) -> Unit,
) {
    var account by rememberSaveable { mutableStateOf(initial) }
    var to by rememberSaveable { mutableStateOf("") }
    var cc by rememberSaveable { mutableStateOf("") }
    var subject by rememberSaveable { mutableStateOf("") }
    var body by rememberSaveable { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Nuova email") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (accounts.size > 1) LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    items(accounts, key = { it.slug }) { EmailChip(it.slug, it.slug == account) { account = it.slug } }
                }
                OutlinedTextField(to, { to = it }, label = { Text("A") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(cc, { cc = it }, label = { Text("Cc (opzionale)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(subject, { subject = it }, label = { Text("Oggetto") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(body, { body = it }, label = { Text("Messaggio") }, minLines = 3, maxLines = 6, modifier = Modifier.fillMaxWidth())
            }
        },
        confirmButton = {
            Button(
                onClick = { onCreate(account, to, cc, subject, body) },
                enabled = account.isNotBlank() && to.isNotBlank() && body.isNotBlank(),
            ) { Text("Crea bozza") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Annulla") } },
    )
}
