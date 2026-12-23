package it.toro.app

import android.content.ContentResolver
import android.net.Uri
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import it.toro.app.data.RunItem
import it.toro.app.data.isOpaqueId
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject

/** Only this boundary touches the server or encrypted Android storage. */
internal interface ChatEndpoint {
    suspend fun get(path: String): String
    suspend fun post(path: String, body: JSONObject): String
    suspend fun read(key: String): String?
    suspend fun write(key: String, value: String)
}

class ChatViewModel internal constructor(private val api: ChatEndpoint) : ViewModel() {
    internal constructor(api: ToroApi) : this(object : ChatEndpoint {
        override suspend fun get(path: String) = api.get(path)
        override suspend fun post(path: String, body: JSONObject) = api.post(path, body)
        override suspend fun read(key: String) = api.read(key)
        override suspend fun write(key: String, value: String) { api.write(key, value) }
    })

    private val threads = mutableMapOf<String?, ChatThread>()
    private val _changes = MutableSharedFlow<Unit>(extraBufferCapacity = 1)
    internal val changes = _changes.asSharedFlow()
    /** The chat of one project, with its draft, without leaving the selected one */
    internal fun thread(slug: String?) = threads.getOrPut(slug) {
        ChatThread(api, slug, viewModelScope) { _changes.tryEmit(Unit) }
    }
    private val _selected = MutableStateFlow(thread(null))
    internal val selected = _selected.asStateFlow()

    fun select(projectSlug: String? = null) {
        _selected.value = thread(projectSlug)
        refresh()
    }

    fun refresh() = selected.value.refresh()

    fun importShare(resolver: ContentResolver, input: SharedInput, projectSlug: String? = selected.value.projectSlug) {
        thread(projectSlug).importShare(resolver, input)
    }

    internal fun clear(all: Boolean) {
        val active = selected.value
        val affected = if (all) threads.values.toList() else listOf(active)
        active.clear(all) { epoch -> affected.forEach { it.resetHistory(epoch) } }
    }
}

/**
 * Each thread owns its requests and cursors. Selecting another thread never
 * redirects a callback, an attachment, or a pending message into that thread.
 */
