package it.toro.app.feature.email

import android.net.Uri
import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import it.toro.app.ApiException
import it.toro.app.ToroApi
import it.toro.app.core.chatgpt.CHATGPT_NOT_OPENED
import it.toro.app.core.chatgpt.ChatgptKind
import it.toro.app.core.chatgpt.ChatgptLink
import it.toro.app.core.chatgpt.askChatgpt
import it.toro.app.data.EmailAccountItem
import it.toro.app.data.EmailDetail
import it.toro.app.data.EmailItem
import it.toro.app.data.EmailPage
import it.toro.app.optStr
import it.toro.app.rows
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/** The email on screen: what the list knew at once, then the rest */
@Immutable
data class OpenEmail(val item: EmailItem, val detail: EmailDetail? = null, val failed: Boolean = false)

@Immutable
data class EmailUiState(
    val accounts: List<EmailAccountItem> = emptyList(),
    val messages: List<EmailItem> = emptyList(),
    val unread: Int = 0,
    val hasMore: Boolean = false,
    val query: String = "",
    val account: String? = null,
    val unreadOnly: Boolean = false,
    val hasLoaded: Boolean = false,
    val loadFailed: Boolean = false,
    val isLoading: Boolean = false,
    val isSyncing: Boolean = false,
    val isWorking: Boolean = false,
    /** Toro is writing the reply to the open email */
    val isDrafting: Boolean = false,
    val showListeningHint: Boolean = false,
    val open: OpenEmail? = null,
    val notice: String? = null,
    /** A draft to show as soon as the screen sees it */
    val readyDraftId: String? = null,
    val chatgptLink: ChatgptLink? = null,
)

class EmailViewModel(private val api: ToroApi) : ViewModel() {
    private val _state = MutableStateFlow(EmailUiState())
    val state = _state.asStateFlow()

    private var loading: Job? = null
    private var opening: Job? = null
    private var jumping: Job? = null
    private var limit = PAGE

    /** What he just read or put back. A list asked for before Toro knew would show the old state again. */
    private class Mark(val read: Boolean, var saved: Boolean = false)
    private val marks = mutableMapOf<String, Mark>()

    /** The screen opened: what Toro already has, then what arrived meanwhile */
    fun start() {
        load()
        viewModelScope.launch {
            if (api.read(HINT_KEY).isNullOrEmpty()) _state.update { it.copy(showListeningHint = true) }
            loading?.join()
            val oldest = _state.value.accounts.minOfOrNull { account ->
                runCatching { Instant.parse(account.lastSyncAt) }.getOrDefault(Instant.EPOCH)
            } ?: return@launch
            if (Duration.between(oldest, Instant.now()) > STALE) sync(quiet = true)
        }
    }

    // ---- List ----

    fun search(query: String) {
        _state.update { it.copy(query = query) }
        limit = PAGE
        load(typing = query.isNotBlank())
    }

    fun toggleUnread() {
        _state.update { it.copy(unreadOnly = !it.unreadOnly) }
        limit = PAGE
        load()
    }

    fun selectAccount(slug: String?) {
        _state.update { it.copy(account = slug) }
        limit = PAGE
        load()
    }

    fun loadMore() {
        if (!_state.value.hasMore || _state.value.isLoading || limit >= MAX) return
        limit = (limit + PAGE).coerceAtMost(MAX)
        load()
    }

