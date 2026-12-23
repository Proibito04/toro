package it.toro.app

import android.content.Context
import android.content.SharedPreferences
import android.net.http.X509TrustManagerExtensions
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import it.toro.app.core.theme.ThemeMode
import java.io.File
import java.io.IOException
import java.net.Socket
import java.net.URI
import java.nio.ByteBuffer
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509ExtendedTrustManager
import javax.net.ssl.X509TrustManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject

/** Safe non-null string reader for JSONObject (treats JSON null as empty string). */
internal fun JSONObject.str(key: String): String =
    if (!has(key) || isNull(key)) "" else optString(key, "")

internal fun JSONObject.optStr(key: String): String? =
    str(key).takeIf(String::isNotBlank)

internal fun JSONArray.rows(): List<JSONObject> = buildList(length()) {
    for (i in 0 until length()) {
        optJSONObject(i)?.let(::add)
    }
}

class ApiException(val status: Int, override val message: String) : IOException(message)

data class UntrustedCertInfo(
    val host: String,
    val subject: String,
    val issuer: String,
    val sha256: String,
    val pinSha256: String,
    val validUntil: String,
)

class UntrustedCertificateException(val cert: UntrustedCertInfo) :
    IOException("Certificato TLS privato non riconosciuto per ${cert.host}")

/**
 * Hardware-backed Android Keystore storage for Toro credentials, preferences,
 * and large encrypted blobs (offline caches, drafts, pending file attachments).
 */
class ToroVault(context: Context) {
    private val appContext = context.applicationContext
    private val masterKey: MasterKey = MasterKey.Builder(appContext)
        .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
        .build()

    private val prefs: SharedPreferences = EncryptedSharedPreferences.create(
        appContext,
        "toro_secure_prefs",
        masterKey,
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )

    private val blobDir: File = File(appContext.noBackupFilesDir, "toro_vault").apply { mkdirs() }

    private fun blobKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val alias = "toro_blob_aes256_v1"
        val existing = ks.getEntry(alias, null) as? KeyStore.SecretKeyEntry
        if (existing != null) return existing.secretKey
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(
                alias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return gen.generateKey()
    }

    private fun blobFile(key: String): File {
        val safe = key.replace(Regex("[^a-zA-Z0-9._-]"), "_")
        return File(blobDir, "$safe.enc")
    }

    fun getPref(key: String, default: String = ""): String = prefs.getString(key, default) ?: default

    fun setPref(key: String, value: String) {
        prefs.edit().putString(key, value).apply()
    }

    fun getBool(key: String, default: Boolean = false): Boolean = prefs.getBoolean(key, default)

    fun setBool(key: String, value: Boolean) {
        prefs.edit().putBoolean(key, value).apply()
    }

    fun readBlob(key: String): String? {
        val file = blobFile(key)
        if (!file.exists()) return null
        return runCatching {
            val bytes = file.readBytes()
            if (bytes.size < 16) return null
            val buf = ByteBuffer.wrap(bytes)
            val ivLen = buf.int
            if (ivLen <= 0 || ivLen > 32 || bytes.size <= 4 + ivLen) return null
            val iv = ByteArray(ivLen)
            buf.get(iv)
            val ciphertext = ByteArray(buf.remaining())
            buf.get(ciphertext)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, blobKey(), GCMParameterSpec(128, iv))
            String(cipher.doFinal(ciphertext), Charsets.UTF_8)
        }.getOrNull()
    }

    fun writeBlob(key: String, value: String) {
        val file = blobFile(key)
        if (value.isEmpty()) {
            file.delete()
            return
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, blobKey())
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val out = ByteBuffer.allocate(4 + iv.size + ciphertext.size)
            .putInt(iv.size)
            .put(iv)
            .put(ciphertext)
            .array()
        val tmp = File(blobDir, "${file.name}.tmp")
        tmp.writeBytes(out)
        if (!tmp.renameTo(file)) {
            file.writeBytes(out)
            tmp.delete()
        }
    }

    fun clearAllBlobs() {
        blobDir.listFiles()?.forEach { it.delete() }
    }
}

