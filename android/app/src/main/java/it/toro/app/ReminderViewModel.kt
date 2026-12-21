package it.toro.app

import android.net.Uri
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import java.io.IOException
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject

class ReminderViewModel internal constructor(private val api: ToroApi) : ViewModel() {
    private val _state = MutableStateFlow(ReminderState())
    internal val state = _state.asStateFlow()
    private var current: ReminderState
        get() = _state.value
        set(value) { _state.value = value }
    private val _changes = MutableSharedFlow<Unit>(extraBufferCapacity = 1)
    internal val changes = _changes.asSharedFlow()
    private var listing: Job? = null
    private var opening: Job? = null
    private val drafts = mutableMapOf<String?, ReminderDraft>()
    private val saving = mutableMapOf<String?, Job>()
    private val storage = Mutex()

    fun select(projectSlug: String? = null, reminderId: String? = null) {
        closeDetail()
        applyFilter(ReminderFilter(projectSlug))
        if (reminderId != null) {
            opening = viewModelScope.launch {
                try {
                    current.items.firstOrNull { it.id == reminderId }?.let { showDetail(it) }
                    val result = fetch(reminderId)
                    if (current.detail == null) showDetail(result)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    listing?.join()
                    val local = current.items.firstOrNull { it.id == reminderId }
                    if (local != null) {
                        showDetail(local)
                        current = current.copy(notice = ReminderNotice("Copia locale · dati da aggiornare"))
                    } else {
                        current = current.copy(notice = ReminderNotice("Impossibile aprire il promemoria."))
                    }
                }
            }
        }
    }

    internal fun applyFilter(filter: ReminderFilter) {
        val draft = drafts[filter.projectSlug]
        val preserve = filter == current.filter.copy(limit = filter.limit)
        current = current.copy(
            filter = filter, items = if (preserve) current.items else emptyList(),
            hasMore = false, isReady = draft != null, draft = draft ?: ReminderDraft()
        )
        reload()
    }

    fun refresh() {
        if (listing?.isActive != true) reload()
    }

    private fun reload() {
        listing?.cancel()
        val filter = current.filter
        val slug = filter.projectSlug
        val status = if (filter.isDone) "done" else "open"
        val path = buildString {
            append("/api/reminders?status=$status&limit=${filter.limit + 1}")
            if (slug != null) append("&projectSlug=${Uri.encode(slug)}")
            if (filter.category != null) append("&category=${Uri.encode(filter.category)}")
        }
        val cacheKey = localKey("reminders-$status", slug)
        listing = viewModelScope.launch {
            current = current.copy(isLoading = true)
            if (!current.isReady) {
                val restored = withContext(Dispatchers.IO) {
                    runCatching {
                        val row = JSONObject(api.read(localKey("reminders-draft", slug)).orEmpty())
                        ReminderDraft(row.str("text"), row.str("requestId"))
                    }.getOrNull()
                } ?: ReminderDraft()
                drafts[slug] = restored
                current = current.copy(draft = restored, isReady = true)
            }
            if (current.items.isEmpty() && filter.category == null) {
                val cached = withContext(Dispatchers.IO) {
                    runCatching { JSONArray(api.read(cacheKey).orEmpty()).rows().map { Reminder.read(it) } }.getOrNull()
                }
                if (!cached.isNullOrEmpty()) current = current.copy(
                    items = cached.take(filter.limit), isOffline = true, hasMore = cached.size > filter.limit
                )
            }
            try {
                val (response, categories) = withContext(Dispatchers.IO) {
                    val raw = api.get(path)
                    val rows = JSONArray(raw).rows().map { Reminder.read(it) }
                    if (filter.category == null) runCatching { api.write(cacheKey, raw) }
                    val labels = runCatching {
                        JSONArray(api.get("/api/reminder-categories")).rows().map { it.str("name") }
                    }.getOrDefault(emptyList())
                    rows to (labels + rows.flatMap { it.categories }).filter(String::isNotBlank)
                        .distinctBy { it.lowercase() }.sortedWith(String.CASE_INSENSITIVE_ORDER)
                }
                current = current.copy(items = response.take(filter.limit), categories = categories,
                    hasMore = response.size > filter.limit, isOffline = false, isLoading = false)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                current = current.copy(isOffline = true, isLoading = false)
            }
        }
    }

