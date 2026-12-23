package it.toro.app.feature.login

import android.os.SystemClock
import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import it.toro.app.ApiException
import it.toro.app.ToroApi
import it.toro.app.data.LoginGrant
import it.toro.app.data.LoginRequest
import it.toro.app.data.ViewerInput
import java.io.IOException
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.launch
import okio.ByteString

enum class LoginStage {
    /** Asking Toro whether the request is still open */
    Checking,
    Ready,
    Connecting,
    Live,
    Reconnecting,
    /** Another app is in front, for example to confirm the sign-in there */
    Paused,
    /** Toro closed the page and checks the account */
    Verifying,
    Cancelling,
    Failed,
    Resumed,
    /** Toro no longer lists the request, and does not say why */
    Closed,
    Cancelled;

    val showsPage: Boolean get() = this == Live || this == Reconnecting
    val isWatching: Boolean get() = this == Connecting || showsPage
    val isBusy: Boolean get() = isWatching || this == Checking || this == Paused || this == Verifying || this == Cancelling
    val isOver: Boolean get() = this == Resumed || this == Closed || this == Cancelled
}

@Immutable
data class LoginSession(
    val runId: String,
    val request: LoginRequest? = null,
    val stage: LoginStage = LoginStage.Checking,
    val message: String? = null,
    /** Toro listed the request since this screen was opened: only then "Accedi" does something */
    val confirmed: Boolean = false,
) {
    val canSignIn: Boolean get() = confirmed && (stage == LoginStage.Ready || stage == LoginStage.Failed)
    val canCancel: Boolean get() = confirmed && !stage.isOver && stage != LoginStage.Cancelling
}

@Immutable
data class LoginUiState(
    val items: List<LoginRequest> = emptyList(),
    val open: LoginSession? = null,
)

/**
 * Signs in to a site that Toro's browser has open on the server. A notification only leads to the
 * request: the page opens when he taps "Accedi", and then again by itself for a short while if the
 * connection drops or he switches app. Every opening uses a new code, held here only while it serves.
 */