/**
 * Single authenticated network + encrypted local cache boundary for Toro.
 * Credentials are protected by Android Keystore and never logged.
 */
class ToroApi(private val vault: ToroVault) {
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    private val tlsSetup = buildTlsSetup {
        vault.getPref(KEY_PINNED_CERT_HOST) to vault.getPref(KEY_PINNED_CERT_SHA256)
    }

    val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(120, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .apply {
            if (tlsSetup != null) {
                sslSocketFactory(tlsSetup.first, tlsSetup.second)
            }
        }
        .build()

    val sseClient: OkHttpClient = client.newBuilder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private val _baseUrl = MutableStateFlow(vault.getPref(KEY_SERVER_URL))
    val baseUrl: StateFlow<String> = _baseUrl.asStateFlow()

    private val _isConfigured = MutableStateFlow(vault.getPref(KEY_SERVER_URL).isNotBlank())
    val isConfigured: StateFlow<Boolean> = _isConfigured.asStateFlow()

    private val _themeMode = MutableStateFlow(ThemeMode.fromKey(vault.getPref(KEY_THEME_MODE)))
    val themeMode: StateFlow<ThemeMode> = _themeMode.asStateFlow()

    private val _notificationsEnabled = MutableStateFlow(vault.getBool(KEY_NOTIFS_ENABLED, true))
    val notificationsEnabled: StateFlow<Boolean> = _notificationsEnabled.asStateFlow()

    fun currentBaseUrl(): String = _baseUrl.value.trimEnd('/')

    fun currentToken(): String = vault.getPref(KEY_API_TOKEN)

    fun setThemeMode(mode: ThemeMode) {
        vault.setPref(KEY_THEME_MODE, mode.key)
        _themeMode.value = mode
    }

    fun setNotificationsEnabled(enabled: Boolean) {
        vault.setBool(KEY_NOTIFS_ENABLED, enabled)
        _notificationsEnabled.value = enabled
    }

    fun saveCredentials(serverUrl: String, apiToken: String) {
        val cleanUrl = normalizeServerUrl(serverUrl)
        vault.setPref(KEY_SERVER_URL, cleanUrl)
        vault.setPref(KEY_API_TOKEN, apiToken.trim())
        _baseUrl.value = cleanUrl
        _isConfigured.value = cleanUrl.isNotBlank()
    }

    fun pinCertificate(host: String, sha256: String) {
        vault.setPref(KEY_PINNED_CERT_HOST, host.trim().lowercase(Locale.ROOT))
        vault.setPref(KEY_PINNED_CERT_SHA256, sha256.trim().uppercase(Locale.ROOT))
    }

    fun clearPinnedCertificate() {
        vault.setPref(KEY_PINNED_CERT_HOST, "")
        vault.setPref(KEY_PINNED_CERT_SHA256, "")
    }

    fun disconnect(clearCache: Boolean = true) {
        vault.setPref(KEY_SERVER_URL, "")
        vault.setPref(KEY_API_TOKEN, "")
        clearPinnedCertificate()
        if (clearCache) vault.clearAllBlobs()
        _baseUrl.value = ""
        _isConfigured.value = false
    }

    suspend fun testConnection(serverUrl: String, apiToken: String): JSONObject = withContext(Dispatchers.IO) {
        val cleanUrl = normalizeServerUrl(serverUrl)
        val healthReq = Request.Builder().url("$cleanUrl/health").get().build()
        val healthJson = try {
            client.newCall(healthReq).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw ApiException(resp.code, parseErrorMessage(body, resp.code))
                JSONObject(body)
            }
        } catch (e: SSLHandshakeException) {
            val certInfo = probeUntrustedCertificate(cleanUrl)
            if (certInfo != null) throw UntrustedCertificateException(certInfo)
            throw e
        }
        if (healthJson.str("service") != "toro") {
            throw ApiException(400, "Questo indirizzo non sembra un server Toro.")
        }
        // Verify authentication on a protected mobile endpoint
        val authReq = Request.Builder()
            .url("$cleanUrl/api/mobile/models")
            .apply {
                if (apiToken.isNotBlank()) header("Authorization", "Bearer ${apiToken.trim()}")
            }
            .get()
            .build()
        client.newCall(authReq).execute().use { resp ->
            val body = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiException(resp.code, parseErrorMessage(body, resp.code))
        }
        healthJson
    }