    private suspend fun storeDraft(slug: String?, draft: ReminderDraft) = storage.withLock {
        val value = JSONObject().put("text", draft.text).put("requestId", draft.requestId)
        api.write(localKey("reminders-draft", slug), value.toString())
    }

    internal fun edit(text: String) {
        val slug = current.filter.projectSlug
        val draft = ReminderDraft(text)
        drafts[slug] = draft
        current = current.copy(draft = draft)
        saving[slug]?.cancel()
        saving[slug] = viewModelScope.launch {
            delay(180)
            try {
                storeDraft(slug, draft)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                current = current.copy(notice = ReminderNotice("Impossibile conservare la bozza sul telefono."))
            }
        }
    }

    internal fun add() {
        val slug = current.filter.projectSlug
        val draft = current.draft
        if (!current.isReady || draft.text.isBlank() || current.isWorking) return
        val outgoing = draft.copy(requestId = draft.requestId.ifEmpty { UUID.randomUUID().toString() })
        saving.remove(slug)?.cancel()
        drafts[slug] = outgoing
        current = current.copy(draft = outgoing)
        mutate {
            storeDraft(slug, outgoing)
            val alreadyCreated = draft.requestId.isNotBlank() && when (
                JSONObject(api.get("/api/mobile/reminders/requests/${outgoing.requestId}")).str("status")
            ) {
                "completed" -> true
                "unknown" -> false
                else -> throw IOException()
            }
            val created = if (alreadyCreated) emptyList() else {
                val body = JSONObject().put("text", outgoing.text).put("projectSlug", slug)
                    .put("requestId", outgoing.requestId)
                JSONObject(api.post("/api/mobile/reminders/quick", body))
                    .getJSONArray("reminders").rows().map { Reminder.read(it) }
            }
            storeDraft(slug, ReminderDraft())
            drafts[slug] = ReminderDraft()
            if (slug == current.filter.projectSlug) {
                current = current.copy(
                    draft = ReminderDraft(),
                    filter = current.filter.copy(isDone = false, category = null),
                    items = if (current.filter.isDone) emptyList() else current.items
                )
            }
            when {
                alreadyCreated -> ReminderNotice("Inserimento già ricevuto.")
                created.size == 1 -> ReminderNotice("Aggiunto · ${formatReminderDue(created.single().dueAt)}") {
                    verify(created.single())
                    api.delete(created.single().path)
                }
                else -> ReminderNotice("${created.size} promemoria aggiunti") {
                    created.forEach { verify(it) }
                    created.forEach { api.delete(it.path) }
                }
            }
        }
    }

    internal fun open(reminder: Reminder) {
        closeDetail()
        showDetail(reminder)
    }

    private fun showDetail(reminder: Reminder) {
        current = current.copy(detail = reminder, original = null)
    }

    internal fun closeDetail() {
        opening?.cancel()
        current = current.copy(detail = null, original = null)
    }

