package it.toro.app.feature.projects

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.Immutable
import androidx.core.content.FileProvider
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import it.toro.app.ApiException
import it.toro.app.ToroApi
import it.toro.app.data.*
import it.toro.app.rows
import it.toro.app.str
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

@Immutable
data class LinkableChat(
    val id: String,
    val title: String,
    val source: String,
    val chatType: String,
)

@Immutable
data class ProjectsUiState(
    val isReady: Boolean = false,
    /** Projects are known, from the local copy or the server, even when there are none */
    val hasLoaded: Boolean = false,
    val isLoading: Boolean = false,
    val isOffline: Boolean = false,
    val isWorking: Boolean = false,
    val projects: List<ProjectOptionItem> = emptyList(),
    val sessions: List<CodexSessionSummary> = emptyList(),
    val links: List<ChatProjectLink> = emptyList(),
    val linkableChats: List<LinkableChat> = emptyList(),
    val selectedProjectSlug: String? = null,
    val projectDetail: ProjectDetailSnapshot? = null,
    val selectedSessionId: String? = null,
    val sessionDetail: CodexSessionDetail? = null,
    val notice: String? = null,
) {
    val registeredProjects: List<ProjectOptionItem>
        get() = projects.filter { it.registered }
    val discoveredFolders: List<ProjectOptionItem>
        get() = projects.filterNot { it.registered }
    val projectJsonList: List<JSONObject>
        get() = projects.map { it.toJson() }
}

class ProjectsViewModel(private val api: ToroApi) : ViewModel() {
    private val _state = MutableStateFlow(ProjectsUiState())
    val state = _state.asStateFlow()

    private var refreshJob: Job? = null

    init {
        restoreCache()
    }

    private fun restoreCache() {
        viewModelScope.launch {
            val cached = withContext(Dispatchers.IO) {
                val rawProjects = runCatching { api.read("cache-projects") }.getOrNull().orEmpty()
                val projects = runCatching {
                    JSONArray(rawProjects).rows().map(ProjectOptionItem::read)
                }.getOrDefault(emptyList())
                val sessions = runCatching {
                    JSONArray(api.read("cache-sessions").orEmpty()).rows().map(CodexSessionSummary::read)
                }.getOrDefault(emptyList())
                val links = runCatching {
                    JSONArray(api.read("cache-links").orEmpty()).rows().map(ChatProjectLink::read)
                }.getOrDefault(emptyList())
                ProjectsUiState(
                    hasLoaded = rawProjects.isNotEmpty(), projects = projects, sessions = sessions, links = links,
                )
            }
            _state.value = _state.value.copy(
                isReady = true,
                hasLoaded = cached.hasLoaded,
                projects = cached.projects,
                sessions = cached.sessions,
                links = cached.links,
            )
            refresh()
        }
    }

    fun refresh() {
        if (!api.isConfigured.value) return
        if (refreshJob?.isActive == true) return
        refreshJob = viewModelScope.launch {
            _state.value = _state.value.copy(isLoading = true)
            try {
                val triple = withContext(Dispatchers.IO) {
                    coroutineScope {
                        val pDef = async { runCatching { api.get("/api/mobile/projects") }.getOrNull() }
                        val sDef = async { runCatching { api.get("/api/codex/sessions?limit=25") }.getOrNull() }
                        val lDef = async { runCatching { api.get("/api/mobile/links") }.getOrNull() }
                        val rawP = pDef.await()
                        val rawS = sDef.await()
                        val rawL = lDef.await()
                        if (rawP == null && rawS == null) throw IllegalStateException("offline")
                        rawP?.let { runCatching { api.write("cache-projects", it) } }
                        rawS?.let { runCatching { api.write("cache-sessions", it) } }
                        rawL?.let { runCatching { api.write("cache-links", it) } }
                        Triple(
                            rawP?.let { JSONArray(it).rows().map(ProjectOptionItem::read) } ?: _state.value.projects,
                            rawS?.let { JSONArray(it).rows().map(CodexSessionSummary::read) } ?: _state.value.sessions,
                            rawL?.let { JSONArray(it).rows().map(ChatProjectLink::read) } ?: _state.value.links,
                        )
                    }
                }
                _state.value = _state.value.copy(
                    isReady = true,
                    hasLoaded = true,
                    isLoading = false,
                    isOffline = false,
                    projects = triple.first,
                    sessions = triple.second,
                    links = triple.third,
                )
                _state.value.selectedProjectSlug?.let { loadProjectDetail(it) }
                _state.value.selectedSessionId?.let { loadSessionDetail(it) }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                _state.value = _state.value.copy(isReady = true, isLoading = false, isOffline = true)
            }
        }
    }

