package it.toro.app

import it.toro.app.core.network.PrivateBlockedException
import it.toro.app.data.RunAction
import it.toro.app.feature.login.ViewerEnd
import it.toro.app.feature.runs.RunRefusedException
import it.toro.app.feature.runs.ToroRunEndpoint
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import okio.ByteString.Companion.decodeHex
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

/** The real phone adapter over local TLS with a disposable certificate and synthetic records. */
class RunEndpointTest {
    private val held = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
    private val certs = HandshakeCertificates.Builder().heldCertificate(held).addTrustedCertificate(held.certificate).build()
    private val client = OkHttpClient.Builder().sslSocketFactory(certs.sslSocketFactory(), certs.trustManager).build()
    private val toro = MockWebServer().apply { useHttps(certs.sslSocketFactory(), false) }
    private val device = "d332f4e3-7d12-4f4f-95db-ce6d1d6b7594"
    private val base = toro.url("/").toString().trimEnd('/')
    private val prefix = "/api/automations/supervision"
    private fun endpoint(url: String = base) = ToroRunEndpoint(client, { url }, { "fake-key" }, { device }, MutableStateFlow(true))

    @After fun stop() = toro.shutdown()

    private fun next(verb: String, path: String) = toro.takeRequest(5, TimeUnit.SECONDS)!!.also {
        assertEquals(verb, it.method)
        assertEquals(prefix + path, it.path)
        assertEquals("Bearer fake-key", it.getHeader("Authorization"))
        assertEquals(device, it.getHeader("X-Toro-Device"))
    }

    @Test fun readsAndControlsOneRunWithTheRevisionTheOwnerSaw() = runBlocking {
        val api = endpoint()
        toro.enqueue(MockResponse().setBody("""{"id":"run_1","revision":4,"request":"$base/richieste#run_1"}"""))
        val run = api.run("run_1")
        assertEquals("$base/richieste#run_1", run.item.requestUrl)
        next("GET", "/runs/run_1")
        toro.enqueue(MockResponse().setResponseCode(409).setBody("""{
            "error":"changed","message":"private data","run":{"id":"run_1","revision":5}
        }"""))
        val refusal = try {
            api.control("run_1", RunAction.Pause, run.item.revision)
            error("Expected a stale revision")
        } catch (e: RunRefusedException) { e }
        assertEquals(5, refusal.run!!.item.revision)
        assertFalse("private data" in refusal.message)
        val sent = JSONObject(next("POST", "/runs/run_1/control").body.readUtf8())
        assertEquals("pause", sent.getString("action"))
        assertEquals(4, sent.getInt("revision"))
    }

    @Test fun getsARevisionBoundGrantThenOpensThePrivateSocketWithHeadersOnly() = runBlocking {
        val api = endpoint()
        val jpeg = "ffd8ff01".decodeHex()
        for (drive in listOf(false, true)) {
            toro.enqueue(MockResponse().setBody("""{"grant":"secret","origin":"https://demo.test"}"""))
            val grant = api.view("run_1", drive, 7)
            val sent = JSONObject(next("POST", "/runs/run_1/view").body.readUtf8())
            assertEquals(if (drive) "control" else "watch", sent.getString("mode"))
            assertEquals(7, sent.getInt("revision"))
            var peer: WebSocket? = null
            toro.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    peer = webSocket
                    webSocket.send(jpeg)
                }
            }))
            val page = api.connect("run_1", grant)
            val handshake = next("GET", "/viewer")
            assertEquals("secret", handshake.getHeader("X-Toro-Grant"))
            assertEquals("run_1", handshake.getHeader("X-Toro-Run"))
            assertEquals(jpeg, withTimeout(5_000) { page.frames.filterNotNull().first() })
            peer!!.close(4008, "sensitive_page")
            assertEquals(ViewerEnd.Sensitive, withTimeout(5_000) { page.end.await() })
        }
    }

    @Test fun desktopLinkOnlyContainsTheConfiguredOriginAndRunId() {
        assertEquals("$base/#/runs/run_1", endpoint().dashboardUrl("run_1"))
        val configured = base.replace("https://", "https://user:password@") + "/other?token=private#hidden"
        assertEquals("$base/#/runs/run_1", endpoint(configured).dashboardUrl("run_1"))
        assertNull(endpoint().dashboardUrl("run_1/other"))
        assertNull(endpoint().dashboardUrl("run_1?token=private"))
        assertThrows(PrivateBlockedException::class.java) { endpoint("http://localhost").dashboardUrl("run_1") }
        assertEquals(0, toro.requestCount)
    }

    @Test fun onlyLinksToRequestsOnTheConfiguredToroForTheSameRun() = runBlocking {
        for (bad in listOf("https://elsewhere.test/richieste#run_1", "$base/richieste?secret=1#run_1", "$base/richieste#run_2")) {
            toro.enqueue(MockResponse().setBody("""{"id":"run_1","revision":1,"request":"$bad"}"""))
            assertNull(endpoint().run("run_1").item.requestUrl)
        }
    }

    @Test fun blocksAnUnsafeServerARedirectAndAnAnswerForAnotherRun() {
        for (address in listOf("http://localhost", "https://203.0.113.1")) {
            assertThrows(PrivateBlockedException::class.java) { runBlocking { endpoint(address).view("run_1", false, 1) } }
        }
        assertEquals(0, toro.requestCount)
        toro.enqueue(MockResponse().setResponseCode(307).setHeader("Location", "$base/other"))
        assertThrows(PrivateBlockedException::class.java) { runBlocking { endpoint().run("run_1") } }
        assertEquals(1, toro.requestCount)
        toro.enqueue(MockResponse().setBody("""{"id":"run_2","revision":1}"""))
        assertThrows(IOException::class.java) { runBlocking { endpoint().run("run_1") } }
    }
}
