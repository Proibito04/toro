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
import java.util.UUID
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
    val t3Access: T3Access = T3Access.Unknown,
    /** Newest threads of all of T3 */
    val t3Threads: List<T3ThreadSummary> = emptyList(),
    /** Threads of the open project, which may be older than the ones above. Null = not read yet */
    val projectThreads: List<T3ThreadSummary>? = null,
    val selectedThreadId: String? = null,
    val threadDetail: T3ThreadDetail? = null,
    /** The page with the work of every project */
    val isWorkOpen: Boolean = false,
    val notice: String? = null,
) {
    val registeredProjects: List<ProjectOptionItem>
        get() = projects.filter { it.registered }
    val discoveredFolders: List<ProjectOptionItem>
        get() = projects.filterNot { it.registered }
    val projectJsonList: List<JSONObject>
        get() = projects.map { it.toJson() }

    /** A page covers the list of projects, so the bottom bar is hidden */
    val isNested: Boolean
        get() = isWorkOpen || selectedProjectSlug != null || selectedSessionId != null || selectedThreadId != null

    fun projectWork(slug: String): List<WorkItem> = workItems(
        threads = projectThreads?.takeIf { selectedProjectSlug == slug } ?: t3Threads.filter { it.projectSlug == slug },
        // The project's own answer is newer than the general list
        sessions = projectDetail?.takeIf { it.slug == slug }?.recentSessions.orEmpty() + sessions.filter { it.projectSlug == slug },
    )
}

