package it.toro.app.feature.runs

import it.toro.app.ToroApi
import it.toro.app.core.network.PrivateApi
import it.toro.app.data.LoginGrant
import it.toro.app.data.RunAction
import it.toro.app.data.RunDetail
import it.toro.app.data.isOpaqueId
import it.toro.app.feature.login.SocketConnection
import it.toro.app.feature.login.ViewerConnection
import it.toro.app.str
import java.io.IOException
import kotlinx.coroutines.flow.StateFlow
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

/** Only this boundary touches the server. */
internal interface RunEndpoint {
    val configured: StateFlow<Boolean>
    suspend fun run(runId: String): RunDetail

    /** [revision] = the one he was looking at when he decided */
    suspend fun control(runId: String, action: RunAction, revision: Int): RunDetail

    /** Opens the page once, on this phone. [drives] = he holds the control, else he only looks. */
    suspend fun view(runId: String, drives: Boolean, revision: Int): LoginGrant.Viewer
    fun dashboardUrl(runId: String): String?
    fun connect(runId: String, grant: LoginGrant.Viewer): ViewerConnection
}

/** Toro said no. [run] = the state it is really in, when he decided on an older one. */
internal class RunRefusedException(
    val status: Int,
    val reason: String?,
    override val message: String,
    val run: RunDetail? = null,
) : IOException(message)

/** Runs and their controls, only towards his own server. */
internal class ToroRunEndpoint(
    client: OkHttpClient,
    private val server: () -> String,
    apiKey: () -> String,
    private val deviceId: () -> String,
    override val configured: StateFlow<Boolean>,
    names: Dns = Dns.SYSTEM,
) : RunEndpoint {
    constructor(api: ToroApi) : this(api.client, api::currentBaseUrl, api::currentToken, api::deviceId, api.isConfigured)

    private val api = PrivateApi(client, server, apiKey, names, "Per seguire le attività") { status, reason, body ->
        RunRefusedException(
            status, reason, REASONS[reason] ?: ToroApi.parseErrorMessage("", status),
            body.optJSONObject("run")?.let { detail(it.str("id"), it) },
        )
    }

    /** Toro tells the phones apart to know which one holds the page */
    private fun request(vararg path: String): Request.Builder =
        api.request("supervision", *path).header("X-Toro-Device", deviceId())

    override suspend fun run(runId: String): RunDetail =
        detail(runId, api.call { request("runs", runId).get() })

    override suspend fun control(runId: String, action: RunAction, revision: Int): RunDetail =
        detail(runId, api.call {
            request("runs", runId, "control").post(api.json(JSONObject().put("action", action.wire).put("revision", revision)))
        })

    override suspend fun view(runId: String, drives: Boolean, revision: Int): LoginGrant.Viewer {
        val answer = api.call {
            val body = JSONObject().put("mode", if (drives) "control" else "watch").put("revision", revision)
            request("runs", runId, "view").post(api.json(body))
        }
        val code = answer.str("grant")
        val origin = answer.str("origin")
        if (!isOpaqueId(code) || origin.isBlank()) throw IOException(PrivateApi.BAD_ANSWER)
        return LoginGrant.Viewer(code, origin)
    }

    /** The desktop signs in separately. Only the run ID belongs in the link. */
    override fun dashboardUrl(runId: String): String? {
        if (!isOpaqueId(runId) || !runId.matches(Regex("[A-Za-z0-9_-]+"))) return null
        return api.baseUrl().newBuilder().encodedPath("/").fragment("/runs/$runId").build().toString()
    }

    override fun connect(runId: String, grant: LoginGrant.Viewer): ViewerConnection {
        val request = request("viewer")
            .header("X-Toro-Grant", grant.code)
            .header("X-Toro-Run", runId)
            .build()
        return SocketConnection { api.client.newWebSocket(request, it) }
    }

    private fun detail(runId: String, answer: JSONObject): RunDetail {
        val run = RunDetail.read(answer)
        if (run.item.id != runId || !isOpaqueId(runId) || run.item.revision < 1) throw IOException(PrivateApi.BAD_ANSWER)
        val url = run.item.requestUrl ?: return run
        return run.copy(item = run.item.copy(requestUrl = verifiedRequestLink(url, runId)))
    }

    /** A run may link to the same private Toro. Never pass a key or arbitrary URL to an external browser. */
    private fun verifiedRequestLink(value: String, runId: String): String? {
        val base = server().toHttpUrlOrNull() ?: return null
        val url = value.toHttpUrlOrNull() ?: return null
        return url.toString().takeIf {
            url.isHttps && url.host == base.host && url.port == base.port && url.username.isEmpty() &&
                url.password.isEmpty() && url.encodedPath == "/richieste" && url.query == null && url.fragment == runId
        }
    }

    private companion object {
        const val OTHER_ADDRESS = "Toro mostra le attività solo dal suo indirizzo HTTPS privato. Ricollega l'app a quell'indirizzo."

        /** Toro explains a refusal with a code */
        val REASONS = mapOf(
            "changed" to "Nel frattempo l'attività è cambiata. Ricontrolla lo stato e riprova.",
            "not_allowed" to "In questo momento non è possibile. Ricontrolla lo stato.",
            "not_available" to "La pagina non è disponibile in questo momento.",
            "controlled_elsewhere" to "Il controllo è su un altro dispositivo.",
            "too_many_views" to "La pagina è già aperta su troppi dispositivi.",
            "not_found" to "Questa attività non esiste più.",
            "private_https_required" to OTHER_ADDRESS,
            "origin_refused" to OTHER_ADDRESS,
            "private_access_not_configured" to "Sul server manca l'indirizzo HTTPS privato, TORO_PRIVATE_URL.",
        )
    }
}