    fun dismissNotice() {
        _state.value = _state.value.copy(notice = null)
    }

    fun openProject(slug: String) {
        _state.value = _state.value.copy(selectedProjectSlug = slug, projectDetail = null)
        loadProjectDetail(slug)
    }

    fun closeProject() {
        _state.value = _state.value.copy(selectedProjectSlug = null, projectDetail = null)
    }

    private fun loadProjectDetail(slug: String) {
        viewModelScope.launch {
            try {
                val detail = withContext(Dispatchers.IO) {
                    ProjectDetailSnapshot.read(JSONObject(api.get("/api/mobile/projects/${Uri.encode(slug)}")))
                }
                if (_state.value.selectedProjectSlug == slug) {
                    _state.value = _state.value.copy(projectDetail = detail)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (_state.value.selectedProjectSlug == slug) {
                    _state.value = _state.value.copy(notice = e.message ?: "Impossibile caricare il progetto.")
                }
            }
        }
    }

    fun resolveOrRegisterProject(query: String, explicitPath: String? = null) {
        if (_state.value.isWorking || query.isBlank()) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true, notice = null)
            try {
                val body = JSONObject().put("query", query.trim())
                if (!explicitPath.isNullOrBlank()) body.put("path", explicitPath.trim())
                val res = withContext(Dispatchers.IO) {
                    JSONObject(api.post("/api/mobile/projects/resolve", body))
                }
                val status = res.str("status")
                if (status == "found") {
                    val slug = res.getJSONObject("project").str("slug")
                    _state.value = _state.value.copy(isWorking = false, notice = "Progetto $slug pronto.")
                    refresh()
                    openProject(slug)
                } else {
                    _state.value = _state.value.copy(isWorking = false, notice = "Progetto non trovato o ambiguo.")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore registrazione.")
            }
        }
    }