/** T3 runs next to Toro: a slow answer means it is stuck */
private const val T3_TIMEOUT_MS = 15_000L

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
                val threads = runCatching {
                    JSONObject(api.read("cache-t3-threads").orEmpty()).getJSONArray("threads").rows().map(T3ThreadSummary::read)
                }.getOrDefault(emptyList())
                ProjectsUiState(
                    hasLoaded = rawProjects.isNotEmpty(), projects = projects, sessions = sessions, links = links,
                    t3Threads = threads,
                )
            }
            _state.value = _state.value.copy(
                isReady = true,
                hasLoaded = cached.hasLoaded,
                projects = cached.projects,
                sessions = cached.sessions,
                links = cached.links,
                t3Threads = cached.t3Threads,
            )
            refresh()
        }
    }

    fun refresh() {
        if (!api.isConfigured.value) return
        refreshThreads()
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
                _state.value.selectedThreadId?.let { loadThreadDetail(it) }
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
        // Also reached from a notification while another page is open: the project must end up on top
        _state.value = _state.value.copy(
            selectedProjectSlug = slug, projectDetail = null, projectThreads = null, isWorkOpen = false,
            selectedSessionId = null, sessionDetail = null, selectedThreadId = null, threadDetail = null,
        )
        loadProjectDetail(slug)
    }

    fun closeProject() {
        _state.value = _state.value.copy(selectedProjectSlug = null, projectDetail = null, projectThreads = null)
    }

    fun openWork() {
        _state.value = _state.value.copy(isWorkOpen = true)
        refresh()
    }

    fun closeWork() {
        _state.value = _state.value.copy(isWorkOpen = false)
    }

    private fun loadProjectDetail(slug: String) {
        loadProjectThreads(slug)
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
                    projectThreads = null,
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

    /** [fromOutside]: opened from Today or a notification, so going back leads to the list of projects */
    fun openSession(sessionId: String, fromOutside: Boolean = false) {
        val now = _state.value
        _state.value = now.copy(
            selectedSessionId = sessionId,
            selectedThreadId = null,
            threadDetail = null,
            isWorkOpen = now.isWorkOpen && !fromOutside,
            selectedProjectSlug = now.selectedProjectSlug.takeUnless { fromOutside },
        )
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
    // T3 threads. T3 owns them: the app reads them through Toro and keeps only the last list for offline use
    // =========================================================================

    private var threadsJob: Job? = null

    /** A message that may not have arrived: sending the same text again must not start a second turn */
    private var unconfirmedMessage: Triple<String, String, String>? = null

    private fun readThreads(raw: String) = JSONObject(raw).getJSONArray("threads").rows().map(T3ThreadSummary::read)

    private fun refreshThreads() {
        if (threadsJob?.isActive == true) return
        threadsJob = viewModelScope.launch {
            try {
                val threads = withContext(Dispatchers.IO) {
                    val raw = api.get("/api/t3/threads?limit=40", T3_TIMEOUT_MS)
                    readThreads(raw).also { runCatching { api.write("cache-t3-threads", raw) } }
                }
                _state.value = _state.value.copy(t3Access = T3Access.Ready, t3Threads = threads)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val access = if (e is ApiException && (e.status == 404 || !isSignedInToT3())) T3Access.Off else T3Access.Unavailable
                _state.value = _state.value.copy(
                    t3Access = access,
                    t3Threads = if (access == T3Access.Off) emptyList() else _state.value.t3Threads,
                )
            }
        }
    }

    /** False only when Toro says that it was never signed in to T3 */
    private suspend fun isSignedInToT3(): Boolean = try {
        withContext(Dispatchers.IO) { JSONObject(api.get("/api/t3/status", T3_TIMEOUT_MS)) }.optBoolean("signedIn", true)
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        true
    }

    private fun loadProjectThreads(slug: String) {
        viewModelScope.launch {
            try {
                val threads = withContext(Dispatchers.IO) {
                    readThreads(api.get("/api/t3/threads?limit=30&projectSlug=${Uri.encode(slug)}", T3_TIMEOUT_MS))
                }
                if (_state.value.selectedProjectSlug == slug) _state.value = _state.value.copy(projectThreads = threads)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // refreshThreads tells whether T3 is missing or not answering
            }
        }
    }

    /** T3 has no live events for the app: called while some of its work is open on screen */
    fun pollThreads() {
        refreshThreads()
        _state.value.selectedProjectSlug?.let(::loadProjectThreads)
        _state.value.selectedThreadId?.let { loadThreadDetail(it, quiet = true) }
    }

    fun openThread(threadId: String) {
        _state.value = _state.value.copy(selectedThreadId = threadId, selectedSessionId = null, sessionDetail = null)
        loadThreadDetail(threadId)
    }

    fun closeThread() {
        _state.value = _state.value.copy(selectedThreadId = null, threadDetail = null)
        pollThreads()
    }

    fun refreshActiveThread() {
        _state.value.selectedThreadId?.let { loadThreadDetail(it) }
    }

    private fun loadThreadDetail(threadId: String, quiet: Boolean = false) {
        viewModelScope.launch {
            try {
                val detail = withContext(Dispatchers.IO) {
                    val path = "/api/t3/threads/${Uri.encode(threadId)}"
                    val read = T3ThreadDetail.read(JSONObject(api.get("$path?limit=40", T3_TIMEOUT_MS)))
                    if (read.thread.phase != WorkPhase.NeedsAnswer) read
                    else read.copy(requests = JSONArray(api.get("$path/questions", T3_TIMEOUT_MS)).rows().map(T3QuestionRequest::read))
                }
                if (_state.value.selectedThreadId == threadId) _state.value = _state.value.copy(threadDetail = detail)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!quiet && _state.value.selectedThreadId == threadId) {
                    _state.value = _state.value.copy(notice = "Non riesco a leggere questo lavoro da T3.")
                }
            }
        }
    }

    fun sendThreadMessage(threadId: String, text: String, onSent: () -> Unit) {
        val message = text.trim()
        if (message.isEmpty()) return
        val requestId = unconfirmedMessage?.takeIf { it.first == threadId && it.second == message }?.third
            ?: UUID.randomUUID().toString()
        unconfirmedMessage = Triple(threadId, message, requestId)
        threadAction(threadId, "Messaggio non confermato da T3. Riprova.") {
            api.post(
                "/api/t3/threads/${Uri.encode(threadId)}/messages",
                JSONObject().put("message", message).put("clientRequestId", requestId),
            )
            withContext(Dispatchers.Main) {
                unconfirmedMessage = null
                onSent()
            }
        }
    }

    fun answerThread(threadId: String, requestId: String, answers: Map<String, String>) =
        threadAction(threadId, "Risposta non confermata da T3. Controlla prima di riprovare.") {
            val values = JSONObject().apply { answers.forEach { (id, answer) -> put(id, answer) } }
            api.post(
                "/api/t3/threads/${Uri.encode(threadId)}/questions/${Uri.encode(requestId)}/answer",
                JSONObject().put("answers", values),
            )
        }

    fun stopThread(threadId: String) = threadAction(threadId, "Impossibile confermare l’interruzione.") {
        api.post("/api/t3/threads/${Uri.encode(threadId)}/stop")
    }

    private fun threadAction(threadId: String, failure: String, action: suspend () -> Unit) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) { action() }
                _state.value = _state.value.copy(isWorking = false)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = failure)
            }
            if (_state.value.selectedThreadId == threadId) loadThreadDetail(threadId, quiet = true)
            refreshThreads()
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
