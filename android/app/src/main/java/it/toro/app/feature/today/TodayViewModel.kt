package it.toro.app.feature.today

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
import it.toro.app.core.network.PrivateApi
import it.toro.app.core.network.PrivateBlockedException
import it.toro.app.data.*
import it.toro.app.rows
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Dns
import org.json.JSONArray
import org.json.JSONObject

@Immutable
data class TodayUiState(
    /** The local copy has been read: there is something definitive to draw, even if it is empty */
    val isReady: Boolean = false,
    /** Decisions and alerts are known, from the local copy or the server */
    val hasLoaded: Boolean = false,
    val isLoading: Boolean = false,
    val isOffline: Boolean = false,
    val isWorking: Boolean = false,
    val decisions: List<DecisionItem> = emptyList(),
    val alerts: AlertsSnapshot = AlertsSnapshot(),
    val jobs: JobsSnapshot = JobsSnapshot(),
    val briefing: BriefingSnapshot = BriefingSnapshot(),
    val activeDecision: DecisionItem? = null,
    val activeAlert: AlertItem? = null,
    val showJobsSheet: Boolean = false,
    val notice: String? = null,
    /** When decisions and alerts were last both read from the server (0 = not yet) */
    val syncedAt: Long = 0L,
    /** ChatGPT opens with this as soon as the screen sees it */
    val chatgptLink: ChatgptLink? = null,
) {
    /** A draft that answers an alert is reached from the alert: one message, one card */
    val openDecisions: List<DecisionItem> = withoutAlertDrafts(decisions, alerts)
    val urgentCount: Int
        get() = openDecisions.count { it.isUrgent } + alerts.waiting.count { it.isUrgent }
    val badgeCount: Int
        get() = openDecisions.size + alerts.waiting.size + jobs.runs.asking.size

    internal fun decisionsWithoutWorkflows(requests: Map<String, String>) =
        openDecisions.filterNot { it.locked && it.id in requests.values }

    internal fun badgeCountWith(requests: Map<String, String>) =
        decisionsWithoutWorkflows(requests).size + alerts.waiting.size + requests.size +
            jobs.runs.asking.count { it.id !in requests }
}

internal fun withoutAlertDrafts(decisions: List<DecisionItem>, alerts: AlertsSnapshot): List<DecisionItem> {
    val onAlerts = (alerts.waiting + alerts.snoozed).mapNotNullTo(HashSet()) { it.draftActionId }
    return if (onAlerts.isEmpty()) decisions else decisions.filterNot { it.id in onAlerts }
}

class TodayViewModel(private val api: ToroApi) : ViewModel() {
    private val _state = MutableStateFlow(TodayUiState())
    val state = _state.asStateFlow()

    private val _changes = MutableSharedFlow<Unit>(extraBufferCapacity = 2)
    val changes = _changes.asSharedFlow()

    private var refreshJob: Job? = null
    private var decisionJob: Job? = null
    /** A change arrived while a refresh was already reading: read again once it ends */
    private var refreshAgain = false
    private var jobsJob: Job? = null
    /** Readings of the jobs, counted when they start: one that comes back late does not replace a newer one */
    private var jobsAsked = 0
    private var jobsShown = 0

    init {
        restoreCache()
        viewModelScope.launch {
            api.isConfigured.collect { connected ->
                if (!connected) {
                    decisionJob?.cancel()
                    _state.value = _state.value.copy(
                        decisions = _state.value.decisions.filterNot { it.locked },
                        activeDecision = null,
                    )
                }
            }
        }
    }

    private fun restoreCache() {
        viewModelScope.launch {
            val cached = withContext(Dispatchers.IO) {
                val rawDec = runCatching { api.read("cache-today-decisions") }.getOrNull().orEmpty()
                val dec = runCatching {
                    JSONArray(rawDec).rows().map(DecisionItem::read).filterNot { it.locked }
                }.getOrDefault(emptyList())
                val alt = runCatching {
                    AlertsSnapshot.read(JSONObject(api.read("cache-today-alerts").orEmpty()))
                }.getOrDefault(AlertsSnapshot())
                val brf = runCatching {
                    BriefingSnapshot.read(JSONObject(api.read("cache-today-briefing").orEmpty()))
                }.getOrDefault(BriefingSnapshot())
                TodayUiState(
                    isReady = true, hasLoaded = rawDec.isNotEmpty(), decisions = dec, alerts = alt, briefing = brf,
                )
            }
            // "Offline" is only shown once a request really fails, not while the first one is on its way
            _state.value = _state.value.copy(
                isReady = true,
                hasLoaded = cached.hasLoaded,
                decisions = cached.decisions,
                alerts = cached.alerts,
                briefing = cached.briefing,
            )
            refresh()
        }
    }

