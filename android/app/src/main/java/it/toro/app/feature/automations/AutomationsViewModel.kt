package it.toro.app.feature.automations

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import it.toro.app.ApiException
import it.toro.app.ToroApi
import it.toro.app.core.network.PrivateBlockedException
import it.toro.app.data.AutomationItem
import it.toro.app.data.AutomationRun
import it.toro.app.data.RunChecklist
import it.toro.app.data.isAutomationId
import java.io.IOException
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

@Immutable
internal data class AutomationsState(
    val open: Boolean = false,
    val items: List<AutomationItem>? = null,
    val selected: AutomationItem? = null,
    val history: List<AutomationRun>? = null,
    val runId: String? = null,
    val checklist: RunChecklist? = null,
    val loading: Boolean = false,
    val sending: WorkflowControl? = null,
    val problem: String? = null,
    val notice: String? = null,
) {
    val canAct get() = checklist != null && sending == null && !loading && problem == null
}

/** One selected screen, one outstanding request. No local queue of answers or approvals. */
internal class AutomationsViewModel(private val endpoint: AutomationEndpoint) : ViewModel() {
    constructor(api: ToroApi) : this(ToroAutomationEndpoint(api))

    private val current = MutableStateFlow(AutomationsState())
    val state = current.asStateFlow()
    private val changes = MutableSharedFlow<Unit>(extraBufferCapacity = 1)
    val changed = changes.asSharedFlow()
    private var request: Job? = null
    private var refreshAgain = false

    init {
        viewModelScope.launch { endpoint.configured.collect { if (!it) leave() } }
    }

    fun open() = show(AutomationsState(open = true))

    fun history(item: AutomationItem) {
        if (current.value.items?.contains(item) == true) {
            show(AutomationsState(open = true, items = current.value.items, selected = item))
        }
    }

    fun checklist(id: String) {
        if (!isAutomationId(id)) return
        val state = current.value
        if (state.selected != null && state.history?.none { it.id == id } != false) return
        show(AutomationsState(open = true, items = state.items, selected = state.selected, runId = id))
    }

    /** Notification intents are untrusted. They can select a run and do nothing else. */
    fun fromNotification(id: String) {
        if (isAutomationId(id)) show(AutomationsState(open = true, runId = id))
    }

    fun back() {
        val state = current.value
        when {
            state.selected == null -> leave()
            state.runId != null && state.items != null -> history(state.selected)
            else -> open()
        }
    }

    fun leave() = show(AutomationsState())

    private fun show(next: AutomationsState) {
        request?.cancel()
        request = null
        refreshAgain = false
        current.value = if (endpoint.configured.value) next else AutomationsState()
        refresh()
    }

    fun refresh() {
        if (!current.value.open || !endpoint.configured.value) return
        if (request?.isActive == true) {
            refreshAgain = true
            return
        }
        request = viewModelScope.launch { load() }
    }

    private suspend fun load() {
        do {
            refreshAgain = false
            val state = current.value.copy(loading = true)
            current.value = state
            val next = try {
                when {
                    state.runId != null -> {
                        val detail = endpoint.checklist(state.runId)
                        if (state.selected != null && detail.run.automationId != state.selected.id) {
                            throw ApiException(404, "L’esecuzione non appartiene a questa automazione.")
                        }
                        state.copy(checklist = detail, problem = null)
                    }
                    state.selected != null -> state.copy(history = endpoint.history(state.selected.id), problem = null)
                    else -> state.copy(items = endpoint.automations(), problem = null)
                }
            } catch (e: IOException) {
                val denied = e is PrivateBlockedException || e is ApiException && e.status in setOf(401, 403, 404)
                val message = if (e is PrivateBlockedException || e is ApiException) e.message
                    else "Toro non risponde. Controlla la rete privata e aggiorna."
                if (denied) state.copy(items = null, selected = null, history = null, checklist = null, problem = message)
                else state.copy(problem = message)
            }
            kotlin.coroutines.coroutineContext.ensureActive()
            current.value = next.copy(loading = false)
        } while (refreshAgain)
    }

    /** The tap belongs to the exact snapshot drawn by Compose, including the input ID and action version. */
    fun act(seen: RunChecklist, action: WorkflowControl, answer: String = "") {
        val state = current.value
        val value = answer.trim()
        if (!endpoint.configured.value || !state.canAct || state.checklist != seen || !action.allowed(seen, value)) return
        current.value = state.copy(sending = action, notice = null)
        request = viewModelScope.launch {
            val result = try {
                val detail = endpoint.control(seen, action, value)
                if (detail.run.id != seen.run.id || detail.run.automationId != seen.run.automationId ||
                    detail.run.revision != seen.run.revision) throw IOException()
                state.copy(checklist = detail, notice = null)
            } catch (e: IOException) {
                // A stale or lost reply never leaves the previous buttons enabled. Only a GET may restore them.
                refreshAgain = true
                val notice = if (e is ApiException || e is PrivateBlockedException) e.message
                    else "Esito non confermato. Controlla lo stato prima di riprovare."
                state.copy(checklist = null, loading = true, notice = notice)
            }
            ensureActive()
            current.value = result
            changes.tryEmit(Unit)
            if (refreshAgain) load()
        }
    }
}
