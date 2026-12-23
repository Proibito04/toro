package it.toro.app

import android.graphics.Bitmap
import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import it.toro.app.core.theme.ToroTheme
import it.toro.app.data.JobsSnapshot
import it.toro.app.data.RunAction
import it.toro.app.data.RunDetail
import it.toro.app.feature.runs.PageStage
import it.toro.app.feature.runs.RunContent
import it.toro.app.feature.runs.RunPage
import it.toro.app.feature.runs.RunUiState
import it.toro.app.feature.today.JobsSheet
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

/** Only synthetic snapshots. No server, job, sign-in or notification registration. */
class RunFlowTest {
    @get:Rule val compose = createComposeRule()

    private val source = """{
        "id":"run_demo","goal":"Richiesta di prova","browser":true,"revision":3,"state":"running",
        "stateLabel":"In corso","health":{"worker":"ok","browser":"connected"},
        "allowed":["watch","pause","cancel"],"control":{"state":"toro"},
        "timeline":[{"ref":"E10","actorLabel":"Toro","text":"Pagina aperta","at":"2026-01-02T10:00:00Z"}]
    }"""
    private val run = RunDetail.read(JSONObject(source))

    @Test fun browserListOpensOneDetailWithoutAutomaticallyStartingTheViewer() {
        val jobs = JobsSnapshot.read(JSONObject("""{
          "active":[{"id":"run_demo","title":"Duplicato"}],
          "runs":{"active":[$source],"history":[{"id":"run_old","browser":true,"goal":"Conclusa"}]}
        }"""))
        var selected by mutableStateOf<String?>(null)
        val actions = mutableListOf<RunAction>()
        compose.setContent {
            ToroTheme {
                if (selected == null) {
                    JobsSheet(jobs, false, {}, {}, {}, {}, { selected = it })
                } else {
                    RunContent(RunUiState(runId = selected, run = run), null, {}, { actions.add(it) }, {}, {}, {}, {}, {}, {})
                }
            }
        }
        compose.onNodeWithTag("run-card-run_demo").assertIsDisplayed()
        compose.onNodeWithText("Duplicato").assertDoesNotExist()
        compose.onNodeWithTag("run-card-run_demo").performClick()
        compose.onNodeWithTag("runState").assertTextEquals("In corso")
        compose.onNodeWithTag("loginViewer").assertDoesNotExist()
        compose.onNodeWithTag("run-takeover").assertDoesNotExist()
        compose.onNodeWithTag("runTimeline").performScrollTo().performClick()
        compose.onNodeWithText("Pagina aperta").assertExists()
        compose.runOnIdle { assertEquals("run_demo", selected); assertTrue(actions.isEmpty()) }
        compose.onNodeWithTag("run-watch").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(listOf(RunAction.Watch), actions) }
    }

    @Test fun watchHasNoKeyboardAndThePhoneCannotActOnAnOfflineSnapshot() {
        val page = RunPage(false, PageStage.Live, "https://demo.test")
        val picture = Bitmap.createBitmap(200, 300, Bitmap.Config.ARGB_8888)
        var state by mutableStateOf(RunUiState(runId = run.item.id, run = run, page = page))
        var sent = 0
        compose.setContent {
            ToroTheme {
                RunContent(state, picture, {}, {}, {}, { sent++ }, {}, {}, {}, {})
            }
        }
        compose.onNodeWithText("Solo visione").assertExists()
        compose.onNodeWithTag("loginKeyboard").assertDoesNotExist()
        compose.onNodeWithTag("loginViewer").performTouchInput { click(center) }
        compose.runOnIdle {
            assertEquals(0, sent)
            state = state.copy(page = null, isOffline = true)
        }
        compose.onNodeWithTag("runOffline").assertExists()
        compose.onNodeWithTag("run-pause").assertIsNotEnabled()
        compose.onNodeWithTag("run-cancel").assertIsNotEnabled()
    }
}