    fun refresh() {
        if (!api.isConfigured.value) return
        if (refreshJob?.isActive == true) {
            refreshAgain = true
            return
        }
        refreshJob = viewModelScope.launch {
            do {
                refreshAgain = false
                refreshOnce()
            } while (refreshAgain)
        }
    }

    /** A run moved on. Several steps in a row are one reading, and of the jobs only. */
    fun refreshJobs() {
        if (!api.isConfigured.value || jobsJob?.isActive == true) return
        jobsJob = viewModelScope.launch {
            delay(300)
            // From here on, a new change needs a new reading
            jobsJob = null
            val turn = ++jobsAsked
            val jobs = runCatching {
                withContext(Dispatchers.IO) { JobsSnapshot.read(JSONObject(api.get("/api/mobile/jobs"))) }
            }.getOrElse { if (it is CancellationException) throw it else return@launch }
            _state.value = _state.value.copy(jobs = newer(jobs, turn))
        }
    }

    private fun newer(jobs: JobsSnapshot, turn: Int): JobsSnapshot {
        if (turn < jobsShown) return _state.value.jobs
        jobsShown = turn
        return jobs
    }

    private suspend fun refreshOnce() {
        _state.value = _state.value.copy(isLoading = true)
        val turn = ++jobsAsked
        try {
            val result = withContext(Dispatchers.IO) {
                coroutineScope {
                    val decDeferred = async { runCatching { api.get("/api/mobile/decisions") }.getOrNull() }
                    val altDeferred = async { runCatching { api.get("/api/mobile/alerts") }.getOrNull() }
                    val jobDeferred = async { runCatching { api.get("/api/mobile/jobs") }.getOrNull() }
                    val brfDeferred = async { runCatching { api.get("/api/mobile/briefing") }.getOrNull() }

                    val rawDec = decDeferred.await()
                    val rawAlt = altDeferred.await()
                    val rawJob = jobDeferred.await()
                    val rawBrf = brfDeferred.await()

                    if (rawDec == null && rawAlt == null && rawJob == null && rawBrf == null) {
                        throw IllegalStateException("offline")
                    }

                    // Locked reviews are private and only valid against the current owner session.
                    val decisionRows = rawDec?.let { JSONArray(it).rows() }
                    decisionRows?.let { rows ->
                        val cached = JSONArray(rows.filterNot { it.optBoolean("locked") })
                        runCatching { api.write("cache-today-decisions", cached.toString()) }
                    }
                    rawAlt?.let { runCatching { api.write("cache-today-alerts", it) } }
                    rawBrf?.let { runCatching { api.write("cache-today-briefing", it) } }

                    val decisions = decisionRows?.map(DecisionItem::read)
                        ?: _state.value.decisions
                    val alerts = rawAlt?.let { AlertsSnapshot.read(JSONObject(it)) }
                        ?: _state.value.alerts
                    val jobs = rawJob?.let { JobsSnapshot.read(JSONObject(it)) }
                        ?: _state.value.jobs
                    val briefing = rawBrf?.let { BriefingSnapshot.read(JSONObject(it)) }
                        ?: _state.value.briefing

                    listOf(decisions, alerts, jobs, briefing, rawDec != null && rawAlt != null)
                }
            }
            @Suppress("UNCHECKED_CAST")
            val decisions = result[0] as List<DecisionItem>
            val alerts = result[1] as AlertsSnapshot
            val jobs = result[2] as JobsSnapshot
            val briefing = result[3] as BriefingSnapshot
            val fresh = result[4] as Boolean

            // Keep currently open decision/alert refreshed if still open
            val currentActiveDec = _state.value.activeDecision
            val refreshedActiveDec = currentActiveDec?.let { open ->
                decisions.firstOrNull { it.id == open.id } ?: open
            }

            _state.value = _state.value.copy(
                isReady = true,
                hasLoaded = _state.value.hasLoaded || fresh,
                isLoading = false,
                isOffline = false,
                decisions = decisions,
                alerts = alerts,
                jobs = newer(jobs, turn),
                briefing = briefing,
                activeDecision = refreshedActiveDec,
                // ChatGPT may have written a draft for the open alert meanwhile
                activeAlert = _state.value.activeAlert?.let { open ->
                    val listed = (alerts.waiting + alerts.snoozed).firstOrNull { it.id == open.id }
                    if (listed == null) open else open.copy(draftActionId = listed.draftActionId)
                },
                syncedAt = if (fresh) System.currentTimeMillis() else _state.value.syncedAt,
            )
            if (fresh) closeHandledSheets(decisions, alerts)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            _state.value = _state.value.copy(isReady = true, isLoading = false, isOffline = true)
        }
    }