internal class ChatThread(
    private val api: ChatEndpoint,
    val projectSlug: String?,
    private val scope: CoroutineScope,
    private val changed: () -> Unit
) {
    private val key = localKey("chat", projectSlug)
    private val _state = MutableStateFlow(ChatState())
    val state = _state.asStateFlow()
    private var current: ChatState
        get() = _state.value
        set(value) { _state.value = value }
    private val storage = Mutex()
    private val loading = Mutex()
    private var epoch = ""
    private var revision = 0
    private var saveDraftJob: Job? = null
    private var savePositionJob: Job? = null
    private var syncJob: Job? = null
    var anchor = ChatAnchor()
        private set

    private val initialized = scope.launch {
        try {
            val (local, position, version) = withContext(Dispatchers.IO) {
                val stored = api.read("$key-draft")?.takeIf(String::isNotEmpty)?.let(::JSONObject)
                val version = api.read("chat-epoch").orEmpty()
                val history = api.read("$key-history")?.takeIf(String::isNotEmpty)?.let(::JSONObject)
                    ?.takeIf { it.str("epoch") == version }
                val saved = api.read("$key-position")?.takeIf(String::isNotEmpty)?.let(::JSONObject)
                val cached = history?.let { ChatWindow.read(it) } ?: ChatWindow()
                val pending = stored?.optJSONObject("pending")?.let { ChatDraft.read(it) }
                val restored = ChatState(
                    isReady = true, window = cached,
                    draft = stored?.optJSONObject("draft")?.let { ChatDraft.read(it) } ?: ChatDraft(),
                    pending = pending, delivery = Delivery.Uncertain, hasLoaded = history != null
                )
                Triple(restored, ChatAnchor(saved?.str("id").orEmpty(), saved?.optInt("offset") ?: 0), version)
            }
            epoch = version
            anchor = position
            current = local
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            current = ChatState(isReady = true, notice = "Non riesco ad aprire la copia locale.")
        }
    }

    private suspend fun persistDraft() = storage.withLock {
        val snapshot = current
        withContext(Dispatchers.IO) {
            val root = JSONObject().put("draft", snapshot.draft.json())
                .put("pending", snapshot.pending?.json())
            api.write("$key-draft", root.toString())
        }
    }

    private fun saveDraft() {
        saveDraftJob?.cancel()
        saveDraftJob = scope.launch {
            delay(180)
            localWrite { persistDraft() }
        }
    }

    private suspend fun localWrite(block: suspend () -> Unit) {
        try {
            block()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            current = current.copy(notice = "Spazio locale non disponibile. La bozza potrebbe andare persa.")
        }
    }

    fun edit(text: String) {
        current = current.copy(draft = current.draft.copy(text = text))
        saveDraft()
    }

    fun saveAnchor(position: ChatAnchor) {
        if (anchor == position) return
        anchor = position
        savePositionJob?.cancel()
        savePositionJob = scope.launch {
            delay(200)
            localWrite {
                val json = JSONObject().put("id", position.id).put("offset", position.offsetPx)
                api.write("$key-position", json.toString())
            }
        }
    }

    fun remove(file: ChatFile) {
        current = current.copy(draft = current.draft.copy(files = current.draft.files - file))
        scope.launch { localWrite { persistDraft(); api.write(file.key, "") } }
    }

    fun importShare(resolver: ContentResolver, input: SharedInput) {
        scope.launch {
            initialized.join()
            if (current.isImporting) return@launch
            val files = current.draft.files
            val imported = mutableListOf<ChatFile>()
            current = current.copy(isImporting = true, notice = null)
            try {
                importFiles(resolver, input.uris, MAX_BYTES - files.sumOf { it.sizeBytes }, MAX_FILES - files.size) {
                    val file = ChatFile("chat-file-${UUID.randomUUID()}", it.filename, it.contentType, it.sizeBytes)
                    api.write(file.key, it.contentBase64)
                    imported += file
                }
                val draft = current.draft
                val text = listOf(draft.text, input.text).filter(String::isNotBlank).joinToString("\n")
                current = current.copy(draft = ChatDraft(text, draft.files + imported))
                localWrite { persistDraft() }
            } catch (e: CancellationException) {
                throw e
            } catch (e: IOException) {
                current = current.copy(notice = e.message ?: "Impossibile allegare i file.")
                localWrite { imported.forEach { api.write(it.key, "") } }
            } finally {
                current = current.copy(isImporting = false)
            }
        }
    }

    fun dismissNotice() {
        current = current.copy(notice = null)
    }

    fun refresh() {
        if (syncJob?.isActive == true) return
        syncJob = scope.launch {
            initialized.join()
            if (current.pending != null && current.delivery in setOf(Delivery.Uncertain, Delivery.Running))
                verify()
            load(older = false)
        }
    }

    fun loadOlder() {
        if (current.window.nextBefore.isNotEmpty() && !current.isLoading) scope.launch { load(older = true) }
    }

    private suspend fun load(older: Boolean) = loading.withLock {
        val token = revision
        val previous = current.window
        if (older && previous.nextBefore.isBlank()) return@withLock
        current = current.copy(isLoading = true)
        try {
            val (root, window) = withContext(Dispatchers.IO) {
                val path = buildString {
                    append("/api/mobile/chat?limit=40")
                    if (projectSlug != null) append("&projectSlug=${Uri.encode(projectSlug)}")
                }
                suspend fun fetch(cursor: String) =
                    JSONObject(api.get(if (cursor.isEmpty()) path else "$path&before=${Uri.encode(cursor)}"))
                val response = fetch(if (older) previous.nextBefore else "")
                var page = ChatWindow.read(response)
                if (!older && previous.messages.isNotEmpty()) {
                    // Bridge a gap of >1 page after a long disconnect before replacing the
                    // visible list. Preserve its keys and the user's reading position.
                    val latestKnown = previous.messages.first().id
                    while (page.nextBefore.isNotEmpty() && page.messages.none { it.id == latestKnown }) {
                        val next = ChatWindow.read(fetch(page.nextBefore))
                        if (next.nextBefore == page.nextBefore) throw IOException()
                        page = page.extend(next)
                    }
                }
                response to if (older) previous.extend(page) else previous.refresh(page)
            }
            if (token != revision) return@withLock
            current = current.copy(window = window, isBusy = root.optBoolean("busy"), isOffline = false,
                hasLoaded = true, delivered = null,
                choice = root.optJSONArray("linkRequests")?.rows()?.firstNotNullOfOrNull { LinkChoice.read(it) })
            if (window != previous) saveHistory()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            current = current.copy(isOffline = true)
        } finally {
            current = current.copy(isLoading = false)
        }
    }

    private suspend fun saveHistory() = localWrite {
        storage.withLock {
            val window = current.window
            val version = epoch
            withContext(Dispatchers.IO) {
                api.write("$key-history", window.json().put("epoch", version).toString())
            }
        }
    }

    fun send() {
        if (!current.canSend) return
        val outgoing = current.draft.copy(requestId = UUID.randomUUID().toString())
        current = current.copy(pending = outgoing, draft = ChatDraft(), delivery = Delivery.Sending,
            hasDecisions = false, activity = null, notice = null)
        scope.launch { submit(outgoing) }
    }

    private suspend fun submit(outgoing: ChatDraft) {
        var dispatched = false
        try {
            // Persist the immutable request ID before writing a single byte to the network.
            persistDraft()
            val result = withContext(Dispatchers.IO) {
                val files = JSONArray()
                outgoing.files.forEach { file ->
                    val bytes = api.read(file.key)?.takeIf(String::isNotEmpty) ?: throw IOException()
                    files.put(JSONObject().put("filename", file.filename)
                        .put("contentType", file.contentType).put("contentBase64", bytes))
                }
                val body = JSONObject().put("requestId", outgoing.requestId).put("text", outgoing.text)
                    .put("projectSlug", projectSlug).put("attachments", files)
                dispatched = true
                JSONObject(api.post("/api/chat", body))
            }
            val activity = result.optJSONObject("activityCard")?.let(RunItem::read)
                ?.takeIf { it.usesBrowser && it.id == result.str("runId") && isOpaqueId(it.id) }
            current = current.copy(hasDecisions = (result.optJSONArray("pendingActions")?.length() ?: 0) > 0, activity = activity)
            completeDelivery(outgoing)
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            if (e.status in setOf(400, 401, 403, 404, 413, 422)) {
                current = current.copy(delivery = Delivery.Failed,
                    notice = "Richiesta rifiutata. Recupera la bozza e controlla i dati.")
            } else verify()
        } catch (_: Exception) {
            if (dispatched) verify()
            else current = current.copy(delivery = Delivery.Failed,
                notice = "Bozza non inviata. Controlla gli allegati e lo spazio disponibile.")
        }
        load(older = false)
    }

    private suspend fun completeDelivery(outgoing: ChatDraft) {
        current = current.copy(pending = null, delivered = outgoing)
        localWrite {
            persistDraft()
            outgoing.files.forEach { api.write(it.key, "") }
        }
        changed()
    }

    private suspend fun verify(retryIfUnknown: Boolean = false) {
        val pending = current.pending ?: return
        current = current.copy(delivery = Delivery.Verifying)
        val status = try {
            withContext(Dispatchers.IO) {
                JSONObject(api.get("/api/mobile/chat/requests/${pending.requestId}")).str("status")
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) { "" }
        when (status) {
            "completed" -> completeDelivery(pending)
            "failed" -> current = current.copy(delivery = Delivery.Failed)
            "running" -> current = current.copy(delivery = Delivery.Running)
            "unknown" -> if (retryIfUnknown) {
                current = current.copy(delivery = Delivery.Sending)
                submit(pending)
            } else current = current.copy(delivery = Delivery.Uncertain)
            else -> current = current.copy(delivery = Delivery.Uncertain)
        }
    }

    fun checkDelivery() {
        if (current.delivery != Delivery.Uncertain) return
        scope.launch { verify(retryIfUnknown = true); load(older = false) }
    }

    fun recover(discard: Boolean = false) {
        if (current.delivery !in setOf(Delivery.Failed, Delivery.Uncertain)) return
        val pending = current.pending ?: return
        if (discard) {
            current = current.copy(pending = null)
            scope.launch {
                localWrite {
                    persistDraft()
                    pending.files.forEach { api.write(it.key, "") }
                }
            }
            return
        }
        if (current.draft.hasContent) {
            current = current.copy(notice = "Svuota la bozza attuale per recuperare quella precedente.")
            return
        }
        current = current.copy(draft = pending.copy(requestId = ""), pending = null)
        saveDraft()
    }

    fun resolve(choice: LinkChoice, index: Int?) {
        if (current.isWorking || current.choice?.id != choice.id) return
        val endpoint = if (index == null) "cancel" else "resolve"
        perform {
            api.post("/api/mobile/links/${Uri.encode(choice.id)}/$endpoint", JSONObject().put(choice.field, index))
            current = current.copy(choice = null, notice = if (index == null) "Scelta annullata." else "Scelta registrata.")
        }
    }

    fun clear(all: Boolean, done: (String) -> Unit) = perform {
        api.post("/api/mobile/chat/clear", JSONObject().put("all", all).put("projectSlug", if (all) null else projectSlug))
        val version = if (all) UUID.randomUUID().toString() else epoch
        if (all) localWrite { api.write("chat-epoch", version) }
        done(version)
    }

    fun resetHistory(version: String) {
        epoch = version
        revision++
        current = current.copy(window = ChatWindow(), choice = null, activity = null, delivered = null, hasLoaded = true)
        saveAnchor(ChatAnchor())
        scope.launch { saveHistory() }
    }

    private fun perform(action: suspend () -> Unit) {
        if (current.isWorking) return
        current = current.copy(isWorking = true, notice = null)
        scope.launch {
            try {
                action()
                changed()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                current = current.copy(notice = "Operazione non confermata. Controlla la cronologia.")
            } finally {
                current = current.copy(isWorking = false)
            }
            load(older = false)
        }
    }
}
