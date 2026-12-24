package it.toro.app

import it.toro.app.core.network.isPrivate
import it.toro.app.data.LoginGrant
import it.toro.app.data.LoginRequest
import it.toro.app.data.PhoneNotification
import it.toro.app.data.ViewerInput
import it.toro.app.feature.login.LoginBlockedException
import it.toro.app.feature.login.PageLayout
import it.toro.app.feature.login.ToroLoginEndpoint
import it.toro.app.feature.login.ViewerEnd
import java.io.IOException
import java.net.InetAddress
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import okio.ByteString.Companion.decodeHex
import okio.ByteString.Companion.encodeUtf8
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** What goes over the wire, against a fake Toro with real TLS. */
class LoginEndpointTest {
    private val held = HeldCertificate.Builder().addSubjectAlternativeName("localhost").addSubjectAlternativeName("127.0.0.1").build()
    private val certs = HandshakeCertificates.Builder().heldCertificate(held).addTrustedCertificate(held.certificate).build()
    private val client = OkHttpClient.Builder().sslSocketFactory(certs.sslSocketFactory(), certs.trustManager).build()
    private val toro = MockWebServer().apply { useHttps(certs.sslSocketFactory(), false) }

    private fun endpoint(server: String = toro.url("/").toString().trimEnd('/'), key: String = "test-key", names: Dns = Dns.SYSTEM) =
        ToroLoginEndpoint(client, { server }, { key }, { "device-1" }, MutableStateFlow(true), names)

    @After
    fun stop() = toro.shutdown()

    @Test
    fun readsTheListAsksForAGrantAndCancels() = runBlocking {
        toro.enqueue(MockResponse().setBody("""{"items":[{"runId":"run-1","provider":"Portale","origin":"https://portale.esempio.test","maskedAccount":"e•••@example.test","job":"Recupero documento"},{"runId":".."},{"provider":"senza id"}]}"""))
        assertEquals(listOf(LoginRequest("run-1", "Portale", "https://portale.esempio.test", "e•••@example.test", "Recupero documento")), endpoint().pending())
        toro.takeRequest().let {
            assertEquals("GET /api/automations/logins HTTP/1.1", it.requestLine)
            assertEquals("Bearer test-key", it.getHeader("Authorization"))
        }

        toro.enqueue(MockResponse().setBody("""{"grant":"g-1","origin":"https://portale.esempio.test","expiresAt":"2026-12-23T10:00:00Z"}"""))
        val grant = endpoint().grant("a/../b?c") as LoginGrant.Viewer
        assertEquals("g-1", grant.code)
        assertEquals("https://portale.esempio.test", grant.origin)
        toro.takeRequest().let {
            // The id stays one segment, whatever is in it
            assertEquals("POST /api/automations/logins/a%2F..%2Fb%3Fc/grant HTTP/1.1", it.requestLine)
            assertEquals("Bearer test-key", it.getHeader("Authorization"))
            assertEquals("""{"deviceId":"device-1"}""", it.body.readUtf8())
        }

        toro.enqueue(MockResponse().setBody("""{"resumed":true}"""))
        assertSame(LoginGrant.Resumed, endpoint().grant("run-1"))
        toro.takeRequest()

        toro.enqueue(MockResponse().setResponseCode(204))
        endpoint().cancel("run-1")
        toro.takeRequest().let {
            assertEquals("POST /api/automations/logins/run-1/cancel HTTP/1.1", it.requestLine)
            assertEquals("{}", it.body.readUtf8())
        }
    }

    @Test
    fun refusesAGrantWithoutTheAddressOfThePage() {
        toro.enqueue(MockResponse().setBody("""{"grant":"g-1"}"""))
        assertThrows(IOException::class.java) { runBlocking { endpoint().grant("run-1") } }
    }