    /** The latest request wins; while he types, only the last text is sent */
    fun load(typing: Boolean = false) {
        loading?.cancel()
        _state.update { it.copy(isLoading = true, loadFailed = false) }
        loading = viewModelScope.launch {
            try {
                if (typing) delay(250)
                val now = _state.value
                val known = marks.filterValues { it.saved }
                val path = buildString {
                    append("/api/mobile/emails?limit=$limit")
                    if (now.unreadOnly) append("&unread=true")
                    now.account?.let { append("&account=${Uri.encode(it)}") }
                    if (now.query.isNotBlank()) append("&q=${Uri.encode(now.query.trim())}")
                }
                val (accounts, page) = withContext(Dispatchers.IO) {
                    coroutineScope {
                        val accounts = async {
                            runCatching { JSONArray(api.get("/api/email/accounts")).rows().map(EmailAccountItem::read) }.getOrNull()
                        }
                        val page = EmailPage.read(JSONObject(api.get(path)))
                        accounts.await() to page
                    }
                }
                known.forEach { (id, mark) -> marks.remove(id, mark) }
                _state.update {
                    val fresh = it.copy(
                        accounts = accounts ?: it.accounts, messages = page.messages, unread = page.unread,
                        hasMore = page.hasMore && limit < MAX, isLoading = false, hasLoaded = true,
                    )
                    marks.entries.fold(fresh) { state, (id, mark) -> state.withRead(id, mark.read) }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // A list that never loaded already says so in its place
                val notice = if (_state.value.hasLoaded) e.readable("Errore caricamento email.") else null
                _state.update { it.copy(isLoading = false, loadFailed = true, notice = notice ?: it.notice) }
            }
        }
    }

    /** Reads the mailboxes again. [quiet]: Toro does it by itself when the list is old, so only the list changes. */
    fun sync(quiet: Boolean = false) {
        if (_state.value.isSyncing) return
        viewModelScope.launch {
            _state.update { it.copy(isSyncing = true) }
            try {
                val raw = withContext(Dispatchers.IO) { api.post("/api/mobile/email/sync") }
                val failed = JSONObject(raw).optJSONArray("synced")?.rows().orEmpty()
                    .filter { it.optStr("error") != null }.mapNotNull { it.optStr("accountSlug") }
                val notice = if (failed.isEmpty() || quiet) null else "Non aggiornati: ${failed.joinToString()}."
                _state.update { it.copy(isSyncing = false, notice = notice ?: it.notice) }
                load()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val notice = if (quiet) null else e.readable("Aggiornamento non riuscito.")
                _state.update { it.copy(isSyncing = false, notice = notice ?: it.notice) }
            }
        }
    }

    // ---- Reader ----

    fun open(item: EmailItem) {
        jumping?.cancel()
        _state.update { it.copy(open = OpenEmail(item)) }
        fetch(item.id)
        if (!item.isRead && !item.outgoing) setRead(item, true)
    }

    fun openById(id: String) {
        _state.value.messages.firstOrNull { it.id == id }?.let { return open(it) }
        jumping?.cancel()
        jumping = viewModelScope.launch {
            try {
                val detail = readDetail(id)
                opening?.cancel()
                _state.update { it.copy(open = OpenEmail(detail.item, detail)) }
                if (!detail.item.isRead && !detail.item.outgoing) setRead(detail.item, true)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(notice = e.readable("Impossibile aprire l'email.")) }
            }
        }
    }

    /** Its draft may have been sent, thrown away or withdrawn while the sheet was open */
    fun refreshOpen() {
        _state.value.open?.let { fetch(it.item.id) }
        load()
    }

    /** Something changed in Toro: a draft sent, or withdrawn because he answered from another app */
    fun onDecisionsChanged() {
        if (_state.value.hasLoaded) refreshOpen()
    }

    fun close() {
        jumping?.cancel()
        opening?.cancel()
        _state.update { it.copy(open = null) }
    }

    fun markUnread() {
        val item = _state.value.open?.item ?: return
        close()
        setRead(item, false)
    }

    private suspend fun readDetail(id: String): EmailDetail = withContext(Dispatchers.IO) {
        EmailDetail.read(JSONObject(api.get("/api/mobile/emails/${Uri.encode(id)}")))
    }