    /** [timeoutMs] limits the whole call; 0 keeps the normal limits. */
    suspend fun get(path: String, timeoutMs: Long = 0): String = request("GET", path, null, timeoutMs)

    suspend fun post(path: String, body: JSONObject = JSONObject()): String =
        request("POST", path, body.toString())

    suspend fun patch(path: String, body: JSONObject): String =
        request("PATCH", path, body.toString())

    suspend fun delete(path: String): String = request("DELETE", path, null)

    suspend fun getBytes(path: String): Pair<ByteArray, String> = withContext(Dispatchers.IO) {
        val req = buildRequest("GET", path, null)
        client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) {
                val msg = parseErrorMessage(resp.body?.string().orEmpty(), resp.code)
                throw ApiException(resp.code, msg)
            }
            val bytes = resp.body?.bytes() ?: ByteArray(0)
            val mime = resp.header("Content-Type") ?: "application/octet-stream"
            bytes to mime
        }
    }

    private suspend fun request(method: String, path: String, jsonBody: String?, timeoutMs: Long = 0): String =
        withContext(Dispatchers.IO) {
            val call = client.newCall(buildRequest(method, path, jsonBody))
            call.timeout().timeout(timeoutMs, TimeUnit.MILLISECONDS)
            call.execute().use { resp ->
                val text = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    throw ApiException(resp.code, parseErrorMessage(text, resp.code))
                }
                text
            }
        }

    fun buildRequest(method: String, path: String, jsonBody: String?): Request {
        val base = currentBaseUrl()
        if (base.isBlank()) throw IOException("Server Toro non configurato.")
        val url = if (path.startsWith("http://") || path.startsWith("https://")) path else "$base$path"
        val builder = Request.Builder().url(url)
        val token = currentToken()
        if (token.isNotBlank()) {
            builder.header("Authorization", "Bearer $token")
        }
        val body = jsonBody?.toRequestBody(jsonMediaType)
        when (method) {
            "GET" -> builder.get()
            "POST" -> builder.post(body ?: "{}".toRequestBody(jsonMediaType))
            "PATCH" -> builder.patch(body ?: "{}".toRequestBody(jsonMediaType))
            "DELETE" -> if (body != null) builder.delete(body) else builder.delete()
            else -> builder.method(method, body)
        }
        return builder.build()
    }

    suspend fun read(key: String): String? = withContext(Dispatchers.IO) {
        vault.readBlob(key)
    }

    suspend fun write(key: String, value: String) = withContext(Dispatchers.IO) {
        vault.writeBlob(key, value)
    }

    /** Keys of the items this phone already notified and Toro still lists. */
    fun getShownNotifications(): Set<String> =
        vault.getPref(KEY_NOTIFS_SHOWN).split('\n').filterTo(mutableSetOf(), String::isNotEmpty)

    fun setShownNotifications(keys: Set<String>) = vault.setPref(KEY_NOTIFS_SHOWN, keys.joinToString("\n"))

    /** Names this installation to Toro when it opens a sign-in page. Random, and gone with the app. */
    fun deviceId(): String = synchronized(this) {
        vault.getPref(KEY_DEVICE_ID).ifEmpty {
            UUID.randomUUID().toString().also { vault.setPref(KEY_DEVICE_ID, it) }
        }
    }

    /** Firebase settings received from Toro (JSON), empty when push is off. */
    fun getPushConfig(): String = vault.getPref(KEY_PUSH_CONFIG)

    fun setPushConfig(value: String) = vault.setPref(KEY_PUSH_CONFIG, value)

    companion object {
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_API_TOKEN = "api_token"
        private const val KEY_THEME_MODE = "theme_mode"
        private const val KEY_NOTIFS_ENABLED = "notifs_enabled"
        private const val KEY_NOTIFS_SHOWN = "notifs_shown"
        private const val KEY_PUSH_CONFIG = "push_config"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_PINNED_CERT_HOST = "pinned_cert_host"
        private const val KEY_PINNED_CERT_SHA256 = "pinned_cert_sha256"

        fun normalizeServerUrl(raw: String): String {
            val trimmed = raw.trim().trimEnd('/')
            if (trimmed.isEmpty()) return ""
            return if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
                trimmed
            } else {
                "http://$trimmed"
            }
        }

        internal fun sha256Fingerprint(bytes: ByteArray): String =
            MessageDigest.getInstance("SHA-256")
                .digest(bytes)
                .joinToString(":") { "%02X".format(it) }

        private fun buildTlsSetup(
            pinnedProvider: () -> Pair<String, String>,
        ): Pair<javax.net.ssl.SSLSocketFactory, X509TrustManager>? = runCatching {
            val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
            tmf.init(null as KeyStore?)
            val platformTm = tmf.trustManagers.filterIsInstance<X509TrustManager>().firstOrNull()
                ?: return@runCatching null
            val toroTm = ToroPinnedTrustManager(platformTm, pinnedProvider)
            val ctx = SSLContext.getInstance("TLS")
            ctx.init(null, arrayOf<TrustManager>(toroTm), SecureRandom())
            ctx.socketFactory to toroTm
        }.getOrNull()

        /**
         * Inspects a server's presented X.509 chain during TLS handshake without transmitting
         * any HTTP data or API credentials (the handshake is aborted immediately after capturing).
         */
        private fun probeUntrustedCertificate(serverUrl: String): UntrustedCertInfo? = runCatching {
            val uri = URI(serverUrl)
            if (!uri.scheme.equals("https", ignoreCase = true)) return@runCatching null
            val host = uri.host?.takeIf(String::isNotBlank) ?: return@runCatching null
            val port = if (uri.port > 0) uri.port else 443

            var captured: Array<X509Certificate>? = null
            val captureTm = object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
                override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                    captured = chain?.map { it }?.toTypedArray()
                    throw CertificateException("Inspection complete")
                }
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            }
            val ctx = SSLContext.getInstance("TLS")
            ctx.init(null, arrayOf<TrustManager>(captureTm), SecureRandom())
            val socket = ctx.socketFactory.createSocket() as SSLSocket
            socket.use { s ->
                s.connect(java.net.InetSocketAddress(host, port), 8_000)
                s.soTimeout = 8_000
                val params = s.sslParameters
                params.serverNames = listOf(javax.net.ssl.SNIHostName(host))
                s.sslParameters = params
                runCatching { s.startHandshake() }
            }
            val chain = captured?.takeIf { it.isNotEmpty() } ?: return@runCatching null
            val leaf = chain.first()
            // He compares the fingerprint of the server's certificate. Its issuer is pinned in its place,
            // so renewals keep working, only if it really signed that certificate.
            val anchor = chain.last().takeIf { chainLeadsTo(it, chain, "GENERIC") } ?: leaf
            val fmt = SimpleDateFormat("d MMM yyyy", Locale.ITALY)
            UntrustedCertInfo(
                host = host,
                subject = leaf.subjectX500Principal?.name.orEmpty(),
                issuer = leaf.issuerX500Principal?.name.orEmpty(),
                sha256 = sha256Fingerprint(leaf.encoded),
                pinSha256 = sha256Fingerprint(anchor.encoded),
                validUntil = fmt.format(leaf.notAfter),
            )
        }.getOrNull()

        internal fun parseErrorMessage(body: String, status: Int): String {
            val parsed = runCatching { JSONObject(body).optStr("error") }.getOrNull()
            return parsed ?: when (status) {
                401 -> "Autenticazione non valida. Controlla il token Bearer."
                403 -> "Accesso negato dal server Toro."
                404 -> "Risorsa non trovata."
                409 -> "Elemento già modificato o gestito. Aggiorna la schermata."
                410 -> "Elemento scaduto o già chiuso."
                else -> "Errore di rete (HTTP $status)."
            }
        }
    }
}