    /**
     * An open proposal or alert that was handled somewhere else (Edoardo replied from his phone,
     * decided on Telegram, or Toro withdrew the draft) closes instead of offering a stale action.
     * Not while this screen is itself sending a decision: that flow updates the sheet.
     */
    private suspend fun closeHandledSheets(decisions: List<DecisionItem>, alerts: AlertsSnapshot) {
        if (_state.value.isWorking) return
        val openAlert = _state.value.activeAlert
        if (openAlert != null && (alerts.waiting + alerts.snoozed).none { it.id == openAlert.id }) {
            _state.value = _state.value.copy(activeAlert = null, notice = "Hai già gestito questo avviso.")
        }
        val open = _state.value.activeDecision ?: return
        if (!open.isPending || decisions.any { it.id == open.id }) return
        val raw = runCatching {
            withContext(Dispatchers.IO) { JSONObject(api.get("/api/mobile/decisions/${Uri.encode(open.id)}")) }
        }.getOrNull() ?: return
        val current = DecisionItem.read(raw)
        if (current.isPending || _state.value.activeDecision?.id != open.id || _state.value.isWorking) return
        val notice = when (raw.optString("dismissedReason")) {
            "answered_in_chat" -> "Hai già risposto in chat: bozza ritirata."
            "alert_dismissed" -> "Avviso chiuso: bozza ritirata."
            "superseded" -> "Bozza sostituita da una più recente."
            else -> "Proposta già gestita altrove."
        }
        _state.value = _state.value.copy(activeDecision = null, notice = notice)
    }

    fun dismissNotice() {
        _state.value = _state.value.copy(notice = null)
    }

    fun setShowJobs(show: Boolean) {
        _state.value = _state.value.copy(showJobsSheet = show)
        if (show) refresh()
    }

    // =========================================================================
    // Decisions (Optimistic versioned concurrency)
    // =========================================================================

    fun openDecision(id: String) {
        if (!isOpaqueId(id) || !api.isConfigured.value) return
        decisionJob?.cancel()
        val local = _state.value.decisions.firstOrNull { it.id == id }
        if (local != null && !local.locked) {
            _state.value = _state.value.copy(activeDecision = local)
        }
        decisionJob = viewModelScope.launch {
            try {
                val fresh = if (local?.locked == true) {
                    DecisionItem.read(deliveries.call { deliveries.request(id).get() })
                } else withContext(Dispatchers.IO) {
                    DecisionItem.read(JSONObject(api.get("/api/mobile/decisions/${Uri.encode(id)}")))
                }
                if (fresh.id != id || !api.isConfigured.value) return@launch
                _state.value = _state.value.copy(activeDecision = fresh)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _state.value = _state.value.copy(notice = e.message)
            } catch (_: Exception) {
                if (local == null || local.locked) {
                    _state.value = _state.value.copy(notice = "Impossibile caricare la proposta.")
                }
            }
        }
    }

    fun closeDecision() {
        decisionJob?.cancel()
        _state.value = _state.value.copy(activeDecision = null)
    }