    private fun fetch(id: String) {
        opening?.cancel()
        opening = viewModelScope.launch {
            val detail = try {
                readDetail(id)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            _state.update { now ->
                val open = now.open?.takeIf { it.item.id == id } ?: return@update now
                now.copy(open = open.copy(detail = detail ?: open.detail, failed = detail == null))
            }
        }
    }

    /** At once on the phone; Toro then tells the mailbox, so the other mail apps agree */
    private fun setRead(item: EmailItem, read: Boolean) {
        val mark = Mark(read)
        marks[item.id] = mark
        showRead(item.id, read)
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) {
                    api.post("/api/mobile/emails/${Uri.encode(item.id)}/read", JSONObject().put("read", read))
                }
                mark.saved = true
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // A newer tap on the same email has the last word
                if (!marks.remove(item.id, mark)) return@launch
                showRead(item.id, !read)
                if (!read) _state.update { it.copy(notice = e.readable("Modifica non riuscita.")) }
            }
        }
    }

    private fun showRead(id: String, read: Boolean) = _state.update { it.withRead(id, read) }

    // ---- Reply ----

    /** Prepares the reply to the open email: his own [text], or a draft by Toro. Nothing is sent. */
    fun draft(text: String? = null) {
        val id = _state.value.open?.item?.id ?: return
        if (_state.value.isWorking) return
        _state.update { it.copy(isWorking = true, isDrafting = text == null) }
        viewModelScope.launch {
            try {
                val body = JSONObject().apply { if (text != null) put("text", text.trim()) }
                val actionId = withContext(Dispatchers.IO) {
                    JSONObject(api.post("/api/mobile/emails/${Uri.encode(id)}/draft", body)).optStr("actionId")
                }
                _state.update { now ->
                    // He may have gone on reading something else: then it waits on the email and in Oggi
                    val here = now.open?.item?.id == id
                    now.copy(
                        isWorking = false, isDrafting = false,
                        readyDraftId = if (here) actionId else now.readyDraftId,
                        notice = if (here) now.notice else "Bozza pronta: la trovi in Oggi.",
                    )
                }
                refreshOpen()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(isWorking = false, isDrafting = false, notice = e.readable("Impossibile preparare la bozza ora.")) }
            }
        }
    }

    fun showDraft(id: String) = _state.update { it.copy(readyDraftId = id) }
    fun draftShown() = _state.update { it.copy(readyDraftId = null) }

    fun askChatgpt() {
        val id = _state.value.open?.item?.id ?: return
        work("Impossibile preparare la richiesta ora.") {
            val link = api.askChatgpt(ChatgptKind.Email, id)
            _state.update { it.copy(chatgptLink = link) }
        }
    }

    fun chatgptOpened(opened: Boolean) = _state.update {
        it.copy(
            chatgptLink = null,
            notice = if (opened) "La risposta che confermi in ChatGPT torna qui e in Oggi come bozza." else CHATGPT_NOT_OPENED,
        )
    }

    // ---- New email and accounts ----

    fun compose(accountSlug: String, to: String, cc: String, subject: String, text: String) = work("Impossibile preparare l'email.") {
        val body = JSONObject().put("accountSlug", accountSlug).put("to", to.trim()).put("subject", subject.trim())
            .put("text", text.trim()).put("confirmed", false)
        if (cc.isNotBlank()) body.put("cc", cc.trim())
        val id = JSONObject(api.post("/api/email/send", body)).optStr("id")
        _state.update { it.copy(readyDraftId = id) }
    }

    /** Toro reads the new mail of this account as it arrives, from now on. */
    fun setListening(account: EmailAccountItem, enabled: Boolean) = work("Modifica non riuscita.") {
        api.post("/api/email/accounts/${Uri.encode(account.slug)}/listening", JSONObject().put("enabled", enabled))
        _state.update { now ->
            now.copy(accounts = now.accounts.map { if (it.id == account.id) it.copy(listening = enabled) else it })
        }
    }

    fun dismissListeningHint() {
        _state.update { it.copy(showListeningHint = false) }
        viewModelScope.launch { runCatching { api.write(HINT_KEY, "1") } }
    }

    fun dismissNotice() = _state.update { it.copy(notice = null) }

    private fun work(fallback: String, block: suspend () -> Unit) {
        if (_state.value.isWorking) return
        _state.update { it.copy(isWorking = true) }
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { block() }
                _state.update { it.copy(isWorking = false) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(isWorking = false, notice = e.readable(fallback)) }
            }
        }
    }

    private companion object {
        const val PAGE = 40
        const val MAX = 200
        const val HINT_KEY = "email-listening-hint"
        val STALE: Duration = Duration.ofMinutes(5)
    }
}

private fun Exception.readable(fallback: String): String = (this as? ApiException)?.message ?: fallback

/** The row stays in the list, also under "Non lette", until the next load: nothing jumps when he goes back */
internal fun EmailUiState.withRead(id: String, read: Boolean): EmailUiState {
    val before = messages.firstOrNull { it.id == id } ?: open?.item?.takeIf { it.id == id }
    if (before == null || before.isRead == read) return this
    return copy(
        unread = (unread + if (read) -1 else 1).coerceAtLeast(0),
        messages = messages.map { if (it.id == id) it.copy(isRead = read) else it },
        open = open?.let { if (it.item.id == id) it.copy(item = it.item.copy(isRead = read)) else it },
    )
}
