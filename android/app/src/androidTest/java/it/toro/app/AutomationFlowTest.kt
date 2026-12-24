package it.toro.app

import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import it.toro.app.core.theme.ToroTheme
import it.toro.app.data.*
import it.toro.app.feature.automations.*
import it.toro.app.feature.today.DecisionDetailSheet
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

/** Compose only. No account, external service, push registration or browser. */
class AutomationFlowTest {
    @get:Rule val compose = createComposeRule()

    private val item = AutomationItem("auto_1", "Riepilogo", 4, "workflow", "Manuale", true, false, false, null)
    private val run = AutomationRun("run_1", item.id, 3, "review", null, "2026-12-24T08:00:00Z", "", false)
    private val question = WorkflowInput("q1", "choose", "Quale casella?", listOf("Casa", "Ufficio"))
    private val checklist = RunChecklist(
        run,
        listOf(
            ChecklistStep("sort", "ai.classify", "Ordina", "succeeded", true, 250, "4 email", null),
            ChecklistStep("choose", "control.ask_owner", "Scegli", "waiting_for_input", false, null, null, null),
        ),
        question, null, false,
    )

    @Test fun listToChecklistSelectsAnAnswerExplicitlyAndResetsItForTheNextQuestion() {
        var state by mutableStateOf(AutomationsState(open = true, items = listOf(item)))
        val answers = mutableListOf<String>()
        compose.setContent {
            ToroTheme {
                AutomationsScreen(
                    state, true, RunsSnapshot(), {}, {},
                    onSelect = { state = state.copy(selected = it, history = listOf(run)) },
                    onChecklist = { state = state.copy(runId = it, checklist = checklist) },
                    onSupervise = { fail("Unexpected browser") }, onLogin = {},
                    onAct = { seen, action, answer ->
                        assertEquals(checklist, seen)
                        assertEquals(WorkflowControl.Answer, action)
                        answers.add(answer)
                    },
                )
            }
        }
        compose.onNodeWithTag("automation-auto_1").performClick()
        compose.onNodeWithTag("automationRun-run_1").performClick()
        compose.onNodeWithTag("workflowProgress").assertTextEquals("1 di 2 passaggi conclusi")
        compose.onNodeWithText("Quale casella?").assertExists()
        compose.onNodeWithTag("workflowSubmit").assertIsNotEnabled()
        compose.onNodeWithText("Casa").performClick()
        compose.runOnIdle { assertTrue(answers.isEmpty()) }
        compose.onNodeWithTag("workflowSubmit").performScrollTo().performClick()
        compose.runOnIdle {
            assertEquals(listOf("Casa"), answers)
            state = state.copy(checklist = checklist.copy(input = question.copy(id = "q2", options = emptyList())))
        }
        compose.onNodeWithTag("workflowSubmit").assertIsNotEnabled()
        compose.onNodeWithTag("workflowAnswer").performTextInput("Nuova risposta")
        compose.onNodeWithTag("workflowSubmit").assertIsEnabled()
        compose.onNodeWithTag("automationsList").performScrollToNode(hasTestTag("workflowStep-sort"))
        compose.onNodeWithText("AI").assertExists()
        compose.onNodeWithText("Completato · 250 ms").assertExists()
    }

    @Test fun exactReviewIsReadOnlyAndOfflineOrInFlightCannotAct() {
        val digest = "f".repeat(64)
        val file = DecisionAttachment("verbale.pdf", 1259, digest, "application/pdf")
        val approval = WorkflowApproval("a1", "v1", "choose", "whatsapp", "123@demo", "Testo", "Nota", file, "Preview")
        val pending = checklist.copy(run = run.copy(status = "waiting_for_approval"), input = null, approval = approval)
        var state by mutableStateOf(AutomationsState(open = true, runId = run.id, checklist = pending))
        var live by mutableStateOf(false)
        val sent = mutableListOf<WorkflowControl>()
        compose.setContent {
            ToroTheme {
                AutomationsScreen(state, live, RunsSnapshot(), {}, {}, {}, {}, {}, {}) { seen, action, _ ->
                    assertEquals(approval, seen.approval)
                    sent.add(action)
                    state = state.copy(sending = action)
                }
            }
        }
        for (text in listOf("123@demo", "Testo", "Nota", "verbale.pdf", "application/pdf · 1259 byte", digest)) {
            compose.onNodeWithText(text).assertExists()
        }
        compose.onNodeWithTag("workflowApprove").assertIsNotEnabled()
        compose.onNodeWithTag("workflowReject").assertIsNotEnabled()
        compose.runOnIdle { live = true }
        compose.onNodeWithTag("workflowApprove").performScrollTo().performClick()
        compose.onNodeWithTag("workflowApprove").assertIsNotEnabled()
        compose.onNodeWithTag("workflowReject").assertIsNotEnabled()
        compose.runOnIdle { assertEquals(listOf(WorkflowControl.Approve), sent) }
    }

    @Test fun lockedProposalHasNoEditorAndSendsNoReplacementText() {
        val digest = "a".repeat(64)
        val locked = DecisionItem.read(JSONObject("""{
          "locked":true,"id":"act_1","status":"pending","version":"v1","actionType":"send_whatsapp_message",
          "recipient":"123@demo","channel":"whatsapp","text":"Didascalia esatta","previewText":"Preview",
          "attachments":[{"filename":"report.pdf","sha256":"$digest","contentType":"application/pdf","sizeBytes":71}]
        }"""))
        var confirmed = false
        compose.setContent {
            ToroTheme {
                DecisionDetailSheet(locked, false, {}, { _, _, _ -> fail() }, {}, {},
                    { text, _, _ -> assertNull(text); confirmed = true }, {}, {}, {}, {})
            }
        }
        compose.onNodeWithTag("decisionTextInput").assertDoesNotExist()
        compose.onNodeWithText("Didascalia esatta").assertExists()
        compose.onNodeWithText(digest).assertExists()
        compose.onNodeWithTag("decisionApproveButton").performClick()
        compose.runOnIdle { assertTrue(confirmed) }
    }
}
