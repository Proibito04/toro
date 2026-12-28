package it.toro.app.core.network

import it.toro.app.str
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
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
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.BufferedSink
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** The server's address is not safe enough for what would go through it. Trying again cannot help. */
internal class PrivateBlockedException(override val message: String) : IOException(message)

/**
 * Toro's automations over HTTPS and WSS, only towards a private address. Redirects are refused: the
 * API key, a grant and what he types go to his own server or nowhere.
 */
internal class PrivateApi(
    client: OkHttpClient,
    private val server: () -> String,
    private val apiKey: () -> String,
    names: Dns,
    /** Starts the sentence that says what is missing, for example "Per accedere" */
    private val purpose: String,
    private val prefix: String = "api/automations",
    /** Toro explains a refusal with a code */
    private val refusal: (status: Int, reason: String?, body: JSONObject) -> IOException,
) {
    val client: OkHttpClient = client.newBuilder()
        .dns(PrivateDns(names) { throw PrivateBlockedException(NOT_PRIVATE) })
        .proxy(Proxy.NO_PROXY)
        .followRedirects(false)
        .followSslRedirects(false)
        .readTimeout(LONGEST_CALL_S, TimeUnit.SECONDS)
        // Notices within seconds that the network is gone
        .pingInterval(10, TimeUnit.SECONDS)
        .build()

    fun baseUrl(): HttpUrl {
        val base = server().toHttpUrlOrNull()
        if (base == null || !base.isHttps) {
            throw PrivateBlockedException("$purpose serve un indirizzo HTTPS privato. Ricollega Toro con https:// e riprova.")
        }
        // OkHttp does not ask the DNS about an address written in numbers
        if (IP_ADDRESS.matches(base.host) && !InetAddress.getByName(base.host).isPrivate) throw PrivateBlockedException(NOT_PRIVATE)
        return base.newBuilder().username("").password("").query(null).fragment(null).build()
    }

    fun request(vararg path: String): Request.Builder {
        val base = baseUrl()
        val key = apiKey()
        if (key.isBlank()) throw PrivateBlockedException("$purpose serve la chiave API di Toro. Ricollega il server.")
        val url = base.newBuilder()
            .addPathSegments(prefix)
            .apply { path.forEach(::addPathSegment) }
            .build()
        return Request.Builder().url(url).header("Authorization", "Bearer $key")
    }

    fun json(body: JSONObject) = body.toString().toRequestBody("application/json; charset=utf-8".toMediaType())

    /** After a lost response only re-read the run. Even HTTP follow-ups must not repeat a decision. */
    fun decision(body: JSONObject): RequestBody = object : RequestBody() {
        private val data = json(body)
        override fun contentType() = data.contentType()
        override fun contentLength() = data.contentLength()
        override fun writeTo(sink: BufferedSink) = data.writeTo(sink)
        override fun isOneShot() = true
    }

    suspend fun call(limitSeconds: Long = SHORT_CALL_S, build: () -> Request.Builder): JSONObject =
        call(limitSeconds, build) { if (it.isBlank()) JSONObject() else JSONObject(it) }

    suspend fun array(build: () -> Request.Builder): JSONArray =
        call(SHORT_CALL_S, build) { JSONArray(it) }

    private suspend fun <T> call(limitSeconds: Long, build: () -> Request.Builder, parse: (String) -> T): T {
        val call = withContext(Dispatchers.IO) { client.newCall(build().build()) }
        call.timeout().timeout(limitSeconds, TimeUnit.SECONDS)
        return suspendCancellableCoroutine { waiting ->
            waiting.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = waiting.resumeWithException(e)
                override fun onResponse(call: Call, response: Response) = waiting.resumeWith(runCatching { read(response, parse) })
            })
        }
    }

    private fun <T> read(response: Response, parse: (String) -> T): T = response.use {
        val body = it.body?.string().orEmpty()
        if (it.isRedirect) throw PrivateBlockedException("Il server rimanda a un altro indirizzo. Accesso bloccato.")
        if (!it.isSuccessful) {
            val answer = runCatching { JSONObject(body) }.getOrDefault(JSONObject())
            throw refusal(it.code, answer.str("error").ifBlank { null }, answer)
        }
        try {
            parse(body)
        } catch (_: JSONException) {
            throw IOException(BAD_ANSWER)
        }
    }

    companion object {
        const val SHORT_CALL_S = 15L
        const val LONGEST_CALL_S = 150L
        const val BAD_ANSWER = "Risposta di Toro non valida."
        private const val NOT_PRIVATE = "Il server risponde da un indirizzo pubblico. Collegati dalla rete privata o dalla VPN."
        private val IP_ADDRESS = Regex("[0-9.]+|.*:.*")
    }
}
