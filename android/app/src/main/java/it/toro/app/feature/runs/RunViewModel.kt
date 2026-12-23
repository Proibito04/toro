package it.toro.app.feature.runs

import android.os.SystemClock
import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import it.toro.app.ToroApi
import it.toro.app.core.network.PrivateBlockedException
import it.toro.app.data.LoginGrant
import it.toro.app.data.RunAction
import it.toro.app.data.RunDetail
import it.toro.app.data.RunNews
import it.toro.app.data.ViewerInput
import it.toro.app.data.isOpaqueId
import it.toro.app.feature.login.ViewerConnection
import it.toro.app.feature.login.ViewerEnd
import it.toro.app.feature.login.play
import java.io.IOException
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okio.ByteString

enum class PageStage {
    Opening,
    Live,
    Reconnecting,
}

/** The page of the run, on this phone. [drives] = he holds the control, else he only looks. */
@Immutable
data class RunPage(val drives: Boolean, val stage: PageStage = PageStage.Opening, val origin: String? = null)

@Immutable
data class RunUiState(
    /** The run on screen. Null = none */
    val runId: String? = null,
    /** The latest state Toro gave, kept while Toro cannot be reached */
    val run: RunDetail? = null,
    /** This phone cannot reach Toro. It says nothing about the run or its browser. */
    val isOffline: Boolean = false,
    /** Toro does not know the run, or does not let this phone see it */
    val problem: String? = null,
    /** The request on its way: until its answer no other one leaves */
    val asking: RunAction? = null,
    val notice: String? = null,
    val page: RunPage? = null,
    val dashboardUrl: String? = null,
)

/**
 * One run: what it is doing and his hand on it. Toro holds the state and this only shows it. Every
 * request names the revision he was looking at and leaves once: without an answer the state is read
 * again and he decides, so nothing is repeated behind his back.
 */