    fun saveDecisionEdit(decision: DecisionItem, text: String?, dueAt: String? = null, clearDue: Boolean = false) {
        if (_state.value.isWorking || decision.locked) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true, notice = null)
            try {
                val body = JSONObject().put("version", decision.version)
                if (text != null) body.put("text", text)
                if (clearDue) body.put("dueAt", JSONObject.NULL) else if (dueAt != null) body.put("dueAt", dueAt)
                val updated = withContext(Dispatchers.IO) {
                    DecisionItem.read(JSONObject(api.patch("/api/mobile/decisions/${Uri.encode(decision.id)}", body)))
                }
                _state.value = _state.value.copy(
                    isWorking = false,
                    activeDecision = updated,
                    notice = "Bozza aggiornata.",
                )
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                handleDecisionConflict(decision.id, e)
            } catch (_: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = "Errore durante il salvataggio.")
            }
        }
    }

    fun restyleDecision(decision: DecisionItem) {
        if (_state.value.isWorking || decision.locked || !decision.canRestyle) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true, notice = null)
            try {
                val body = JSONObject().put("version", decision.version).put("restyle", true)
                val updated = withContext(Dispatchers.IO) {
                    DecisionItem.read(JSONObject(api.patch("/api/mobile/decisions/${Uri.encode(decision.id)}", body)))
                }
                _state.value = _state.value.copy(
                    isWorking = false,
                    activeDecision = updated,
                    notice = "Bozza riscritta nel tuo stile.",
                )
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                handleDecisionConflict(decision.id, e)
            } catch (_: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = "Impossibile personalizzare ora.")
            }
        }
    }

    // Workflow deliveries may also be opened from a link to a single decision.
    private val deliveries by lazy {
        PrivateApi(api.client, api::currentBaseUrl, api::currentToken, Dns.SYSTEM,
            "Per confermare l’invio", "api/mobile/decisions") { status, _, _ ->
            ApiException(status, ToroApi.parseErrorMessage("", status))
        }
    }

    private suspend fun decide(decision: DecisionItem, approve: Boolean, body: JSONObject): DecisionItem {
        val op = if (approve) "approve" else "reject"
        val row = if (decision.locked) deliveries.call {
            deliveries.request(decision.id, op).post(deliveries.decision(JSONObject().put("version", decision.version)))
        } else JSONObject(api.post("/api/mobile/decisions/${Uri.encode(decision.id)}/$op", body))
        return DecisionItem.read(row)
    }

    fun approveDecision(decision: DecisionItem, editedText: String? = null, editedDueAt: String? = null, clearDue: Boolean = false) {
        if (_state.value.isWorking || !decision.canApprove || decision.locked && _state.value.activeDecision != decision) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true, notice = null)
            try {
                val body = JSONObject().put("version", decision.version)
                if (editedText != null && editedText.trim() != (decision.text ?: "").trim()) {
                    body.put("text", editedText.trim())
                }
                if (decision.isReminder) {
                    if (clearDue) body.put("dueAt", JSONObject.NULL)
                    else if (editedDueAt != null && editedDueAt != decision.dueAt) body.put("dueAt", editedDueAt)
                }
                val resolved = decide(decision, true, body)
                val msg = when {
                    resolved.status == "executed" && resolved.isCodex -> "Codex avviato · sessione ${resolved.sessionId ?: ""}".trim()
                    resolved.status == "executed" -> resolved.executionLabel
                    resolved.status == "failed" -> "Esito incerto o non riuscito. Verifica prima di ritentare."
                    else -> "Stato: ${resolved.status}"
                }
                // Keep sheet open for Codex launches so user can immediately open the session or review ackActionId
                val keepOpen = resolved.isCodex && (resolved.sessionId != null || resolved.ackActionId != null || resolved.replyActionId != null)
                _state.value = _state.value.copy(
                    isWorking = false,
                    activeDecision = if (keepOpen) resolved else null,
                    notice = msg,
                )
                _changes.tryEmit(Unit)
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                handleDecisionConflict(decision.id, e)
            } catch (e: PrivateBlockedException) {
                _state.value = _state.value.copy(isWorking = false, activeDecision = null, notice = e.message)
            } catch (_: Exception) {
                // Lost HTTP response: never resend automatically; re-read actual state from server!
                _state.value = _state.value.copy(
                    isWorking = false,
                    activeDecision = null,
                    notice = "Risposta persa: verifico lo stato sul server prima di procedere.",
                )
                openDecision(decision.id)
                refresh()
            }
        }
    }

    fun rejectDecision(decision: DecisionItem) {
        if (_state.value.isWorking || !decision.isPending || decision.locked && _state.value.activeDecision != decision) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true, notice = null)
            try {
                decide(decision, false, JSONObject().put("version", decision.version))
                _state.value = _state.value.copy(
                    isWorking = false,
                    activeDecision = null,
                    notice = "Proposta scartata.",
                )
                _changes.tryEmit(Unit)
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                handleDecisionConflict(decision.id, e)
            } catch (e: PrivateBlockedException) {
                _state.value = _state.value.copy(isWorking = false, activeDecision = null, notice = e.message)
            } catch (_: Exception) {
                _state.value = _state.value.copy(isWorking = false, activeDecision = null, notice = "Esito non confermato. Aggiorno l'elenco.")
                refresh()
            }
        }
    }

    fun resolveGroup(groupId: String, items: List<DecisionItem>, approve: Boolean) {
        if (_state.value.isWorking || items.isEmpty() || items.any { it.locked }) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true, notice = null)
            try {
                val arr = JSONArray()
                items.forEach { arr.put(JSONObject().put("id", it.id).put("version", it.version)) }
                val op = if (approve) "approve" else "reject"
                val raw = withContext(Dispatchers.IO) {
                    api.post("/api/mobile/decisions/groups/${Uri.encode(groupId)}/$op", JSONObject().put("items", arr))
                }
                val results = JSONArray(raw).rows().map(DecisionItem::read)
                val ok = results.count { it.status == if (approve) "executed" else "rejected" }
                _state.value = _state.value.copy(
                    isWorking = false,
                    notice = if (approve) "Confermate $ok/${results.size} proposte." else "Scartate ${results.size} proposte.",
                )
                _changes.tryEmit(Unit)
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _state.value = _state.value.copy(
                    isWorking = false,
                    notice = if (e.status == 409) "Una proposta del gruppo è cambiata. Elenco aggiornato." else e.message,
                )
                refresh()
            } catch (_: Exception) {
                _state.value = _state.value.copy(
                    isWorking = false,
                    notice = "Risposta persa sul gruppo: aggiorno lo stato di ogni proposta.",
                )
                refresh()
            }
        }
    }

    private suspend fun handleDecisionConflict(id: String, error: ApiException) {
        val message = when (error.status) {
            409 -> "La proposta è cambiata o è già stata gestita altrove (es. Telegram). Stato aggiornato."
            410 -> "Proposta scaduta."
            else -> error.message
        }
        val fresh = runCatching {
            withContext(Dispatchers.IO) {
                DecisionItem.read(JSONObject(api.get("/api/mobile/decisions/${Uri.encode(id)}")))
            }
        }.getOrNull()
        _state.value = _state.value.copy(
            isWorking = false,
            activeDecision = fresh ?: _state.value.activeDecision?.takeUnless { it.locked },
            notice = message,
        )
        refresh()
    }

    // =========================================================================
    // Alerts
    // =========================================================================

    fun openAlert(id: String) {
        val local = (_state.value.alerts.waiting + _state.value.alerts.snoozed).firstOrNull { it.id == id }
        if (local != null) _state.value = _state.value.copy(activeAlert = local)
        viewModelScope.launch {
            try {
                val fresh = withContext(Dispatchers.IO) {
                    AlertItem.read(JSONObject(api.get("/api/mobile/alerts/${Uri.encode(id)}")))
                }
                _state.value = _state.value.copy(activeAlert = fresh)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _state.value = _state.value.copy(activeAlert = null, notice = e.message)
                refresh()
            } catch (_: Exception) {
                // Keep local preview if offline
            }
        }
    }

    fun closeAlert() {
        _state.value = _state.value.copy(activeAlert = null)
    }

    fun dismissAlert(alert: AlertItem) = alertAction(alert, "dismiss", JSONObject().put("messageId", alert.messageId), "Avviso completato.")

    fun snoozeAlert(alert: AlertItem, minutes: Int? = null, until: Instant? = null) {
        val body = JSONObject().put("messageId", alert.messageId)
        if (until != null) body.put("until", until.toString()) else body.put("minutes", minutes ?: 120)
        alertAction(alert, "snooze", body, "Avviso rinviato.")
    }

    fun unsnoozeAlert(alert: AlertItem) = alertAction(alert, "unsnooze", JSONObject(), "Avviso riportato in evidenza.")

    fun moveAlertToReminder(alert: AlertItem) = alertAction(
        alert,
        "reminder",
        JSONObject().put("messageId", alert.messageId),
        "Spostato nei Promemoria con riferimento al messaggio.",
    )

    fun muteAlertChat(alert: AlertItem, minutes: Int? = null) {
        val body = JSONObject().put("messageId", alert.messageId)
        if (minutes != null) body.put("minutes", minutes)
        alertAction(alert, "mute", body, "Avvisi silenziati per ${alert.title}. Lo storico resta attivo.")
    }

    fun excludeAlertChat(alert: AlertItem) = alertAction(
        alert,
        "exclude",
        JSONObject().put("messageId", alert.messageId).put("confirm", true),
        "${alert.title} esclusa dal monitoraggio e storico eliminato.",
    )

    // =========================================================================
    // Ask ChatGPT
    // =========================================================================

    fun askChatgpt(alert: AlertItem) = askChatgpt { api.askChatgpt(ChatgptKind.Alert, alert.id) }

    /** ChatGPT sees the draft as Toro has it: save what Edoardo changed first. */
    fun askChatgpt(decision: DecisionItem, editedText: String?) {
        if (decision.locked) return
        askChatgpt { decisionLink(decision, editedText) }
    }

    private suspend fun decisionLink(decision: DecisionItem, editedText: String?): ChatgptLink {
        if (editedText != null && editedText.isNotBlank() && editedText.trim() != decision.text.orEmpty().trim()) {
            val body = JSONObject().put("version", decision.version).put("text", editedText.trim())
            val saved = withContext(Dispatchers.IO) {
                DecisionItem.read(JSONObject(api.patch("/api/mobile/decisions/${Uri.encode(decision.id)}", body)))
            }
            _state.value = _state.value.copy(activeDecision = saved)
        }
        return api.askChatgpt(ChatgptKind.Decision, decision.id)
    }

    private fun askChatgpt(request: suspend () -> ChatgptLink) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true, notice = null)
            try {
                val link = request()
                _state.value = _state.value.copy(isWorking = false, chatgptLink = link)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message)
                refresh()
            } catch (_: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = "Impossibile preparare la richiesta ora.")
            }
        }
    }

    fun chatgptOpened(opened: Boolean) {
        _state.value = _state.value.copy(
            chatgptLink = null, notice = if (opened) _state.value.notice else CHATGPT_NOT_OPENED,
        )
    }

    fun draftAlertReply(alert: AlertItem) {
        if (_state.value.isWorking) return
        alert.draftActionId?.let { ready ->
            _state.value = _state.value.copy(activeAlert = null)
            openDecision(ready)
            return
        }
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true, notice = null)
            try {
                val res = withContext(Dispatchers.IO) {
                    JSONObject(
                        api.post(
                            "/api/mobile/alerts/${Uri.encode(alert.id)}/draft",
                            JSONObject().put("messageId", alert.messageId)
                        )
                    )
                }
                val actionId = res.optString("actionId")
                _state.value = _state.value.copy(isWorking = false, activeAlert = null)
                refresh()
                if (actionId.isNotBlank()) openDecision(actionId)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message)
                refresh()
            } catch (_: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = "Impossibile preparare la bozza ora.")
            }
        }
    }

    fun manualAlertReply(alert: AlertItem, text: String) {
        if (_state.value.isWorking || text.isBlank()) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true, notice = null)
            try {
                val res = withContext(Dispatchers.IO) {
                    JSONObject(
                        api.post(
                            "/api/mobile/alerts/${Uri.encode(alert.id)}/reply",
                            JSONObject().put("messageId", alert.messageId).put("text", text.trim())
                        )
                    )
                }
                val actionId = res.optString("actionId")
                _state.value = _state.value.copy(isWorking = false, activeAlert = null)
                refresh()
                if (actionId.isNotBlank()) openDecision(actionId)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message)
                refresh()
            } catch (_: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = "Impossibile creare la bozza.")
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
                refresh()
            } catch (e: CancellationException) {
                throw e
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
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Errore.")
            }
        }
    }

    private fun alertAction(alert: AlertItem, op: String, body: JSONObject, okMessage: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true, notice = null)
            try {
                withContext(Dispatchers.IO) {
                    api.post("/api/mobile/alerts/${Uri.encode(alert.id)}/$op", body)
                }
                _state.value = _state.value.copy(isWorking = false, activeAlert = null, notice = okMessage)
                _changes.tryEmit(Unit)
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message)
                if (e.status == 409) openAlert(alert.id) else refresh()
            } catch (_: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = "Operazione non confermata. Aggiorno.")
                refresh()
            }
        }
    }

    // =========================================================================
    // Jobs
    // =========================================================================

    fun cancelJob(jobId: String) {
        if (_state.value.isWorking) return
        viewModelScope.launch {
            _state.value = _state.value.copy(isWorking = true)
            try {
                withContext(Dispatchers.IO) { api.post("/api/jobs/${Uri.encode(jobId)}/cancel") }
                _state.value = _state.value.copy(isWorking = false, notice = "Attività interrotta.")
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.value = _state.value.copy(isWorking = false, notice = e.message ?: "Impossibile interrompere.")
            }
        }
    }
}
