package it.toro.app

import java.time.Instant
import java.time.ZoneId
import org.junit.Assert.*
import org.junit.Test

class ChatAndReminderStateTest {
    private fun message(id: String) = ChatMessage(id, false, "Risposta", emptyList(), "2026-03-20T08:30:00Z", "")

    @Test fun overlappingHistoryPagesKeepStableOrderAndNoDuplicates() {
        val recent = ChatWindow(listOf("4", "3", "2").map(::message), "2")
        val older = ChatWindow(listOf("2", "1").map(::message), "1")
        val expanded = recent.extend(older)
        assertEquals(listOf("4", "3", "2", "1"), expanded.messages.map { it.id })
        val refreshed = expanded.refresh(ChatWindow(listOf("5", "4", "3").map(::message), "3"))
        assertEquals(listOf("5", "4", "3", "2", "1"), refreshed.messages.map { it.id })
        assertEquals("1", refreshed.nextBefore)
        assertEquals(ChatWindow(), refreshed.refresh(ChatWindow()))
    }

    @Test fun generalChatCannotCollideWithProjectNamedGeneral() {
        val project = localKey("chat", "general")
        assertNotEquals(localKey("chat", null), project)
        assertNotEquals(localKey("chat", "General"), project)
        assertNotEquals(localKey("reminders", "general"), project)
    }

    @Test fun pendingOrImportingChatPreventsSecondSend() {
        val draft = ChatDraft("Come procede?")
        val state = ChatState(isReady = true, draft = draft)
        assertTrue(state.canSend)
        assertFalse(state.copy(pending = draft).canSend)
        assertFalse(state.copy(isWorking = true).canSend)
        assertFalse(state.copy(isImporting = true).canSend)
        assertFalse(state.copy(isBusy = true).canSend)
        assertFalse(state.copy(draft = ChatDraft("  ")).canSend)
        assertTrue(state.copy(draft = ChatDraft(files = listOf(ChatFile("key", "x", "text/plain", 5)))).canSend)
    }

    @Test fun categoriesKeepTheFirstSpellingAndRemoveDuplicates() {
        assertEquals(listOf("PoliTO", "Casa e auto"), parseCategories(" #PoliTO, #polito, Casa e auto, ,"))
        val labels = listOf("Casa, ufficio", "Scuola\\corsi", "Università")
        assertEquals(labels, parseCategories(displayCategories(labels)))
    }

    @Test fun answersPreserveCodeAndNeverRenderUntrustedHtml() {
        val source = "## Bozza\n- **Approvare**\n```txt\n**non modificare**\n```\n<a>Test</a>"
        assertEquals("Bozza\n• Approvare\n**non modificare**\n<a>Test</a>", renderChatText(source).text)
    }

    @Test fun relativeDueDatesUseCalendarDaysAcrossDst() {
        val rome = ZoneId.of("Europe/Rome")
        val now = Instant.parse("2026-03-28T22:30:00Z")
        val due = Instant.parse("2026-03-29T20:00:00Z")
        val item = Reminder(id = "r", title = "Casa", dueAt = due)
        assertEquals(ReminderGroup.Tomorrow, item.group(now, rome))
        assertEquals("Domani · 22:00", formatReminderDue(due, now, rome))
        assertEquals(ReminderGroup.Overdue, item.group(due.plusSeconds(5), rome))
        assertEquals(ReminderGroup.Done, item.copy(status = "done").group(now, rome))
        assertEquals(ReminderGroup.Undated, item.copy(dueAt = null).group(now, rome))
    }
}