class RunViewModel internal constructor(
    private val endpoint: RunEndpoint,
    private val clock: () -> Long,
) : ViewModel() {
    internal constructor(api: ToroApi) : this(ToroRunEndpoint(api), SystemClock::elapsedRealtime)

    private val _state = MutableStateFlow(RunUiState())
    val state = _state.asStateFlow()

    /** The latest picture of the page. Null whenever the page is not on screen. */
    private val _frame = MutableStateFlow<ByteString?>(null)
    val frame = _frame.asStateFlow()

    /** He changed something: lists and notifications may differ now */
    private val _changed = MutableSharedFlow<Unit>(extraBufferCapacity = 4)
    val changed = _changed.asSharedFlow()

    private var loadJob: Job? = null
    private var loadAgain = false
    private var askJob: Job? = null
    private var pageJob: Job? = null
    private var viewer: ViewerConnection? = null
    /** Grows with each answer to a request: a state that was read before it is old */
    private var answers = 0

    init {
        viewModelScope.launch {
            endpoint.configured.collect { connected -> if (!connected) leave() }
        }
    }

    /** From the list or a notification. It only shows the run. */
    fun open(runId: String) {
        if (!isOpaqueId(runId) || !endpoint.configured.value) return
        if (_state.value.runId != runId) {
            leave()
            _state.value = RunUiState(runId = runId)
        }
        refresh()
    }

    fun leave() {
        listOf(loadJob, askJob, pageJob).forEach { it?.cancel() }
        loadAgain = false
        _frame.value = null
        _state.value = RunUiState()
    }

    fun onNews(news: RunNews) {
        val open = _state.value.runId ?: return
        if (news is RunNews.Reset || news is RunNews.Changed && news.runId == open &&
            (news.seq <= 0 || news.seq > (_state.value.run?.item?.seq ?: 0))) refresh()
    }

    /** Several changes in a row need one more reading, not one each. */
    fun refresh() {
        val runId = _state.value.runId ?: return
        if (loadJob?.isActive == true) {
            loadAgain = true
            return
        }
        loadJob = viewModelScope.launch {
            do {
                loadAgain = false
                load(runId)
            } while (loadAgain)
        }
    }

    private suspend fun load(runId: String) {
        val before = answers
        try {
            val run = endpoint.run(runId)
            if (before == answers) accept(run) else loadAgain = true
        } catch (e: PrivateBlockedException) {
            unavailable(e.message)
        } catch (e: RunRefusedException) {
            if (e.status in 500..599) return offline()
            unavailable(e.message)
        } catch (_: IOException) {
            offline()
        }
    }

    private fun offline() {
        _state.value = _state.value.copy(isOffline = true)
    }

    private fun unavailable(message: String?) {
        closePage()
        dismissDashboardLink()
        _state.value = _state.value.copy(run = null, isOffline = false, problem = message ?: UNAVAILABLE)
    }

    private fun accept(run: RunDetail) {
        val current = _state.value
        if (current.runId != run.item.id || run.item.seq < (current.run?.item?.seq ?: 0L)) return
        _state.value = _state.value.copy(run = run, isOffline = false, problem = null)
        // Given back, taken by Toro or finished: Toro closes the page too, but its goodbye can be lost
        val page = current.page ?: return
        if (if (page.drives) !run.item.control.isMine else RunAction.Watch !in run.item.allowed) closePage()
    }

    fun act(action: RunAction, revision: Int) {
        val state = _state.value
        val run = state.run?.item ?: return
        if (state.isOffline || revision != run.revision || state.asking != null || action !in run.allowed) return
        if (action == RunAction.Watch) return look(drives = false)
        _state.value = state.copy(asking = action, notice = null)
        askJob = viewModelScope.launch {
            val problem = try {
                val answer = endpoint.control(run.id, action, run.revision)
                answers++
                accept(answer)
                null
            } catch (e: RunRefusedException) {
                e.run?.takeIf { it.item.id == run.id }?.let {
                    answers++
                    accept(it)
                }
                e.message
            } catch (e: PrivateBlockedException) {
                e.message
            } catch (_: IOException) {
                NOT_CONFIRMED
            }
            _state.value = _state.value.copy(asking = null, notice = problem)
            _changed.tryEmit(Unit)
            refresh()
        }
    }

    /** Opens the page: to look at it, or to act on it while he holds the control. */
    fun look(drives: Boolean) {
        val run = _state.value.run?.item ?: return
        if (_state.value.isOffline || _state.value.asking != null || _state.value.page != null) return
        if (if (drives) !run.control.isMine else RunAction.Watch !in run.allowed) return
        _state.value = _state.value.copy(notice = null)
        show(run.id, drives, run.revision)
    }

    /** Only onto a page that is on screen now, and that is his: nothing is kept for later */
    fun send(input: ViewerInput) {
        val page = _state.value.page ?: return
        val state = _state.value
        if (page.drives && page.stage == PageStage.Live && state.run?.item?.control?.isMine == true &&
            state.asking == null && !state.isOffline) viewer?.send(input)
    }

    /** The control stays where it is: closing the page gives nothing back. */
    fun closePage() {
        pageJob?.cancel()
        _frame.value = null
        _state.value = _state.value.copy(page = null)
    }

    fun onBackground() {
        dismissDashboardLink()
        closePage()
    }

    fun onForeground() {
        if (loadJob?.isActive != true) refresh()
    }

    fun showDashboardLink() {
        val state = _state.value
        val run = state.run ?: return
        if (state.isOffline) return
        try {
            val url = endpoint.dashboardUrl(run.item.id) ?: return say(UNAVAILABLE)
            _state.value = state.copy(dashboardUrl = url, notice = null)
        } catch (e: PrivateBlockedException) {
            say(e.message)
        }
    }

    fun dismissDashboardLink() {
        _state.value = _state.value.copy(dashboardUrl = null)
    }

    fun dismissNotice() = say(null)

    private fun say(notice: String?) {
        _state.value = _state.value.copy(notice = notice)
    }

    private fun show(runId: String, drives: Boolean, revision: Int) {
        val previous = pageJob
        _frame.value = null
        _state.value = _state.value.copy(page = RunPage(drives))
        pageJob = viewModelScope.launch {
            previous?.cancelAndJoin()
            val message = watch(runId, drives, revision)
            _frame.value = null
            _state.value = _state.value.copy(page = null, notice = message)
            refresh()
        }
    }

    /** Keeps the page on screen through short drops, each time with a new grant. Returns why it ended. */
    private suspend fun watch(runId: String, drives: Boolean, revision: Int): String? {
        var failures = 0
        while (true) {
            val problem = try {
                val grant = endpoint.view(runId, drives, revision)
                val started = clock()
                when (play(runId, drives, grant)) {
                    ViewerEnd.Done -> return null
                    ViewerEnd.NotWaiting, ViewerEnd.Mismatch -> return UNAVAILABLE
                    // Coming back by itself would take the page away from the other device
                    ViewerEnd.Superseded -> return SUPERSEDED
                    ViewerEnd.Expired -> return EXPIRED
                    ViewerEnd.BrowserGone -> return BROWSER_GONE
                    ViewerEnd.Sensitive -> return SENSITIVE
                    ViewerEnd.Stopping -> return STOPPING
                    ViewerEnd.LoginRequired, ViewerEnd.Lost -> Unit
                }
                if (clock() - started >= STABLE_MS) failures = 0
                LOST
            } catch (e: PrivateBlockedException) {
                return e.message
            } catch (e: RunRefusedException) {
                if (e.status !in PASSING) return e.message
                e.message
            } catch (_: IOException) {
                UNREACHABLE
            }
            if (failures == MAX_RETRIES) return problem
            _frame.value = null
            _state.value = _state.value.copy(page = RunPage(drives, PageStage.Reconnecting))
            delay(FIRST_RETRY_MS shl failures)
            failures++
        }
    }

    private suspend fun play(runId: String, drives: Boolean, grant: LoginGrant.Viewer): ViewerEnd {
        val connection = endpoint.connect(runId, grant)
        try {
            return connection.play(FIRST_PICTURE_MS) { picture ->
                // He can act only once he sees where
                if (viewer == null) {
                    viewer = connection
                    _state.value = _state.value.copy(page = RunPage(drives, PageStage.Live, grant.origin))
                }
                _frame.value = picture
            }
        } finally {
            viewer = null
        }
    }

    internal companion object {
        /** 1, 2, 4 and 8 seconds, then he decides */
        const val MAX_RETRIES = 4
        const val FIRST_RETRY_MS = 1_000L
        /** A page that lasted this long was fine: a new drop starts counting again */
        const val STABLE_MS = 30_000L
        const val FIRST_PICTURE_MS = 20_000L
        /** Worth another try by itself */
        val PASSING = setOf(408, 429, 500, 502, 503, 504)

        const val NOT_CONFIRMED = "Toro non ha confermato la richiesta. Controlla lo stato prima di ripeterla."
        const val UNREACHABLE = "Toro non risponde. Controlla la VPN e riprova."
        const val LOST = "La connessione con la pagina si è interrotta."
        const val UNAVAILABLE = "La pagina non è più disponibile."
        const val SUPERSEDED = "La pagina è stata aperta altrove."
        const val EXPIRED = "Il tempo per questa pagina è finito."
        const val BROWSER_GONE = "Il browser si è chiuso sul server."
        const val SENSITIVE = "La pagina chiede dati personali: Toro non la mostra."
        const val STOPPING = "Toro si sta riavviando. Riprova tra poco."
    }
}
