package it.toro.app.feature.login

import it.toro.app.ApiException
import it.toro.app.ToroApi
import it.toro.app.core.network.PrivateDns
import it.toro.app.core.network.isPrivate
import it.toro.app.data.LoginGrant
import it.toro.app.data.LoginRequest
import it.toro.app.data.ViewerInput
import it.toro.app.data.isOpaqueId
import it.toro.app.str
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.decodeHex
import org.json.JSONException
import org.json.JSONObject

/** The server's address is not safe enough to type a password through it. Trying again cannot help. */
internal class LoginBlockedException(override val message: String) : IOException(message)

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

/**
 * Sign-in requests over HTTPS and WSS, only towards a private address. Redirects are refused: the API
 * key, the grant and what he types go to his own server or nowhere.
 */
internal class ToroLoginEndpoint(
    client: OkHttpClient,
    private val server: () -> String,
    private val apiKey: () -> String,
    private val deviceId: () -> String,
    override val configured: StateFlow<Boolean>,
    names: Dns = Dns.SYSTEM,
) : LoginEndpoint {
    constructor(api: ToroApi) : this(api.client, api::currentBaseUrl, api::currentToken, api::deviceId, api.isConfigured)

    private val client = client.newBuilder()
        .dns(PrivateDns(names) { throw LoginBlockedException(NOT_PRIVATE) })
        .proxy(Proxy.NO_PROXY)
        .followRedirects(false)
        .followSslRedirects(false)
        .readTimeout(GRANT_CALL_S, TimeUnit.SECONDS)
        // Notices within seconds that the network is gone
        .pingInterval(10, TimeUnit.SECONDS)
        .build()

    override suspend fun pending(): List<LoginRequest> =
        LoginRequest.readAll(call(SHORT_CALL_S) { request("logins").get() })

    override suspend fun grant(runId: String): LoginGrant {
        // The server may have to open its browser again before it answers, and on a small one it takes a while
        val answer = call(GRANT_CALL_S) {
            request("logins", runId, "grant").post(json(JSONObject().put("deviceId", deviceId())))
        }
        if (answer.optBoolean("resumed", false)) return LoginGrant.Resumed
        val code = answer.str("grant")
        val origin = answer.str("origin")
        if (!isOpaqueId(code) || origin.isBlank()) throw IOException(BAD_ANSWER)
        return LoginGrant.Viewer(code, origin)
    }

    override suspend fun cancel(runId: String) {
        call(SHORT_CALL_S) { request("logins", runId, "cancel").post(json(JSONObject())) }
    }

    override fun connect(runId: String, grant: LoginGrant.Viewer): ViewerConnection {
        val request = request("viewer")
            .header("X-Toro-Device", deviceId())
            .header("X-Toro-Grant", grant.code)
            .header("X-Toro-Run", runId)
            .build()
        return SocketConnection { client.newWebSocket(request, it) }
    }

    private fun json(body: JSONObject) = body.toString().toRequestBody("application/json; charset=utf-8".toMediaType())

    private fun request(vararg path: String): Request.Builder {
        val base = server().toHttpUrlOrNull()
        if (base == null || !base.isHttps) throw LoginBlockedException(NOT_HTTPS)
        // OkHttp does not ask the DNS about an address written in numbers
        if (IP_ADDRESS.matches(base.host) && !InetAddress.getByName(base.host).isPrivate) throw LoginBlockedException(NOT_PRIVATE)
        val key = apiKey()
        if (key.isBlank()) throw LoginBlockedException(NO_KEY)
        val url: HttpUrl = base.newBuilder().username("").password("").query(null).fragment(null)
            .addPathSegments("api/automations")
            .apply { path.forEach(::addPathSegment) }
            .build()
        return Request.Builder().url(url).header("Authorization", "Bearer $key")
    }

    private suspend fun call(limitSeconds: Long, build: () -> Request.Builder): JSONObject {
        val call = withContext(Dispatchers.IO) { client.newCall(build().build()) }
        call.timeout().timeout(limitSeconds, TimeUnit.SECONDS)
        return suspendCancellableCoroutine { waiting ->
            waiting.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = waiting.resumeWithException(e)
                override fun onResponse(call: Call, response: Response) = waiting.resumeWith(runCatching { read(response) })
            })
        }
    }

    private fun read(response: Response): JSONObject = response.use {
        val body = it.body?.string().orEmpty()
        if (it.isRedirect) throw LoginBlockedException(REDIRECT)
        if (!it.isSuccessful) {
            val reason = runCatching { JSONObject(body).str("error") }.getOrNull()
            throw ApiException(it.code, REASONS[reason] ?: ToroApi.parseErrorMessage("", it.code))
        }
        try {
            if (body.isBlank()) JSONObject() else JSONObject(body)
        } catch (_: JSONException) {
            throw IOException(BAD_ANSWER)
        }
    }

    private companion object {
        const val SHORT_CALL_S = 15L
        const val GRANT_CALL_S = 150L
        val IP_ADDRESS = Regex("[0-9.]+|.*:.*")
        const val NOT_HTTPS = "Per accedere serve un indirizzo HTTPS privato. Ricollega Toro con https:// e riprova."
        const val NOT_PRIVATE = "Il server risponde da un indirizzo pubblico. Collegati dalla rete privata o dalla VPN."
        const val NO_KEY = "Per accedere serve la chiave API di Toro. Ricollega il server."
        const val REDIRECT = "Il server rimanda a un altro indirizzo. Accesso bloccato."
        const val BAD_ANSWER = "Risposta di Toro non valida."
        private const val NOT_WAITING = "Toro non aspetta più questo accesso."
        private const val NO_BROWSER = "Toro non riesce ad aprire la pagina adesso. Riprova tra poco."
        private const val OTHER_ADDRESS = "Toro accetta gli accessi solo dal suo indirizzo HTTPS privato. Ricollega l'app a quell'indirizzo."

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

private class SocketConnection(open: (WebSocketListener) -> WebSocket) : WebSocketListener(), ViewerConnection {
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