class LoginViewModel internal constructor(
    private val endpoint: LoginEndpoint,
    private val clock: () -> Long,
) : ViewModel() {
    internal constructor(api: ToroApi) : this(ToroLoginEndpoint(api), SystemClock::elapsedRealtime)

    private val _state = MutableStateFlow(LoginUiState())
    val state = _state.asStateFlow()

    /** The latest picture of the page. Null whenever the page is not on screen. */
    private val _frame = MutableStateFlow<ByteString?>(null)
    val frame = _frame.asStateFlow()

    /** Notification keys of the requests that ended here */
    private val _handled = MutableSharedFlow<String>(extraBufferCapacity = 4)
    val handled = _handled.asSharedFlow()

    private var listJob: Job? = null
    /** Everything about the open request happens in here, one thing at a time */
    private var sessionJob: Job? = null
    private var viewer: ViewerConnection? = null
    private var pausedAt = 0L

    init {
        viewModelScope.launch {
            endpoint.configured.collect { connected ->
                if (!connected) {
                    leave()
                    listJob?.cancel()
                    _state.value = LoginUiState()
                }
            }
        }
    }

    /** Reads the pending requests again. Silent: they are one of the many things on the first screen. */
    fun refresh() {
        if (!endpoint.configured.value) return
        listJob?.cancel()
        listJob = viewModelScope.launch {
            try {
                publish(endpoint.pending())
            } catch (_: LoginBlockedException) {
                _state.value = _state.value.copy(items = emptyList())
            } catch (e: ApiException) {
                // Not allowed any more, or a Toro without automations
                if (e.status in 400..499) _state.value = _state.value.copy(items = emptyList())
            } catch (_: IOException) {
                // Offline: the next refresh catches up
            }
        }
    }

    /** From a notification or the list. Shows the request and asks Toro about it, nothing more. */
    fun open(runId: String) {
        val session = _state.value.open
        // A second tap on the notification must not disturb what is going on
        if (session?.runId == runId && session.stage.isBusy) return
        check(runId)
    }

    fun recheck() {
        val session = _state.value.open ?: return
        if (session.stage == LoginStage.Failed) check(session.runId)
    }

    fun signIn() {
        val session = _state.value.open ?: return
        if (!session.canSignIn) return
        setStage(LoginStage.Connecting)
        run { watch(session.runId) }
    }

    /** Only onto a page that is on screen now: nothing is kept for later */
    fun send(input: ViewerInput) {
        if (_state.value.open?.stage == LoginStage.Live) viewer?.send(input)
    }

    fun cancel() {
        val session = _state.value.open ?: return
        if (!session.canCancel) return
        setStage(LoginStage.Cancelling)
        run {
            try {
                endpoint.cancel(session.runId)
                finish(session.runId, LoginStage.Cancelled)
            } catch (e: ApiException) {
                if (isGone(session.runId, e)) finish(session.runId, LoginStage.Closed) else fail(e.message)
            } catch (_: IOException) {
                fail(CANCEL_UNKNOWN)
            }
        }
    }

    /** Closes the page and keeps the request open on Toro */
    fun closePage() {
        val session = _state.value.open ?: return
        if (!session.stage.isWatching) return
        sessionJob?.cancel()
        setStage(LoginStage.Ready)
    }

    fun leave() {
        sessionJob?.cancel()
        _frame.value = null
        _state.value = _state.value.copy(open = null)
    }

    fun onBackground() {
        if (_state.value.open?.stage?.isWatching != true) return
        sessionJob?.cancel()
        pausedAt = clock()
        setStage(LoginStage.Paused)
    }

    fun onForeground() {
        val session = _state.value.open ?: return
        if (session.stage != LoginStage.Paused) return
        if (clock() - pausedAt <= RETURN_WINDOW_MS) {
            setStage(LoginStage.Connecting)
            run { watch(session.runId) }
        } else {
            check(session.runId, note = AWAY_TOO_LONG)
        }
    }

    private fun check(runId: String, note: String? = null) {
        _frame.value = null
        _state.value = _state.value.copy(open = LoginSession(runId, _state.value.items.firstOrNull { it.runId == runId }))
        run {
            try {
                val items = endpoint.pending()
                publish(items)
                val request = items.firstOrNull { it.runId == runId } ?: return@run finish(runId, LoginStage.Closed)
                _state.value = _state.value.copy(open = LoginSession(runId, request, LoginStage.Ready, note, confirmed = true))
            } catch (e: LoginBlockedException) {
                fail(e.message)
            } catch (e: ApiException) {
                fail(e.message)
            } catch (_: IOException) {
                fail(UNREACHABLE)
            }
        }
    }

    private suspend fun watch(runId: String) {
        var failures = 0
        while (true) {
            val problem = try {
                val grant = endpoint.grant(runId)
                if (grant !is LoginGrant.Viewer) return finish(runId, LoginStage.Resumed)
                // A restart while this screen was open can change the fixture's port.
                // Discard the grant and ask the owner to review the current address first.
                if (grant.origin != _state.value.open?.request?.origin) return check(runId, ORIGIN_CHANGED)
                val started = clock()
                when (show(runId, grant)) {
                    ViewerEnd.Done -> return verify(runId, LoginStage.Resumed)
                    ViewerEnd.NotWaiting -> return verify(runId, LoginStage.Closed)
                    // Coming back by itself would take the page away from the other phone
                    ViewerEnd.Superseded -> return fail(SUPERSEDED)
                    ViewerEnd.Expired -> return fail(EXPIRED)
                    ViewerEnd.Mismatch -> return fail(WRONG_ACCOUNT)
                    ViewerEnd.BrowserGone -> return fail(BROWSER_GONE)
                    ViewerEnd.Stopping -> return fail(STOPPING)
                    ViewerEnd.LoginRequired, ViewerEnd.Lost -> Unit
                }
                if (clock() - started >= STABLE_MS) failures = 0
                LOST
            } catch (e: LoginBlockedException) {
                return fail(e.message)
            } catch (e: ApiException) {
                if (isGone(runId, e)) return finish(runId, LoginStage.Closed)
                if (e.status !in PASSING) return fail(e.message)
                e.message
            } catch (_: IOException) {
                UNREACHABLE
            }
            if (failures == MAX_RETRIES) return fail(problem)
            setStage(LoginStage.Reconnecting)
            delay(FIRST_RETRY_MS shl failures)
            failures++
        }
    }

    /** Shows the page until the connection ends, for whatever reason. */
    private suspend fun show(runId: String, grant: LoginGrant.Viewer): ViewerEnd = coroutineScope {
        val connection = endpoint.connect(runId, grant)
        try {
            val pictures = launch {
                connection.frames.filterNotNull().collect { picture ->
                    // He can type only once he sees where he is typing
                    if (viewer == null) {
                        viewer = connection
                        setStage(LoginStage.Live)
                    }
                    _frame.value = picture
                }
            }
            val patience = launch {
                delay(FIRST_PICTURE_MS)
                if (viewer == null) connection.close()
            }
            val end = connection.end.await()
            pictures.cancelAndJoin()
            patience.cancel()
            end
        } finally {
            viewer = null
            connection.close()
        }
    }

    /** Toro closed the page for good. It ends as [outcome] once the request has left the list, not before. */
    private suspend fun verify(runId: String, outcome: LoginStage) {
        setStage(LoginStage.Verifying)
        var answered = false
        repeat(VERIFY_CHECKS) { attempt ->
            if (attempt > 0) delay(VERIFY_EVERY_MS)
            answered = try {
                val items = endpoint.pending()
                publish(items)
                if (items.none { it.runId == runId }) return finish(runId, outcome)
                true
            } catch (e: ApiException) {
                if (e.status == 401 || e.status == 403) return fail(e.message)
                false
            } catch (_: IOException) {
                false
            }
        }
        fail(if (answered) STILL_WAITING else UNREACHABLE)
    }

    /** After a refusal: is the request itself over, or only this attempt? */
    private suspend fun isGone(runId: String, refusal: ApiException): Boolean {
        if (refusal.status !in GONE_OR_CHANGED) return false
        return try {
            val items = endpoint.pending()
            publish(items)
            items.none { it.runId == runId }
        } catch (_: IOException) {
            false
        }
    }

    private fun run(block: suspend () -> Unit) {
        val previous = sessionJob
        sessionJob = viewModelScope.launch {
            previous?.cancelAndJoin()
            block()
        }
    }

    private fun publish(items: List<LoginRequest>) {
        _state.value = _state.value.copy(items = items)
        // Handled elsewhere while its details are on screen
        val session = _state.value.open ?: return
        if (session.confirmed && !session.stage.isBusy && !session.stage.isOver && items.none { it.runId == session.runId }) {
            finish(session.runId, LoginStage.Closed)
        }
    }

    private fun finish(runId: String, stage: LoginStage) {
        setStage(stage)
        _state.value = _state.value.copy(items = _state.value.items.filterNot { it.runId == runId })
        _handled.tryEmit("login:$runId") // the key of its notification in Toro's list
    }

    private fun fail(message: String) = setStage(LoginStage.Failed, message)

    private fun setStage(stage: LoginStage, message: String? = null) {
        val session = _state.value.open ?: return
        if (!stage.showsPage) _frame.value = null
        _state.value = _state.value.copy(open = session.copy(stage = stage, message = message))
    }

    internal companion object {
        /** 1, 2, 4 and 8 seconds, then he decides */
        const val MAX_RETRIES = 4
        const val FIRST_RETRY_MS = 1_000L
        /** A page that lasted this long was fine: a new drop starts counting again */
        const val STABLE_MS = 30_000L
        const val FIRST_PICTURE_MS = 20_000L
        const val VERIFY_CHECKS = 12
        const val VERIFY_EVERY_MS = 2_500L
        /** Time to confirm in the provider's own app */
        const val RETURN_WINDOW_MS = 5 * 60_000L

        val GONE_OR_CHANGED = setOf(404, 409, 410)
        /** Worth another try by itself. Opening the browser again and again is not. */
        val PASSING = setOf(408, 429, 500, 502, 504)

        const val UNREACHABLE = "Toro non risponde. Controlla la VPN e riprova."
        const val LOST = "La connessione con la pagina si è interrotta."
        const val STILL_WAITING = "Toro aspetta ancora l'accesso. Tocca Accedi per continuare."
        const val SUPERSEDED = "La pagina è stata aperta altrove. Tocca Accedi per riprenderla qui."
        const val EXPIRED = "Il tempo per accedere è finito. Tocca Accedi per riaprire la pagina."
        const val WRONG_ACCOUNT = "Sei entrato con un account diverso da quello atteso. Se il sito non permette di cambiare account, annulla l'accesso e riprova il lavoro."
        const val BROWSER_GONE = "La pagina si è chiusa sul server. Tocca Accedi per riaprirla."
        const val STOPPING = "Toro si sta riavviando. Riprova tra poco."
        const val ORIGIN_CHANGED = "L'indirizzo del sito è cambiato. Controllalo prima di toccare Accedi."
        const val AWAY_TOO_LONG = "La pagina è rimasta chiusa a lungo. Tocca Accedi per riaprirla."
        const val CANCEL_UNKNOWN = "Toro non ha confermato l'annullamento. Riprova."
    }
}