/**
 * True when [chain] is valid with [anchor] as the only trusted certificate: signatures, dates and CA
 * constraints. A server can send any certificate it likes, so finding the anchor in the chain proves nothing.
 */
internal fun chainLeadsTo(anchor: X509Certificate, chain: Array<out X509Certificate>, authType: String?): Boolean =
    runCatching {
        val leaf = chain.first()
        leaf.checkValidity()
        if (leaf == anchor) return@runCatching // the handshake proves that the server holds its key
        // A platform validator can exempt its trust anchor from the path validity check.
        anchor.checkValidity()
        val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null, null)
            setCertificateEntry("pin", anchor)
        }
        TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
            .apply { init(store) }
            .trustManagers.filterIsInstance<X509TrustManager>().first()
            .checkServerTrusted(chain, authType)
    }.isSuccess

/**
 * Delegates to Android's platform TrustManager (System + User-installed CAs via network_security_config)
 * and additionally allows an explicit user-approved SHA-256 certificate pin for a single self-hosted host.
 * The name in the server's certificate is then checked by OkHttp, as for any other server.
 */
internal class ToroPinnedTrustManager(
    private val delegate: X509TrustManager,
    private val pinnedProvider: () -> Pair<String, String>,
) : X509ExtendedTrustManager() {

    private val delegateExt: X509TrustManagerExtensions? = runCatching {
        X509TrustManagerExtensions(delegate)
    }.getOrNull()

    override fun getAcceptedIssuers(): Array<X509Certificate> = delegate.acceptedIssuers

    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        delegate.checkClientTrusted(chain, authType)
    }

    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) {
        if (delegate is X509ExtendedTrustManager) delegate.checkClientTrusted(chain, authType, socket)
        else delegate.checkClientTrusted(chain, authType)
    }

    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) {
        if (delegate is X509ExtendedTrustManager) delegate.checkClientTrusted(chain, authType, engine)
        else delegate.checkClientTrusted(chain, authType)
    }

    @Suppress("unused") // Called reflectively by android.net.http.X509TrustManagerExtensions (OkHttp / Conscrypt)
    fun checkServerTrusted(
        chain: Array<X509Certificate>,
        authType: String,
        host: String,
    ): List<X509Certificate> {
        return try {
            delegateExt?.checkServerTrusted(chain, authType, host)
                ?: run {
                    delegate.checkServerTrusted(chain, authType)
                    chain.toList()
                }
        } catch (e: CertificateException) {
            if (matchesPinned(chain, authType, host)) chain.toList() else throw e
        }
    }

    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        // The host is unknown here, and a pin is only good for its own host
        delegate.checkServerTrusted(chain, authType)
    }

    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) {
        try {
            if (delegate is X509ExtendedTrustManager) delegate.checkServerTrusted(chain, authType, socket)
            else delegate.checkServerTrusted(chain, authType)
        } catch (e: CertificateException) {
            val peerHost = (socket as? SSLSocket)?.handshakeSession?.peerHost ?: socket?.inetAddress?.hostName
            if (!matchesPinned(chain, authType, peerHost)) throw e
        }
    }

    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) {
        try {
            if (delegate is X509ExtendedTrustManager) delegate.checkServerTrusted(chain, authType, engine)
            else delegate.checkServerTrusted(chain, authType)
        } catch (e: CertificateException) {
            val peerHost = engine?.handshakeSession?.peerHost ?: engine?.peerHost
            if (!matchesPinned(chain, authType, peerHost)) throw e
        }
    }

    private fun matchesPinned(chain: Array<out X509Certificate>?, authType: String?, host: String?): Boolean {
        if (chain.isNullOrEmpty()) return false
        val (pinnedHost, pinnedSha) = pinnedProvider()
        if (pinnedHost.isBlank() || pinnedSha.isBlank() || !pinnedHost.equals(host, ignoreCase = true)) return false
        val pinned = chain.firstOrNull { cert ->
            runCatching { ToroApi.sha256Fingerprint(cert.encoded) }.getOrNull().equals(pinnedSha, ignoreCase = true)
        } ?: return false
        return chainLeadsTo(pinned, chain, authType)
    }
}
