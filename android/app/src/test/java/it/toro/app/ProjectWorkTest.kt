package it.toro.app

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import it.toro.app.core.theme.BoscoOutline
import it.toro.app.core.theme.BoscoRaised
import it.toro.app.core.theme.Carta
import it.toro.app.core.theme.CartaOutline
import it.toro.app.data.*
import it.toro.app.feature.projects.ProjectsUiState
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ProjectWorkTest {
    private fun thread(id: String, status: String, at: String, waiting: Boolean = false, slug: String? = "toro", provider: String = "claude") =
        T3ThreadSummary(id, "Titolo $id", slug, slug, status, waiting, provider, "model", at)

    private fun session(id: String, status: String, at: String, slug: String = "toro") = CodexSessionSummary(
        id = id, projectSlug = slug, title = "Titolo $id", status = status, sandboxMode = "", codexThreadId = null, cwd = "",
        worktreePath = null, lastPrompt = "", lastResponse = "", updatedAt = at,
    )

    @Test
    fun workThatNeedsAnAnswerComesFirstThenRunningThenNewest() {
        val items = workItems(
            listOf(
                thread("done", "completed", "2026-12-23T10:00:00Z"),
                thread("asks", "running", "2026-12-20T10:00:00Z", waiting = true),
            ),
            listOf(
                session("old", "idle", "2026-12-01T10:00:00Z"),
                session("runs", "running", "2026-12-22T10:00:00Z"),
            ),
        )
        assertEquals(listOf("asks", "runs", "done", "old"), items.map { it.id })
        assertEquals(listOf(true, true, false, false), items.map { it.phase.isOpen })
    }

    @Test
    fun labelsSayWhoWorksAndNeverCallAnIdleCodexSessionCompleted() {
        val (t3, codex) = workItems(
            listOf(thread("a", "completed", "2026-12-23T10:00:00Z", provider = "claudeAgent")),
            listOf(session("b", "idle", "2026-12-22T10:00:00Z", slug = "host")),
        )
        assertEquals("T3 · Claude", t3.agent)
        assertEquals("Completato", t3.statusLabel)
        assertEquals("Codex", codex.agent)
        assertEquals("Inattivo", codex.statusLabel)
        assertEquals(WorkPhase.Idle, codex.phase)
        assertNull(codex.projectSlug)
        assertEquals("Server", codex.projectLabel)
        assertEquals("T3 · Codex", t3AgentLabel("codex"))
        assertEquals("T3", t3AgentLabel(""))
    }

    @Test
    fun everyT3StatusHasItsPhaseAndAnItalianLabel() {
        val phases = mapOf(
            "idle" to WorkPhase.Idle, "preparing" to WorkPhase.Active, "queued" to WorkPhase.Active,
            "starting" to WorkPhase.Active, "running" to WorkPhase.Active, "waiting" to WorkPhase.NeedsAnswer,
            "completed" to WorkPhase.Done, "interrupted" to WorkPhase.Stopped, "failed" to WorkPhase.Failed,
            "cancelled" to WorkPhase.Stopped, "rolled_back" to WorkPhase.Stopped,
        )
        phases.forEach { (status, phase) ->
            assertEquals(status, phase, t3Phase(status, false))
            assertNotEquals(status, t3StatusLabel(status, false))
        }
        assertEquals(WorkPhase.NeedsAnswer, t3Phase("running", true))
        assertEquals("Aspetta una risposta", t3StatusLabel("running", true))
    }

    @Test
    fun aProjectShowsOnlyItsOwnWork() {
        val state = ProjectsUiState(
            selectedProjectSlug = "toro",
            t3Threads = listOf(thread("mine", "running", "2026-12-23T10:00:00Z"), thread("other", "running", "2026-12-23T11:00:00Z", slug = "aurora")),
            sessions = listOf(session("s1", "idle", "2026-12-22T10:00:00Z"), session("s2", "idle", "2026-12-22T11:00:00Z", slug = "host")),
        )
        assertEquals(listOf("mine", "s1"), state.projectWork("toro").map { it.id })
        // Once read, the project's own list wins, also when it is empty
        assertEquals(listOf("s1"), state.copy(projectThreads = emptyList()).projectWork("toro").map { it.id })
        assertEquals(listOf("other"), state.copy(projectThreads = emptyList()).projectWork("aurora").map { it.id })
    }

    @Test
    fun threadDetailAndQuestionsAreReadFromTorosApi() {
        val detail = T3ThreadDetail.read(
            JSONObject(
                """{"threadId":"t1","title":"Login","projectSlug":null,"projectName":"Solo T3","status":"waiting","waitingForInput":true,
                "provider":"codex","model":"m","updatedAt":"2026-12-23T10:00:00Z","branch":"fix/login","worktreePath":null,"earlierPosition":3,
                "messages":[{"position":4,"from":"user","text":"Correggi","truncated":false,"at":""},{"position":5,"from":"agent","text":"Quale?","truncated":true,"at":""}]}"""
            )
        )
        assertNull(detail.thread.projectSlug)
        assertEquals("Solo T3", detail.thread.projectName)
        assertTrue(detail.hasEarlier)
        assertEquals(listOf(true, false), detail.messages.map { it.isMine })

        val request = T3QuestionRequest.read(
            JSONObject("""{"requestId":"q1","questions":[{"id":"db","question":"Quale database?","options":[{"label":"SQLite"},"Postgres"]},{"id":"why","prompt":"Perché?"}]}""")
        )
        assertEquals(listOf("SQLite", "Postgres"), request.questions[0].options)
        assertEquals("Perché?", request.questions[1].text)
        assertTrue(request.questions[1].options.isEmpty())
    }

    @Test
    fun bordersOfControlsStandOutInBothThemes() {
        assertTrue(contrast(CartaOutline, Carta) >= 3f)
        assertTrue(contrast(BoscoOutline, BoscoRaised) >= 3f)
    }

    private fun contrast(a: Color, b: Color): Float {
        val (light, dark) = listOf(a.luminance(), b.luminance()).sortedDescending()
        return (light + 0.05f) / (dark + 0.05f)
    }
}
