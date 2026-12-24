package it.toro.app

import it.toro.app.core.network.PrivateBlockedException
import it.toro.app.data.RunChecklist
import it.toro.app.feature.automations.ToroAutomationEndpoint
import it.toro.app.feature.automations.WorkflowControl
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

/** Only loopback TLS and disposable credentials. No real accounts, files or sends. */
class AutomationEndpointTest {
    private val held = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
    private val certs = HandshakeCertificates.Builder().heldCertificate(held).addTrustedCertificate(held.certificate).build()
    private val client = OkHttpClient.Builder().sslSocketFactory(certs.sslSocketFactory(), certs.trustManager).build()
    private val server = MockWebServer().apply { useHttps(certs.sslSocketFactory(), false) }
    private val base = server.url("/").toString().trimEnd('/')
    private fun endpoint(url: String = base, token: String = "test-key") =
        ToroAutomationEndpoint(client, { url }, { token }, MutableStateFlow(true))

    @After fun stop() = server.shutdown()

    private fun next(verb: String, path: String) = server.takeRequest(5, TimeUnit.SECONDS)!!.also {
        assertEquals(verb, it.method)
        assertEquals("/api/automations$path", it.path)
        assertEquals("Bearer test-key", it.getHeader("Authorization"))
    }

    private val run = """{"id":"run_1","status":"running","automationId":"auto_1","revision":4,"preview":false}"""
    private val detail = """{"run":$run,"paused":false,"steps":[{"stepId":"s1","action":"email.read","status":"running"}]}"""

    @Test fun listHistoryAndChecklistUseOnlyOwnerHeadersAndKeepRunRevision() = runBlocking {
        server.enqueue(MockResponse().setBody("""[{
            "id":"auto_1","name":"Riepilogo","trigger":{"kind":"mail","account":"private"},
            "parameters":{"prompt":"private"},"enabled":true,"handler":"workflow","revision":5,"mode":"live"
        }]"""))
        val api = endpoint()
        val item = api.automations().single()
        next("GET", "")
        assertEquals("Email in arrivo", item.trigger)
        assertFalse("private" in item.toString())
        assertEquals("Attiva", item.state)
        server.enqueue(MockResponse().setBody("[$run]"))
        val history = api.history(item.id)
        next("GET", "/auto_1/history")
        assertEquals(4, history.single().revision)
        server.enqueue(MockResponse().setBody(detail))
        val snapshot = api.checklist(history.single().id)
        next("GET", "/runs/run_1/checklist")
        assertEquals(history.single(), snapshot.run)
        assertEquals("email.read", snapshot.steps.single().action)
    }

    @Test fun pauseResumeAndCancelUseTheRunRouteAndRefreshTheBareCancelReceipt() = runBlocking {
        val api = endpoint()
        val seen = RunChecklist.read(JSONObject(detail))
        val paused = JSONObject(detail).put("paused", true).apply {
            getJSONObject("run").put("status", "review").put("result", "workflow_paused")
        }
        server.enqueue(MockResponse().setBody(paused.toString()))
        val held = api.control(seen, WorkflowControl.Pause, "")
        assertTrue(held.canResume)
        assertEquals("{}", next("POST", "/runs/run_1/pause").body.readUtf8())
        server.enqueue(MockResponse().setBody(detail))
        val resumed = api.control(held, WorkflowControl.Resume, "")
        assertTrue(resumed.canPause)
        assertEquals("{}", next("POST", "/runs/run_1/resume").body.readUtf8())
        server.enqueue(MockResponse().setBody(detail))
        server.enqueue(MockResponse().setBody(run.replace("running", "cancelled")))
        server.enqueue(MockResponse().setBody(detail.replace("running", "cancelled")))
        assertFalse(api.control(resumed, WorkflowControl.Cancel, "").run.active)
        next("GET", "/runs/run_1/checklist")
        assertEquals("{}", next("POST", "/runs/run_1/cancel").body.readUtf8())
        next("GET", "/runs/run_1/checklist")
        Unit
    }

    @Test fun answersAndApprovalsSendOnlyTheReviewedIdentifiers() = runBlocking {
        val api = endpoint()
        val question = JSONObject(detail).apply {
            getJSONObject("run").put("status", "review")
            put("input", JSONObject("""{"stepId":"s1","id":"winp_1","question":"Quale?"}"""))
        }
        server.enqueue(MockResponse().setBody(detail))
        api.control(RunChecklist.read(question), WorkflowControl.Answer, "A e B")
        val response = JSONObject(next("POST", "/runs/run_1/answer").body.readUtf8())
        assertEquals(setOf("id", "answer"), response.keySet())
        assertEquals("winp_1", response.getString("id"))
        assertEquals("A e B", response.getString("answer"))

        val proposal = JSONObject(detail).apply {
            getJSONObject("run").put("status", "waiting_for_approval")
            put("approval", JSONObject("""{
                "id":"act_1","version":"v1","stepId":"s1","channel":"whatsapp","recipient":"123@demo",
                "attachmentName":"memo.pdf","attachmentSha256":"${"f".repeat(64)}","sizeBytes":33,
                "text":"Contenuto privato","caption":"Nota"
            }"""))
        }
        val seen = RunChecklist.read(proposal)
        for (command in listOf(WorkflowControl.Approve, WorkflowControl.Reject)) {
            server.enqueue(MockResponse().setBody(detail))
            api.control(seen, command, "ignored")
            val sent = JSONObject(next("POST", "/runs/run_1/${command.path}").body.readUtf8())
            assertEquals(setOf("id", "version"), sent.keySet())
            assertEquals("act_1", sent.getString("id"))
            assertEquals("v1", sent.getString("version"))
        }
    }

    @Test fun refusesUnsafeTargetsAndMismatchedReplies() {
        for (bad in listOf("http://localhost", "https://203.0.113.1")) {
            assertThrows(PrivateBlockedException::class.java) { runBlocking { endpoint(bad).automations() } }
        }
        assertThrows(PrivateBlockedException::class.java) { runBlocking { endpoint(token = "").automations() } }
        for (id in listOf("..", "runs", "x/y", "x?token=abc", "%2e%2e")) {
            assertThrows(IOException::class.java) { runBlocking { endpoint().checklist(id) } }
        }
        assertEquals(0, server.requestCount)
        server.enqueue(MockResponse().setResponseCode(307).setHeader("Location", "$base/other"))
        assertThrows(PrivateBlockedException::class.java) { runBlocking { endpoint().automations() } }
        server.enqueue(MockResponse().setBody("[$run]"))
        assertThrows(IOException::class.java) { runBlocking { endpoint().history("auto_2") } }
        server.enqueue(MockResponse().setBody(detail))
        assertThrows(IOException::class.java) { runBlocking { endpoint().checklist("run_2") } }
        assertEquals(3, server.requestCount)
    }

    @Test fun noRetryOfMutationsAndNoSensitiveErrorDetails() {
        val seen = RunChecklist.read(JSONObject(detail))
        for (status in listOf(401, 403, 409, 503)) {
            server.enqueue(MockResponse().setResponseCode(status).setHeader("Retry-After", "0")
                .setBody("""{"error":"PRIVATE"}"""))
            val refusal = assertThrows(ApiException::class.java) {
                runBlocking { endpoint().control(seen, WorkflowControl.Pause, "") }
            }
            assertEquals(status, refusal.status)
            assertFalse("PRIVATE" in refusal.message)
        }
        assertEquals(4, server.requestCount)
    }
}