    @Test
    fun opensThePageWithHeadersOnlyAndTalksInBothDirections() = runBlocking {
        val received = LinkedBlockingQueue<String>()
        var page: WebSocket? = null
        toro.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                page = webSocket
                webSocket.send("not a picture")
                webSocket.send("GIF89a".encodeUtf8())
                webSocket.send("ffd8ff0102".decodeHex())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                received += text
            }
        }))
        val viewer = endpoint().connect("run-1", LoginGrant.Viewer("secret-grant", "https://portale.esempio.test"))
        toro.takeRequest().let {
            assertEquals("GET /api/automations/viewer HTTP/1.1", it.requestLine)
            assertEquals("Bearer test-key", it.getHeader("Authorization"))
            assertEquals("device-1", it.getHeader("X-Toro-Device"))
            assertEquals("secret-grant", it.getHeader("X-Toro-Grant"))
            assertEquals("run-1", it.getHeader("X-Toro-Run"))
        }
        withTimeout(5_000) {
            assertEquals("ffd8ff0102".decodeHex(), viewer.frames.filterNotNull().first())
            viewer.send(ViewerInput.Tap(0.25, 1.0))
            viewer.send(ViewerInput.Scroll(-5_000))
            viewer.send(ViewerInput.typed("à").single())
            viewer.send(ViewerInput.Key.ArrowDown)
            fun next() = JSONObject(received.poll(5, TimeUnit.SECONDS)!!)
            next().let { assertEquals(listOf("tap", 0.25, 1.0), listOf(it.getString("type"), it.getDouble("x"), it.getDouble("y"))) }
            next().let { assertEquals(listOf<Any>("scroll", -800), listOf(it.getString("type"), it.getInt("dy"))) }
            next().let { assertEquals(listOf("text", "à"), listOf(it.getString("type"), it.getString("text"))) }
            next().let { assertEquals(listOf("key", "ArrowDown"), listOf(it.getString("type"), it.getString("key"))) }

            page!!.close(1000, "login_complete")
            assertEquals(ViewerEnd.Done, viewer.end.await())
        }
        viewer.send(ViewerInput.Key.Enter)
        assertNull(received.poll(300, TimeUnit.MILLISECONDS))
    }

    @Test
    fun tellsApartTheReasonsToroClosesThePageFor() = runBlocking {
        val reasons = mapOf(
            1000 to ViewerEnd.Done, 1001 to ViewerEnd.Stopping, 4000 to ViewerEnd.Superseded, 4001 to ViewerEnd.NotWaiting,
            4002 to ViewerEnd.Expired, 4003 to ViewerEnd.Mismatch, 4004 to ViewerEnd.BrowserGone, 4005 to ViewerEnd.LoginRequired,
            1008 to ViewerEnd.Lost, 1011 to ViewerEnd.Lost,
        )
        for ((code, end) in reasons) {
            toro.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    webSocket.close(code, null)
                }
            }))
            val viewer = endpoint().connect("run-1", LoginGrant.Viewer("g", "https://portale.esempio.test"))
            assertEquals("$code", end, withTimeout(5_000) { viewer.end.await() })
        }
    }

    @Test
    fun explainsRefusalsInWordsAndNeverShowsACode() {
        fun refusal(status: Int, body: String): String {
            toro.enqueue(MockResponse().setResponseCode(status).setBody(body))
            return assertThrows(ApiException::class.java) { runBlocking { endpoint().grant("run-1") } }.message
        }
        assertTrue("impegnato" in refusal(409, """{"error":"browser_busy"}"""))
        assertTrue("TORO_PRIVATE_URL" in refusal(503, """{"error":"private_access_not_configured"}"""))
        assertFalse("brand_new" in refusal(503, """{"error":"brand_new_code"}"""))
        assertTrue(refusal(502, "<html>").isNotBlank())
    }

    @Test
    fun aRefusedCodeOrADroppedLineIsNotAGoodbye() = runBlocking {
        toro.enqueue(MockResponse().setResponseCode(410))
        val refused = endpoint().connect("run-1", LoginGrant.Viewer("used", "https://portale.esempio.test"))
        assertEquals(ViewerEnd.Lost, withTimeout(5_000) { refused.end.await() })
    }

    @Test
    fun theKeyNeverLeavesWithoutPrivateHttps() {
        fun blocked(endpoint: ToroLoginEndpoint) {
            assertThrows(LoginBlockedException::class.java) { runBlocking { endpoint.pending() } }
            assertThrows(LoginBlockedException::class.java) { runBlocking { endpoint.grant("run-1") } }
        }
        blocked(endpoint(server = toro.url("/").newBuilder().scheme("http").build().toString()))
        blocked(endpoint(server = "https://93.184.216.34"))
        blocked(endpoint(server = "https://[2606:2800:220:1::1]"))
        blocked(endpoint(server = ""))
        blocked(endpoint(key = ""))
        val publicName = object : Dns {
            override fun lookup(hostname: String) = listOf(InetAddress.getByName("93.184.216.34"))
        }
        blocked(endpoint(names = publicName))
        assertThrows(LoginBlockedException::class.java) {
            endpoint(server = "http://localhost").connect("run-1", LoginGrant.Viewer("g", "https://portale.esempio.test"))
        }
        val viewer = endpoint(names = publicName).connect("run-1", LoginGrant.Viewer("g", "https://portale.esempio.test"))
        assertEquals(ViewerEnd.Lost, runBlocking { withTimeout(5_000) { viewer.end.await() } })
        assertEquals(0, toro.requestCount)
    }

    @Test
    fun redirectsAreRefusedForCallsAndForThePage() {
        MockWebServer().use { other ->
            other.useHttps(certs.sslSocketFactory(), false)
            val away = MockResponse().setResponseCode(307).setHeader("Location", other.url("/steal"))
            repeat(4) { toro.enqueue(away) }
            assertThrows(LoginBlockedException::class.java) { runBlocking { endpoint().pending() } }
            assertThrows(LoginBlockedException::class.java) { runBlocking { endpoint().grant("run-1") } }
            assertThrows(LoginBlockedException::class.java) { runBlocking { endpoint().cancel("run-1") } }
            val viewer = endpoint().connect("run-1", LoginGrant.Viewer("g", "https://portale.esempio.test"))
            assertEquals(ViewerEnd.Lost, runBlocking { withTimeout(5_000) { viewer.end.await() } })
            assertEquals(4, toro.requestCount)
            assertEquals(0, other.requestCount)
        }
    }

    @Test
    fun privateMeansHomeNetworkOrVpn() {
        fun private(ip: String) = InetAddress.getByName(ip).isPrivate
        listOf("127.0.0.1", "10.0.2.2", "192.168.1.10", "172.16.0.1", "100.64.0.1", "100.127.255.254", "::1", "fd7a:115c:a1e0::1", "fe80::1")
            .forEach { assertTrue(it, private(it)) }
        listOf("8.8.8.8", "100.63.0.1", "100.128.0.1", "172.32.0.1", "2606:4700::1111").forEach { assertFalse(it, private(it)) }
    }

    @Test
    fun theLockScreenSaysNothingAboutTheSite() {
        val item = PhoneNotification.read(
            JSONObject("""{"key":"login:run-1","kind":"login","id":"run-1","ring":true,"title":"Portale","body":"e•••@example.test"}""")
        )
        assertEquals(listOf("login:run-1", "login", "run-1"), listOf(item.key, item.kind, item.id))
        assertTrue(item.ring)
        assertEquals("Accesso richiesto", item.title)
        assertFalse(item.body.contains("example") || item.body.contains("Portale"))
    }

    @Test
    fun splitsWhatTheKeyboardWrites() {
        fun sent(text: String) = ViewerInput.typed(text).map { JSONObject(it.json()).run { optString("text").ifEmpty { getString("key") } } }
        assertEquals(listOf("ciao"), sent("ciao"))
        assertEquals(listOf("a", "Tab", "b", "Enter"), sent("a\tb\u0000\u2028\uD83D\r\n"))
        assertEquals(listOf("x".repeat(64), "x".repeat(6)), sent("x".repeat(70)))
        // A character made of two halves is never cut
        assertEquals(listOf("x".repeat(63), "😀"), sent("x".repeat(63) + "😀"))
        assertFalse(ViewerInput.typed("segreto").single().toString().contains("segreto"))
        assertFalse(LoginGrant.Viewer("segreto", "https://portale.esempio.test").toString().contains("segreto"))
    }

    @Test
    fun findsThePointOfThePageUnderTheFinger() {
        val page = PageLayout(viewWidth = 1000f, viewHeight = 1000f, fullHeight = 1000f, pageWidth = 400f, pageHeight = 800f)
        assertEquals(0.5 to 0.5, page.pointAt(500f, 500f))
        assertEquals(0.0 to 0.0, page.pointAt(250f, 0f))
        assertNull(page.pointAt(200f, 500f)) // beside the page
        assertNull(PageLayout(1000f, 1000f, 1000f, 0f, 0f).pointAt(500f, 500f)) // no picture yet

        // The keyboard takes the lower half: same size, and the tapped field stays in view
        val typing = page.copy(viewHeight = 500f).centeredOn(0.5f, 0.9f)
        assertEquals(page.scale, typing.scale)
        assertEquals(0.5 to 1.0, typing.pointAt(500f, 500f))

        val near = page.zoomed(2f, 500f, 250f)
        near.pointAt(500f, 250f)!!.let { (x, y) -> assertEquals(0.5, x, 1e-4); assertEquals(0.25, y, 1e-4) }
        assertEquals(page.scale, near.zoomed(0.01f, 0f, 0f).scale)
        assertEquals(0f, near.panned(0f, 9_999f).top)
    }
}
