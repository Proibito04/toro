package it.toro.app

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.Density
import java.io.IOException
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CompletableDeferred
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

class ChatFlowTest {
    @get:Rule val compose = createComposeRule()

    private class Endpoint : ChatEndpoint {
        val records = ConcurrentHashMap<String, String>()
        val submissions = AtomicInteger()
        val accepted = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        @Volatile var history = """{"messages":[]}"""
        @Volatile var offline = false
        override suspend fun get(path: String): String = when {
            offline -> throw IOException()
            path.startsWith("/api/mobile/chat/requests/") -> """{"status":"completed"}"""
            path.contains("projectSlug=alba") -> """{"messages":[]}"""
            else -> history
        }

        override suspend fun post(path: String, body: JSONObject): String {
            check(path == "/api/chat")
            submissions.incrementAndGet()
            accepted.complete(Unit)
            release.await()
            history = """{"messages":[{"id":"a","content":"Ricevuto","role":"assistant"}]}"""
            throw IOException("Risposta HTTP persa")
        }

        override suspend fun read(key: String) = records[key]
        override suspend fun write(key: String, value: String) { records[key] = value }
    }

    private val endpoint = Endpoint()
    private lateinit var model: ChatViewModel

    private fun showChat() {
        compose.setContent {
            val projects = remember { listOf(JSONObject().put("slug", "alba")) }
            model = remember { ChatViewModel(endpoint) }
            ChatPage(model, projects, onChanged = {}, onDecisions = {})
        }
        compose.waitUntil(5_000) { model.selected.value.state.value.isReady }
    }

    @Test fun changingProjectKeepsDraftAndRestoresItAfterModelRecreation() {
        showChat()
        compose.onNodeWithTag("chatComposer").performTextInput("Bozza generale")
        compose.onNodeWithText("Toro · Generale").performClick()
        compose.onNodeWithText("Progetto · alba").performClick()
        compose.waitUntil(5_000) {
            model.selected.value.projectSlug == "alba" && model.selected.value.state.value.isReady
        }
        assertTrue(model.selected.value.state.value.draft.text.isEmpty())
        compose.onNodeWithTag("chatComposer").performTextInput("Bozza di Alba")
        compose.waitUntil(5_000) {
            endpoint.records.values.any { it.contains("Bozza generale") } &&
                endpoint.records.values.any { it.contains("Bozza di Alba") }
        }
        val fresh = compose.runOnIdle { ChatViewModel(endpoint) }
        compose.waitUntil(5_000) { fresh.selected.value.state.value.isReady }
        assertEquals("Bozza generale", fresh.selected.value.state.value.draft.text)
        compose.runOnIdle { fresh.select("alba") }
        compose.waitUntil(5_000) { fresh.selected.value.state.value.isReady }
        assertEquals("Bozza di Alba", fresh.selected.value.state.value.draft.text)
    }

    @Test fun lostResponseAndDoubleTapNeverRepeatTheTurnOrPolluteAnotherProject() {
        showChat()
        compose.onNodeWithTag("chatComposer").performTextInput("Quando scade?")
        val first = model.selected.value
        compose.runOnIdle { first.send(); first.send() }
        compose.waitUntil(5_000) { endpoint.accepted.isCompleted }
        compose.runOnIdle { model.select("alba") }
        endpoint.release.complete(Unit)
        compose.waitUntil(5_000) {
            first.state.value.pending == null && first.state.value.window.messages.firstOrNull()?.id == "a"
        }
        assertTrue(model.selected.value.state.value.window.messages.isEmpty())
        assertEquals(1, endpoint.submissions.get())
    }

    @Test fun cachedReadingPositionSurvivesReopeningOfflineAndNewMessages() {
        val rows = (1..40).map {
            ChatMessage("id$it", false, "Messaggio $it", emptyList(), "2026-02-01T10:00:00Z", "")
        }
        endpoint.records["chat-general-position"] = """{"id":"id10","offset":0}"""
        endpoint.records["chat-general-history"] = ChatWindow(rows.reversed()).json().toString()
        endpoint.offline = true
        showChat()
        compose.onNodeWithText("Messaggio 10").assertIsDisplayed()
        val updated = rows + ChatMessage("id41", false, "Risposta nuova", emptyList(), "", "")
        endpoint.history = ChatWindow(updated.reversed()).json().toString()
        endpoint.offline = false
        compose.runOnIdle { model.refresh() }
        compose.waitUntil(5_000) { model.selected.value.state.value.window.messages.size == 41 }
        compose.onNodeWithText("Messaggio 10").assertIsDisplayed()
        compose.onNodeWithText("Risposta nuova").assertDoesNotExist()
    }

    @Test fun sharePreservesTheTextAndUriWithoutPosting() {
        val uri = Uri.parse("content://example.org/foglio")
        val intent = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "Controlla")
            .putExtra(Intent.EXTRA_STREAM, uri).setType("application/pdf")
        assertEquals(SharedInput("Controlla", listOf(uri)), readToroShare(intent))
        assertEquals(0, endpoint.submissions.get())
    }

    @Test fun reminderSupportsDarkThemeLargeTextAndAccessibleCompletion() {
        var calls = 0
        val now = Instant.parse("2026-02-01T10:00:00Z")
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.5f)) {
                MaterialTheme(colorScheme = darkColorScheme()) {
                    Box(Modifier.fillMaxSize()) {
                        ReminderItem(
                            Reminder("r1", "Rivedere la bozza", dueAt = now), now,
                            ReminderGroup.Today, false, open = {}, toggle = { calls++ }, snooze = {}
                        )
                    }
                }
            }
        }
        compose.onNodeWithText("Rivedere la bozza").assertIsDisplayed()
        compose.onNodeWithContentDescription("Completa Rivedere la bozza").performClick()
        compose.runOnIdle { assertEquals(1, calls) }
    }
}