    internal fun previewSource(reminder: Reminder) {
        viewModelScope.launch {
            val result = try {
                withContext(Dispatchers.IO) {
                    val message = JSONObject(api.get("/api/mobile/messages/${Uri.encode(reminder.sourceMessageId)}"))
                    listOf(message.str("senderName"), message.str("content")).filter(String::isNotEmpty).joinToString("\n")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) { "Messaggio originale non disponibile." }
            if (current.detail?.id == reminder.id) current = current.copy(original = result)
        }
    }

    private val Reminder.path get() = "/api/reminders/${Uri.encode(id)}"

    private suspend fun fetch(id: String) = withContext(Dispatchers.IO) {
        Reminder.read(JSONObject(api.get("/api/reminders/${Uri.encode(id)}")))
    }

    private class ChangedReminder : IOException()

    private suspend fun verify(reminder: Reminder) {
        val latest = fetch(reminder.id)
        if (latest.updatedAt != reminder.updatedAt || latest.status != reminder.status) throw ChangedReminder()
    }

    internal fun toggle(reminder: Reminder) = mutate {
        val path = "/api/mobile/reminders/${Uri.encode(reminder.id)}"
        val version = JSONObject().put("updatedAt", reminder.updatedAt)
        if (reminder.status == "cancelled") {
            verify(reminder)
            val reopened = Reminder.read(JSONObject(api.post("${reminder.path}/reopen")))
            ReminderNotice("Promemoria ripristinato") {
                verify(reopened)
                api.delete(reminder.path)
            }
        } else if (reminder.isDone) {
            val reopened = Reminder.read(JSONObject(api.post("$path/reopen", version)))
            ReminderNotice("Promemoria riaperto") {
                api.post("$path/undo-reopen", JSONObject().put("updatedAt", reopened.updatedAt))
            }
        } else {
            val result = JSONObject(api.post("$path/complete", version))
            val completed = Reminder.read(result.getJSONObject("completed"))
            val next = result.optJSONObject("nextReminder")?.let { Reminder.read(it) }
            val label = if (next == null) "Promemoria completato" else "Prossima scadenza · ${formatReminderDue(next.dueAt)}"
            ReminderNotice(label) {
                val body = JSONObject().put("updatedAt", completed.updatedAt).put("nextReminderId", next?.id)
                api.post("$path/undo-complete", body)
            }
        }
    }

    internal fun delete(reminder: Reminder) = mutate {
        verify(reminder)
        val deleted = Reminder.read(JSONObject(api.delete(reminder.path)))
        ReminderNotice("Promemoria eliminato") {
            verify(deleted)
            api.post("${deleted.path}/reopen")
        }
    }

    internal fun save(original: Reminder, edited: Reminder) = mutate {
        verify(original)
        val updated = Reminder.read(JSONObject(api.patch(original.path, edited.patch(original))))
        ReminderNotice("Modifiche salvate") {
            verify(updated)
            api.patch(original.path, original.patch(updated))
        }
    }

    internal fun snooze(reminder: Reminder, minutes: Int = 60, until: Instant? = null) = mutate {
        verify(reminder)
        val body = if (until == null) JSONObject().put("minutes", minutes) else JSONObject().put("until", until.toString())
        val postponed = Reminder.read(JSONObject(api.post("${reminder.path}/snooze", body)))
        ReminderNotice("Rinviato · ${formatReminderDue(postponed.dueAt)}") {
            verify(postponed)
            api.patch(reminder.path, JSONObject().put("dueAt", reminder.dueAt?.toString() ?: JSONObject.NULL))
        }
    }

    internal fun dismiss(notice: ReminderNotice, undo: Boolean) {
        if (current.notice !== notice) return
        current = current.copy(notice = null)
        if (undo && notice.undo != null) mutate { notice.undo.invoke(); ReminderNotice("Azione annullata") }
    }

    private fun mutate(action: suspend () -> ReminderNotice) {
        if (current.isWorking) return
        val open = current.detail
        current = current.copy(isWorking = true, notice = null)
        viewModelScope.launch {
            val result = try {
                val notice = action()
                if (current.detail === open) closeDetail()
                _changes.tryEmit(Unit)
                notice
            } catch (e: CancellationException) {
                throw e
            } catch (_: ChangedReminder) {
                ReminderNotice("Promemoria già cambiato. Riaprilo per vedere le modifiche.")
            } catch (e: ApiException) {
                when (e.status) {
                    400 -> ReminderNotice("Controlla i dati inseriti. Usa una riga per promemoria, fino a 30 righe.")
                    409 -> ReminderNotice("Operazione già elaborata o promemoria cambiato. Verifica l’elenco.")
                    else -> ReminderNotice("Operazione non confermata. Verifica l’elenco aggiornato.")
                }
            } catch (_: Exception) {
                ReminderNotice("Operazione non confermata. Controlla l’elenco prima di riprovare.")
            }
            current = current.copy(isWorking = false, notice = result)
            reload()
        }
    }

}