    fun removeProject(slug: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) { api.delete("/api/projects/${Uri.encode(slug)}") }
                _state.value = _state.value.copy(
                    isWorking = false,
                    selectedProjectSlug = null,
                    projectDetail = null,
                    notice = "Progetto $slug rimosso dal registro.",
                )
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore rimozione.")
            }
        }
    }

    // =========================================================================
    // Codex Sessions
    // =========================================================================

    fun openSession(sessionId: String) {
        _state.value = _state.value.copy(selectedSessionId = sessionId)
        loadSessionDetail(sessionId)
    }

    fun closeSession() {
        _state.value = _state.value.copy(selectedSessionId = null, sessionDetail = null)
    }

    fun refreshActiveSession() {
        _state.value.selectedSessionId?.let(::loadSessionDetail)
    }

    private fun loadSessionDetail(sessionId: String) {
        viewModelScope.launch {
            try {
                val detail = withContext(Dispatchers.IO) {
                    CodexSessionDetail.read(JSONObject(api.get("/api/codex/sessions/${Uri.encode(sessionId)}")))
                }
                if (_state.value.selectedSessionId == sessionId) {
                    _state.value = _state.value.copy(sessionDetail = detail)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (_state.value.selectedSessionId == sessionId) {
                    _state.value = _state.value.copy(notice = e.message ?: "Impossibile aprire la sessione.")
                }
            }
        }
    }

    fun startCodexSession(projectSlug: String?, prompt: String, useWorktree: Boolean = false) {
        if (_state.value.isWorking || prompt.isBlank()) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true, notice = "Avvio Codex in corso…")
            try {
                val body = JSONObject()
                    .put("projectSlug", projectSlug ?: "host")
                    .put("prompt", prompt.trim())
                    .put("useWorktree", useWorktree)
                val res = withContext(Dispatchers.IO) {
                    JSONObject(api.post("/api/codex/sessions", body))
                }
                val sessionId = res.optJSONObject("session")?.str("id").orEmpty()
                _state.value = _state.value.copy(isWorking = false, notice = "Sessione Codex completata.")
                refresh()
                if (sessionId.isNotBlank()) openSession(sessionId)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore avvio Codex.")
                refresh()
            }
        }
    }

    fun continueCodexSession(sessionId: String, prompt: String) {
        if (_state.value.isWorking || prompt.isBlank()) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true, notice = "Invio istruzione a Codex…")
            try {
                withContext(Dispatchers.IO) {
                    api.post(
                        "/api/codex/sessions/${Uri.encode(sessionId)}/message",
                        JSONObject().put("prompt", prompt.trim())
                    )
                }
                _state.value = _state.value.copy(isWorking = false, notice = "Turno Codex completato.")
                loadSessionDetail(sessionId)
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore continuazione.")
                loadSessionDetail(sessionId)
            }
        }
    }

    fun cancelActiveTurn(sessionId: String, turnId: String) {
        if (_state.value.isWorking || turnId.isBlank()) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) {
                    api.post(
                        "/api/mobile/sessions/${Uri.encode(sessionId)}/cancel",
                        JSONObject().put("turnId", turnId)
                    )
                }
                _state.value = _state.value.copy(isWorking = false, notice = "Turno Codex interrotto.")
                loadSessionDetail(sessionId)
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _state.value = _state.value.copy(
                    isWorking = false,
                    notice = if (e.status == 409) "Il turno visualizzato è già cambiato o terminato. Scheda aggiornata." else e.message,
                )
                loadSessionDetail(sessionId)
            } catch (_: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = "Impossibile confermare l'interruzione.")
                loadSessionDetail(sessionId)
            }
        }
    }

    // =========================================================================
    // Chat <-> Project Links & Files
    // =========================================================================

    fun loadLinkableChats() {
        viewModelScope.launch {
            try {
                val chats = withContext(Dispatchers.IO) {
                    JSONArray(api.get("/api/conversations?limit=60")).rows()
                        .filter { it.str("source") in setOf("whatsapp", "telegram_user") }
                        .map { LinkableChat(it.str("id"), it.str("title"), it.str("source"), it.str("chatType")) }
                }
                _state.value = _state.value.copy(linkableChats = chats)
            } catch (_: Exception) {
                // ignore
            }
        }
    }

    fun linkChat(projectSlug: String, conversationId: String, autoTriage: Boolean, instructions: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                val body = JSONObject()
                    .put("conversationId", conversationId)
                    .put("autoTriage", autoTriage)
                if (instructions.isNotBlank()) body.put("triageInstructions", instructions.trim())
                withContext(Dispatchers.IO) {
                    api.post("/api/projects/${Uri.encode(projectSlug)}/links", body)
                }
                _state.value = _state.value.copy(isWorking = false, notice = "Chat collegata a $projectSlug.")
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore collegamento.")
            }
        }
    }

    fun unlinkChat(linkId: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) { api.delete("/api/links/${Uri.encode(linkId)}") }
                _state.value = _state.value.copy(isWorking = false, notice = "Collegamento rimosso.")
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore.")
            }
        }
    }

    fun openProjectFile(context: Context, projectSlug: String, fileName: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                val (bytes, mime) = withContext(Dispatchers.IO) {
                    api.getBytes("/api/mobile/projects/${Uri.encode(projectSlug)}/files/${Uri.encode(fileName)}")
                }
                val file = withContext(Dispatchers.IO) {
                    val dir = File(context.cacheDir, "downloads").apply { mkdirs() }
                    val safe = fileName.replace(Regex("[^a-zA-Z0-9._-]"), "_")
                    File(dir, safe).apply { writeBytes(bytes) }
                }
                val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
                val intent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, mime.substringBefore(';'))
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                runCatching { context.startActivity(Intent.createChooser(intent, fileName)) }
                _state.value = _state.value.copy(isWorking = false)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Impossibile scaricare il file.")
            }
        }
    }
}
