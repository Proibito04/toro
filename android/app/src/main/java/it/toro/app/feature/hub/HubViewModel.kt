package it.toro.app.feature.hub

import android.net.Uri
import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import it.toro.app.ToroApi
import it.toro.app.data.*
import it.toro.app.rows
import it.toro.app.str
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

@Immutable
data class HubUiState(
    val isLoading: Boolean = false,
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
)

class HubViewModel(private val api: ToroApi) : ViewModel() {
    private val _state = MutableStateFlow(HubUiState())
    val state = _state.asStateFlow()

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
        _state.value = _state.value.copy(isLoading = true, unreadOnlyEmails = unreadOnly)
        viewModelScope.launch {
            try {
                val pair = withContext(Dispatchers.IO) {
                    coroutineScope {
                        val accDef = async { runCatching { JSONArray(api.get("/api/email/accounts")).rows().map(EmailAccountItem::read) }.getOrDefault(emptyList()) }
                        val path = buildString {
                            append("/api/email/messages?limit=40")
                            if (unreadOnly) append("&unreadOnly=true")
                            if (query.isNotBlank()) append("&q=${Uri.encode(query.trim())}")
                        }
                        val mailDef = async { JSONArray(api.get(path)).rows().map(EmailItem::read) }
                        accDef.await() to mailDef.await()
                    }
                }
                _state.value = _state.value.copy(isLoading = false, emailAccounts = pair.first, emails = pair.second)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isLoading = false, notice = e.message ?: "Errore caricamento email.")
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

    fun loadNotes(query: String = "") {
        _state.value = _state.value.copy(isLoading = true)
        viewModelScope.launch {
            try {
                val path = if (query.isBlank()) "/api/notes?limit=100" else "/api/notes?q=${Uri.encode(query.trim())}&limit=100"
                val list = withContext(Dispatchers.IO) { JSONArray(api.get(path)).rows().map(NoteItem::read) }
                _state.value = _state.value.copy(isLoading = false, notes = list)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isLoading = false, notice = e.message ?: "Errore caricamento note.")
            }
        }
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

    fun loadMemories(query: String = "") {
        _state.value = _state.value.copy(isLoading = true)
        viewModelScope.launch {
            try {
                val path = if (query.isBlank()) "/api/memories?limit=60"
                else "/api/memories/search?q=${Uri.encode(query.trim())}&limit=40"
                val list = withContext(Dispatchers.IO) { JSONArray(api.get(path)).rows().map(MemoryItem::read) }
                _state.value = _state.value.copy(isLoading = false, memories = list)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isLoading = false, notice = e.message ?: "Errore caricamento memorie.")
            }
        }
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

    fun loadGoals() {
        _state.value = _state.value.copy(isLoading = true)
        viewModelScope.launch {
            try {
                val list = withContext(Dispatchers.IO) {
                    JSONArray(api.get("/api/goals?limit=60")).rows().map(GoalItem::read)
                }
                _state.value = _state.value.copy(isLoading = false, goals = list)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isLoading = false, notice = e.message ?: "Errore caricamento obiettivi.")
            }
        }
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

    fun loadContexts() {
        _state.value = _state.value.copy(isLoading = true)
        viewModelScope.launch {
            try {
                val pair = withContext(Dispatchers.IO) {
                    coroutineScope {
                        val ctxDef = async {
                            JSONArray(api.get("/api/conversations/contexts?includeEmpty=true&limit=60"))
                                .rows().map(ChatContextItem::read)
                        }
                        val altDef = async {
                            runCatching { AlertsSnapshot.read(JSONObject(api.get("/api/mobile/alerts"))) }
                                .getOrDefault(AlertsSnapshot())
                        }
                        ctxDef.await() to altDef.await()
                    }
                }
                _state.value = _state.value.copy(isLoading = false, contexts = pair.first, alertsSnapshot = pair.second)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isLoading = false, notice = e.message ?: "Errore contesti.")
            }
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

    fun loadRulesAndSystem() {
        _state.value = _state.value.copy(isLoading = true)
        viewModelScope.launch {
            try {
                val res = withContext(Dispatchers.IO) {
                    coroutineScope {
                        val rulesDef = async { runCatching { JSONObject(api.get("/api/mobile/rules")) }.getOrNull() }
                        val modelsDef = async { runCatching { ModelsInfo.read(JSONObject(api.get("/api/mobile/models"))) }.getOrDefault(ModelsInfo()) }
                        val mcpDef = async { runCatching { JSONArray(api.get("/api/mcp/servers")).rows().map(McpServerItem::read) }.getOrDefault(emptyList()) }
                        val healthDef = async { runCatching { JSONObject(api.get("/health")) }.getOrNull() }
                        listOf(rulesDef.await(), modelsDef.await(), mcpDef.await(), healthDef.await())
                    }
                }
                val rulesObj = res[0] as? JSONObject
                val models = res[1] as ModelsInfo
                @Suppress("UNCHECKED_CAST")
                val mcps = res[2] as List<McpServerItem>
                val health = res[3] as? JSONObject
                _state.value = _state.value.copy(
                    isLoading = false,
                    importanceRules = rulesObj?.str("rules").orEmpty(),
                    importanceRulesCustom = rulesObj?.optBoolean("isCustom", false) ?: false,
                    models = models,
                    mcpServers = mcps,
                    telegramConnected = health?.optBoolean("telegramUserConnected", false) ?: false,
                    whatsappConnected = health?.optBoolean("whatsappConnected", false) ?: false,
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isLoading = false, notice = e.message ?: "Errore caricamento.")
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
