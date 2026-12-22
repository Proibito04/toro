package it.toro.app.feature.hub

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
import it.toro.app.data.*
import it.toro.app.rows
import it.toro.app.str
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

@Immutable
data class HubUiState(
    val isLoading: Boolean = false,
    /** Sections that have answered at least once, and those whose last request failed */
    val loaded: Set<String> = emptySet(),
    val failed: Set<String> = emptySet(),
    val isWorking: Boolean = false,
    val emails: List<EmailItem> = emptyList(),
    val emailAccounts: List<EmailAccountItem> = emptyList(),
    val selectedEmail: EmailItem? = null,
    val unreadOnlyEmails: Boolean = false,
    val notes: List<NoteItem> = emptyList(),
    val memories: List<MemoryItem> = emptyList(),
    val goals: List<GoalItem> = emptyList(),
    val contexts: List<ChatContextItem> = emptyList(),
    val alertsSnapshot: AlertsSnapshot = AlertsSnapshot(),
    val importanceRules: String = "",
    val importanceRulesCustom: Boolean = false,
    val models: ModelsInfo = ModelsInfo(),
    val mcpServers: List<McpServerItem> = emptyList(),
    val telegramConnected: Boolean = false,
    val whatsappConnected: Boolean = false,
    val notice: String? = null,
    val createdDecisionId: String? = null,
    /** ChatGPT opens with this as soon as the screen sees it */
    val chatgptLink: ChatgptLink? = null,
)

class HubViewModel(private val api: ToroApi) : ViewModel() {
    private val _state = MutableStateFlow(HubUiState())
    val state = _state.asStateFlow()

    private val requests = mutableMapOf<String, Job>()

    /** Latest request for a section wins; while the user types a search, only the last text is sent */
    private fun load(id: String, search: Boolean, fallback: String, fetch: suspend () -> (HubUiState.() -> HubUiState)) {
        requests[id]?.cancel()
        _state.value = _state.value.copy(isLoading = true, failed = _state.value.failed - id)
        requests[id] = viewModelScope.launch {
            try {
                if (search) delay(250)
                val update = withContext(Dispatchers.IO) { fetch() }
                _state.value = _state.value.update().copy(isLoading = false, loaded = _state.value.loaded + id)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // A section that never loaded already says so in place of its list
                val notice = if (id in _state.value.loaded) (e as? ApiException)?.message ?: fallback else null
                _state.value = _state.value.copy(
                    isLoading = false, failed = _state.value.failed + id, notice = notice ?: _state.value.notice,
                )
            }
        }
    }

    fun dismissNotice() {
        _state.value = _state.value.copy(notice = null)
    }

    fun consumeCreatedDecision(): String? {
        val id = _state.value.createdDecisionId
        if (id != null) _state.value = _state.value.copy(createdDecisionId = null)
        return id
    }

    // ---- Emails ----

    fun loadEmails(query: String = "", unreadOnly: Boolean = _state.value.unreadOnlyEmails) {
        _state.value = _state.value.copy(unreadOnlyEmails = unreadOnly)
        load("emails", query.isNotBlank(), "Errore caricamento email.") {
            coroutineScope {
                val accounts = async { runCatching { JSONArray(api.get("/api/email/accounts")).rows().map(EmailAccountItem::read) }.getOrNull() }
                val path = buildString {
                    append("/api/email/messages?limit=40")
                    if (unreadOnly) append("&unreadOnly=true")
                    if (query.isNotBlank()) append("&q=${Uri.encode(query.trim())}")
                }
                val messages = JSONArray(api.get(path)).rows().map(EmailItem::read)
                val known = accounts.await();
                { copy(emails = messages, emailAccounts = known ?: emailAccounts) }
            }
        }
    }

