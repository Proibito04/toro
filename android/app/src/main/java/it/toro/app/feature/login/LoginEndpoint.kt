package it.toro.app.feature.login

import it.toro.app.ApiException
import it.toro.app.ToroApi
import it.toro.app.core.network.PrivateApi
import it.toro.app.core.network.PrivateBlockedException
import it.toro.app.data.LoginGrant
import it.toro.app.data.LoginRequest
import it.toro.app.data.ViewerInput
import it.toro.app.data.isOpaqueId
import it.toro.app.str
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.launch
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.decodeHex
import org.json.JSONObject

/** The server's address is not safe enough to type a password through it. */
internal typealias LoginBlockedException = PrivateBlockedException

/** Only this boundary touches the server. */
internal interface LoginEndpoint {
    val configured: StateFlow<Boolean>
    suspend fun pending(): List<LoginRequest>
    suspend fun grant(runId: String): LoginGrant
    suspend fun cancel(runId: String)
    fun connect(runId: String, grant: LoginGrant.Viewer): ViewerConnection
}

/** Why the page closed, from the code Toro closes the socket with */
internal enum class ViewerEnd(private val code: Int) {
    /** Signed in: Toro takes the page back */
    Done(1000),
    Stopping(1001),
    /** Opened from another phone, or needed by Toro itself */
    Superseded(4000),
    NotWaiting(4001),
    Expired(4002),
    /** Signed in with another account */
    Mismatch(4003),
    BrowserGone(4004),
    /** It looked signed in and was not: the owner goes on */
    LoginRequired(4005),
    /** Only while watching a run: the page asks for something private */
    Sensitive(4008),
    /** No goodbye, or one that a new connection can fix */
    Lost(-1);

    companion object {
        fun of(code: Int) = entries.firstOrNull { it.code == code } ?: Lost
    }
}

internal interface ViewerConnection {
    /** The latest picture of the page, as JPEG. Older ones are skipped when the phone is slow. */
    val frames: StateFlow<ByteString?>
    val end: Deferred<ViewerEnd>
    fun send(input: ViewerInput)
    fun close()
}

/** Passes the pictures on until the connection ends, for whatever reason. Gives up if the first is late. */
internal suspend fun ViewerConnection.play(firstPictureMs: Long, onPicture: (ByteString) -> Unit): ViewerEnd = coroutineScope {
    var started = false
    try {
        val pictures = launch {
            frames.filterNotNull().collect {
                started = true
                onPicture(it)
            }
        }
        val patience = launch {
            delay(firstPictureMs)
            if (!started) close()
        }
        val reason = end.await()
        pictures.cancelAndJoin()
        patience.cancel()
        reason
    } finally {
        close()
    }
}

/** Sign-in requests, only towards his own server. */
internal class ToroLoginEndpoint(
    client: OkHttpClient,
    server: () -> String,
    apiKey: () -> String,
    private val deviceId: () -> String,
    override val configured: StateFlow<Boolean>,
    names: Dns = Dns.SYSTEM,
) : LoginEndpoint {
    constructor(api: ToroApi) : this(api.client, api::currentBaseUrl, api::currentToken, api::deviceId, api.isConfigured)

    private val api = PrivateApi(client, server, apiKey, names, "Per accedere") { status, reason, _ ->
        ApiException(status, REASONS[reason] ?: ToroApi.parseErrorMessage("", status))
    }

    override suspend fun pending(): List<LoginRequest> =
        LoginRequest.readAll(api.call { api.request("logins").get() })

    override suspend fun grant(runId: String): LoginGrant {
        // The server may have to open its browser again before it answers, and on a small one it takes a while
        val answer = api.call(PrivateApi.LONGEST_CALL_S) {
            api.request("logins", runId, "grant").post(api.json(JSONObject().put("deviceId", deviceId())))
        }
        if (answer.optBoolean("resumed", false)) return LoginGrant.Resumed
        val code = answer.str("grant")
        val origin = answer.str("origin")
        if (!isOpaqueId(code) || origin.isBlank()) throw IOException(PrivateApi.BAD_ANSWER)
        return LoginGrant.Viewer(code, origin)
    }

    override suspend fun cancel(runId: String) {
        api.call { api.request("logins", runId, "cancel").post(api.json(JSONObject())) }
    }

    override fun connect(runId: String, grant: LoginGrant.Viewer): ViewerConnection {
        val request = api.request("viewer")
            .header("X-Toro-Device", deviceId())
            .header("X-Toro-Grant", grant.code)
            .header("X-Toro-Run", runId)
            .build()
        return SocketConnection { api.client.newWebSocket(request, it) }
    }

    private companion object {
        const val NOT_WAITING = "Toro non aspetta più questo accesso."
        const val NO_BROWSER = "Toro non riesce ad aprire la pagina adesso. Riprova tra poco."
        const val OTHER_ADDRESS = "Toro accetta gli accessi solo dal suo indirizzo HTTPS privato. Ricollega l'app a quell'indirizzo."

        /** Toro explains a refusal with a code */
        val REASONS = mapOf(
            "not_found" to NOT_WAITING,
            "not_waiting" to NOT_WAITING,
            "automation_inactive" to "L'automazione è in pausa. Riattivala per accedere.",
            "browser_busy" to "Il browser di Toro è impegnato con un altro accesso. Riprova tra poco.",
            "browser_unavailable" to NO_BROWSER,
            "login_unavailable" to NO_BROWSER,
            "timeout" to NO_BROWSER,
            "server_stopping" to "Toro si sta riavviando. Riprova tra poco.",
            "private_https_required" to OTHER_ADDRESS,
            "origin_refused" to OTHER_ADDRESS,
            "private_access_not_configured" to "Sul server manca l'indirizzo HTTPS privato, TORO_PRIVATE_URL.",
        )
    }
}

internal class SocketConnection(open: (WebSocketListener) -> WebSocket) : WebSocketListener(), ViewerConnection {
    override val frames = MutableStateFlow<ByteString?>(null)
    override val end = CompletableDeferred<ViewerEnd>()

    @Volatile
    private var opened = false
    private val socket = open(this)

    override fun onOpen(webSocket: WebSocket, response: Response) {
        opened = true
    }

    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        if (!end.isCompleted && bytes.size <= MAX_FRAME_BYTES && bytes.startsWith(JPEG)) frames.value = bytes
    }

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        end.complete(ViewerEnd.of(code))
        webSocket.close(NORMAL, null)
    }

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        end.complete(ViewerEnd.Lost)
    }

    override fun send(input: ViewerInput) {
        if (!end.isCompleted) socket.send(input.json())
    }

    override fun close() {
        end.complete(ViewerEnd.Lost)
        if (!opened || !socket.close(NORMAL, null)) socket.cancel()
    }

    private companion object {
        const val NORMAL = 1000
        const val MAX_FRAME_BYTES = 8 * 1024 * 1024
        val JPEG = "ffd8ff".decodeHex()
    }
}
