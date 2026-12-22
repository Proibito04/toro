package it.toro.app

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.LinkAnnotation
import it.toro.app.data.EmailDetail
import it.toro.app.data.EmailItem
import it.toro.app.data.EmailPage
import it.toro.app.feature.email.EmailUiState
import it.toro.app.feature.email.OpenEmail
import it.toro.app.feature.email.emailSection
import it.toro.app.feature.email.emailText
import it.toro.app.feature.email.emailTime
import it.toro.app.feature.email.initials
import it.toro.app.feature.email.shortLink
import it.toro.app.feature.email.who
import it.toro.app.feature.email.withRead
import it.toro.app.feature.today.isLongMessage
import java.time.LocalDate
import java.time.ZoneId
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class EmailScreensTest {
    private fun row(id: String, isRead: Boolean = false) = JSONObject()
        .put("id", id).put("accountSlug", "home").put("subject", "").put("sentAt", "2026-12-22T09:30:00.000Z")
        .put("isRead", isRead).put("fromName", "Ada Rossi").put("fromAddress", "ada@friends.test").put("to", "me@example.test")

    @Test
    fun readsTheListAndTheOpenEmail() {
        val page = EmailPage.read(JSONObject().put("unread", 3).put("hasMore", true).put("messages", JSONArray().put(row("a").put("hasDraft", true))))
        assertEquals(3, page.unread)
        assertTrue(page.hasMore && page.messages.single().hasDraft)
        assertEquals("(Senza oggetto)", page.messages.single().subject)

        val detail = EmailDetail.read(
            row("a").put("body", "Ciao").put("quoted", "").put("canReply", true).put("draftActionId", "action_1")
                .put("answeredAt", JSONObject.NULL).put("context", JSONObject.NULL)
                .put("history", JSONArray().put(JSONObject().put("id", "b").put("subject", "Prima").put("sentAt", "").put("outgoing", true)))
        )
        assertEquals("action_1", detail.draftActionId)
        assertNull(detail.context)
        assertNull(detail.answeredAt)
        assertTrue(detail.history.single().outgoing)
    }

    @Test
    fun namesTheSenderAlsoInTheBriefing() {
        // The briefing sends only the raw sender
        val mail = EmailItem.read(JSONObject().put("fromAddr", "Ada Rossi <ada@friends.test>").put("priority", true))
        assertEquals("Ada Rossi", mail.who)
        assertTrue(mail.priority)
        assertEquals("A: me@example.test", EmailItem.read(row("a").put("outgoing", true)).who)
        assertEquals(listOf("AR", "AR", "A", "?"), listOf("Ada Rossi", "Ada de' Rossi", "ada.rossi@friends.test", "…").map(::initials))
    }

    @Test
    fun openingAnEmailMarksItInTheListAndCountsOnce() {
        val mails = listOf(EmailItem.read(row("a")), EmailItem.read(row("b", isRead = true)))
        val before = EmailUiState(messages = mails, unread = 1, unreadOnly = true, open = OpenEmail(mails[0]))
        val after = before.withRead("a", true)
        assertEquals(0, after.unread)
        assertTrue(after.messages[0].isRead && after.open!!.item.isRead)
        assertEquals(2, after.messages.size) // still there under "Non lette" when he goes back
        assertSame(after, after.withRead("a", true))
        assertSame(after, after.withRead("elsewhere", true))
        assertEquals(1, after.withRead("a", false).unread)
        assertFalse(after.withRead("a", false).messages[0].isRead)
    }

    @Test
    fun linksShowTheRealSiteAndOpenTheWholeAddress() {
        val tracking = "https://click.shop.test/track/" + "a1".repeat(60)
        assertEquals("click.shop.test/…", shortLink(tracking))
        assertEquals("x.test/orders", shortLink("https://www.x.test/orders/"))
        assertEquals("evil.test/…", shortLink("https://bank.test@evil.test/" + "a".repeat(50)))
        assertEquals("evil.test:8080/…", shortLink("https://bank.test@evil.test:8080?" + "a".repeat(50)))

        val text = emailText("Apri $tracking. Oppure (https://x.test/a).", Color.Black)
        assertEquals("Apri click.shop.test/…. Oppure (x.test/a).", text.text)
        assertEquals(
            listOf(tracking, "https://x.test/a"),
            text.getLinkAnnotations(0, text.length).map { (it.item as LinkAnnotation.Url).url },
        )
        assertEquals("Niente link", emailText("Niente link", Color.Black).text)
    }

    @Test
    fun foldsOnlyLongMessagesAboveADraft() {
        assertFalse(isLongMessage("Ehi! Sei libero per pranzo giovedì verso l'una?"))
        assertTrue(isLongMessage("Re: Offerta\n\nCiao,\n\nconfermi?\n\nA presto,\nChiara"))
        assertTrue(isLongMessage("parola ".repeat(60)))
    }

    @Test
    fun groupsByDayInLocalTime() {
        val rome = ZoneId.of("Europe/Rome")
        val today = LocalDate.of(2026, 12, 22)
        fun both(iso: String) = emailSection(iso, today, rome) to emailTime(iso, today, rome)
        assertEquals("Oggi" to "00:30", both("2026-12-21T23:30:00.000Z"))
        assertEquals("Ieri" to "23:30", both("2026-12-21T22:30:00.000Z"))
        assertEquals("Ultimi 7 giorni" to "mer 16", both("2026-12-16T10:00:00.000Z"))
        assertEquals("Meno recenti" to "15 dic", both("2026-12-15T10:00:00.000Z"))
        assertEquals("Meno recenti" to "3 gen 2025", both("2025-01-03T10:00:00.000Z"))
        assertEquals("Meno recenti" to "", both("mai"))
    }
}