    fun openEmail(id: String) {
        val local = _state.value.emails.firstOrNull { it.id == id }
        _state.value = _state.value.copy(selectedEmail = local)
        viewModelScope.launch {
            try {
                val full = withContext(Dispatchers.IO) {
                    EmailItem.read(JSONObject(api.get("/api/email/messages/${Uri.encode(id)}")))
                }
                _state.value = _state.value.copy(selectedEmail = full)
            } catch (_: Exception) {
                // keep cached preview
            }
        }
    }

    fun closeEmail() {
        _state.value = _state.value.copy(selectedEmail = null)
    }

    fun syncEmails(accountSlug: String? = null) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                val body = JSONObject().apply { if (accountSlug != null) put("accountSlug", accountSlug) }
                withContext(Dispatchers.IO) { api.post("/api/mobile/email/sync", body) }
                _state.value = _state.value.copy(isWorking = false, notice = "Sincronizzazione email completata.")
                loadEmails()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Sincronizzazione non riuscita.")
            }
        }
    }

    fun askChatgpt(email: EmailItem) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                val link = api.askChatgpt(ChatgptKind.Email, email.id)
                _state.value = _state.value.copy(isWorking = false, selectedEmail = null, chatgptLink = link)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(
                    isWorking = false, notice = (e as? ApiException)?.message ?: "Impossibile preparare la richiesta ora.",
                )
            }
        }
    }

    fun chatgptOpened(opened: Boolean) {
        _state.value = _state.value.copy(
            chatgptLink = null,
            notice = if (opened) "La risposta che confermi in ChatGPT torna in Oggi come bozza." else CHATGPT_NOT_OPENED,
        )
    }

    /** Toro reads the new mail of this account as it arrives, from now on. */
    fun setEmailListening(account: EmailAccountItem, enabled: Boolean) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) {
                    api.post("/api/email/accounts/${Uri.encode(account.slug)}/listening", JSONObject().put("enabled", enabled))
                }
                _state.value = _state.value.copy(
                    isWorking = false,
                    emailAccounts = _state.value.emailAccounts.map { if (it.id == account.id) it.copy(listening = enabled) else it },
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(
                    isWorking = false, notice = (e as? ApiException)?.message ?: "Modifica non riuscita.",
                )
            }
        }
    }

    fun proposeEmail(accountSlug: String, to: String, cc: String, subject: String, text: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                val body = JSONObject()
                    .put("accountSlug", accountSlug)
                    .put("to", to.trim())
                    .put("subject", subject.trim())
                    .put("text", text.trim())
                    .put("confirmed", false)
                if (cc.isNotBlank()) body.put("cc", cc.trim())
                val res = withContext(Dispatchers.IO) { JSONObject(api.post("/api/email/send", body)) }
                val actionId = res.optString("id").takeIf(String::isNotBlank)
                _state.value = _state.value.copy(
                    isWorking = false,
                    createdDecisionId = actionId,
                    notice = "Bozza email preparata: confermala prima dell'invio.",
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Impossibile preparare l'email.")
            }
        }
    }

    // ---- Notes ----

    fun loadNotes(query: String = "") = load("notes", query.isNotBlank(), "Errore caricamento note.") {
        val path = if (query.isBlank()) "/api/notes?limit=100" else "/api/notes?q=${Uri.encode(query.trim())}&limit=100"
        val list = JSONArray(api.get(path)).rows().map(NoteItem::read);
        { copy(notes = list) }
    }

    fun saveNote(id: String?, title: String, bodyText: String, tagsCsv: String, notebook: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                val tags = tagsCsv.split(',').map { it.trim().trimStart('#') }.filter(String::isNotBlank)
                val body = JSONObject()
                    .put("title", title.trim())
                    .put("body", bodyText.trim())
                    .put("tags", JSONArray(tags))
                    .put("notebook", notebook.trim().ifBlank { JSONObject.NULL })
                withContext(Dispatchers.IO) {
                    if (id == null) api.post("/api/notes", body) else api.patch("/api/notes/${Uri.encode(id)}", body)
                }
                _state.value = _state.value.copy(isWorking = false, notice = "Nota salvata.")
                loadNotes()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore salvataggio nota.")
            }
        }
    }

    fun deleteNote(id: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) { api.delete("/api/notes/${Uri.encode(id)}") }
                _state.value = _state.value.copy(isWorking = false, notice = "Nota eliminata.")
                loadNotes()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore.")
            }
        }
    }

    // ---- Memories ----

    fun loadMemories(query: String = "") = load("memories", query.isNotBlank(), "Errore caricamento memorie.") {
        val path = if (query.isBlank()) "/api/memories?limit=60"
        else "/api/memories/search?q=${Uri.encode(query.trim())}&limit=40"
        val list = JSONArray(api.get(path)).rows().map(MemoryItem::read);
        { copy(memories = list) }
    }

    fun addMemory(title: String, content: String, category: String, pinned: Boolean) {
        if (_state.value.isWorking || title.isBlank() || content.isBlank()) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                val body = JSONObject()
                    .put("title", title.trim())
                    .put("content", content.trim())
                    .put("category", category)
                    .put("pinned", pinned)
                withContext(Dispatchers.IO) { api.post("/api/memories", body) }
                _state.value = _state.value.copy(isWorking = false, notice = "Memoria salvata.")
                loadMemories()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore salvataggio.")
            }
        }
    }

    fun deleteMemory(id: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) { api.delete("/api/memories/${Uri.encode(id)}") }
                _state.value = _state.value.copy(isWorking = false, notice = "Memoria eliminata.")
                loadMemories()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore.")
            }
        }
    }

    // ---- Goals ----

    fun loadGoals() = load("goals", false, "Errore caricamento obiettivi.") {
        val list = JSONArray(api.get("/api/goals?limit=60")).rows().map(GoalItem::read);
        { copy(goals = list) }
    }

    fun addGoal(title: String, description: String, priority: String, targetDate: String) {
        if (_state.value.isWorking || title.isBlank()) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                val body = JSONObject()
                    .put("title", title.trim())
                    .put("description", description.trim())
                    .put("priority", priority)
                if (targetDate.isNotBlank()) body.put("targetDate", targetDate.trim())
                withContext(Dispatchers.IO) { api.post("/api/goals", body) }
                _state.value = _state.value.copy(isWorking = false, notice = "Obiettivo aggiunto.")
                loadGoals()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore.")
            }
        }
    }

    fun updateGoalStatus(id: String, status: String, progressNotes: String? = null) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                val body = JSONObject().put("status", status)
                if (progressNotes != null) body.put("progressNotes", progressNotes)
                withContext(Dispatchers.IO) { api.patch("/api/goals/${Uri.encode(id)}", body) }
                _state.value = _state.value.copy(isWorking = false, notice = "Obiettivo aggiornato.")
                loadGoals()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore.")
            }
        }
    }

    // ---- Tracked Chats, Contexts, Mute & Exclude ----

    fun loadContexts() = load("contexts", false, "Errore contesti.") {
        coroutineScope {
            val alerts = async { runCatching { AlertsSnapshot.read(JSONObject(api.get("/api/mobile/alerts"))) }.getOrNull() }
            val list = JSONArray(api.get("/api/conversations/contexts?includeEmpty=true&limit=60"))
                .rows().map(ChatContextItem::read)
            val snapshot = alerts.await();
            { copy(contexts = list, alertsSnapshot = snapshot ?: alertsSnapshot) }
        }
    }

    fun refreshChatContext(conversationId: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) {
                    api.post("/api/conversations/${Uri.encode(conversationId)}/context", JSONObject().put("force", true))
                }
                _state.value = _state.value.copy(isWorking = false, notice = "Contesto aggiornato con AI.")
                loadContexts()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore aggiornamento.")
            }
        }
    }

    fun saveChatContextManual(conversationId: String, text: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) {
                    api.patch("/api/conversations/${Uri.encode(conversationId)}/context", JSONObject().put("context", text.trim()))
                }
                _state.value = _state.value.copy(isWorking = false, notice = "Contesto salvato.")
                loadContexts()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore.")
            }
        }
    }

    fun muteConversation(conversationId: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) { api.post("/api/mobile/conversations/${Uri.encode(conversationId)}/mute") }
                _state.value = _state.value.copy(isWorking = false, notice = "Avvisi silenziati. Lo storico resta attivo.")
                loadContexts()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore.")
            }
        }
    }

    fun excludeConversation(conversationId: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) {
                    api.post(
                        "/api/mobile/conversations/${Uri.encode(conversationId)}/exclude",
                        JSONObject().put("confirm", true),
                    )
                }
                _state.value = _state.value.copy(isWorking = false, notice = "Chat esclusa e storico eliminato.")
                loadContexts()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore.")
            }
        }
    }

    fun unmuteChat(muteId: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) { api.post("/api/mobile/muted/${Uri.encode(muteId)}/unmute") }
                _state.value = _state.value.copy(isWorking = false, notice = "Avvisi riattivati.")
                loadContexts()
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore.")
            }
        }
    }

    fun includeChat(exclusionId: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) { api.post("/api/mobile/excluded/${Uri.encode(exclusionId)}/include") }
                _state.value = _state.value.copy(isWorking = false, notice = "Chat nuovamente monitorata.")
                loadContexts()
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore.")
            }
        }
    }

    // ---- Rules, Models, MCP & Health ----

    fun loadRulesAndSystem() = load("rules", false, "Errore caricamento.") {
        coroutineScope {
            val rulesDef = async { runCatching { JSONObject(api.get("/api/mobile/rules")) }.getOrNull() }
            val modelsDef = async { runCatching { ModelsInfo.read(JSONObject(api.get("/api/mobile/models"))) }.getOrNull() }
            val mcpDef = async { runCatching { JSONArray(api.get("/api/mcp/servers")).rows().map(McpServerItem::read) }.getOrNull() }
            val healthDef = async { runCatching { JSONObject(api.get("/health")) }.getOrNull() }
            val rules = rulesDef.await()
            val modelsInfo = modelsDef.await()
            val servers = mcpDef.await()
            val health = healthDef.await()
            if (rules == null && modelsInfo == null) throw IOException("Toro non risponde. Riprova tra poco.");
            {
                copy(
                    importanceRules = rules?.str("rules") ?: importanceRules,
                    importanceRulesCustom = rules?.optBoolean("isCustom", false) ?: importanceRulesCustom,
                    models = modelsInfo ?: models,
                    mcpServers = servers ?: mcpServers,
                    telegramConnected = health?.optBoolean("telegramUserConnected", false) ?: telegramConnected,
                    whatsappConnected = health?.optBoolean("whatsappConnected", false) ?: whatsappConnected,
                )
            }
        }
    }

    fun saveImportanceRules(text: String?) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                val body = JSONObject().put("rules", text?.trim()?.takeIf(String::isNotBlank) ?: JSONObject.NULL)
                val res = withContext(Dispatchers.IO) { JSONObject(api.post("/api/mobile/rules", body)) }
                _state.value = _state.value.copy(
                    isWorking = false,
                    importanceRules = res.str("rules"),
                    importanceRulesCustom = res.optBoolean("isCustom", false),
                    notice = if (text == null) "Regola ripristinata a predefinita." else "Regola di importanza salvata.",
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore salvataggio regola.")
            }
        }
    }

    fun reloadMcpServers() {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                val list = withContext(Dispatchers.IO) {
                    JSONArray(api.post("/api/mcp/reload")).rows().map(McpServerItem::read)
                }
                _state.value = _state.value.copy(isWorking = false, mcpServers = list, notice = "Server MCP ricaricati.")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore MCP.")
            }
        }
    }
}
