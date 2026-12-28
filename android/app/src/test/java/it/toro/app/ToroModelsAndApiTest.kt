package it.toro.app

import it.toro.app.core.chatgpt.ChatgptLink
import it.toro.app.data.*
import it.toro.app.feature.today.TodayUiState
import it.toro.app.widget.ToroRemindersWidget
import java.time.Instant
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ToroModelsAndApiTest {
    @Test
    fun normalizeServerUrlHandlesPlainHostsAndTrailingSlashes() {
        assertEquals("http://192.168.1.5:3456", ToroApi.normalizeServerUrl("192.168.1.5:3456/"))
        assertEquals("https://toro.tailnet.ts.net", ToroApi.normalizeServerUrl("  https://toro.tailnet.ts.net///  "))
        assertEquals("", ToroApi.normalizeServerUrl("   "))
    }

    @Test
    fun decisionItemParsesCodexProposalAndHandoffIds() {
        val raw = JSONObject(
            """
            {
              "id": "act_1",
              "version": "ver_abc",
              "actionType": "start_codex_session",
              "status": "executed",
              "createdAt": "2026-12-21T09:00:00Z",
              "expiresAt": "2026-12-21T11:00:00Z",
              "projectSlug": "toro-core",
              "channel": "whatsapp",
              "sender": "Ada",
              "chatTitle": "Studio Dev",
              "summary": "Loop OAuth iOS",
              "reason": "Blocca rilascio",
              "originalMessage": "Controlli il login?",
              "priority": "urgent",
              "previewText": "Fix OAuth",
              "text": "Diagnose auth.ts",
              "canRestyle": false,
              "attachments": [{"filename": "trace.log", "sizeBytes": 1240}],
              "sessionId": "cdx_99",
              "ackActionId": "act_ack",
              "replyActionId": "act_reply"
            }
            """.trimIndent()
        )
        val item = DecisionItem.read(raw)
        assertTrue(item.isCodex)
        assertTrue(item.isUrgent)
        assertFalse(item.isPending)
        assertEquals("toro-core", item.projectSlug)
        assertEquals("cdx_99", item.sessionId)
        assertEquals("act_ack", item.ackActionId)
        assertEquals("act_reply", item.replyActionId)
        assertEquals(1, item.attachments.size)
        assertEquals("trace.log", item.attachments[0].filename)
        assertEquals(1240L, item.attachments[0].sizeBytes)
    }

    private fun decision(type: String, vararg fields: Pair<String, Any>) = DecisionItem.read(
        fields.fold(JSONObject().put("id", "act_1").put("version", "v").put("actionType", type).put("status", "pending")) { o, (key, value) ->
            o.put(key, value)
        }
    )

    @Test
    fun proposedReminderShowsThatItRepeatsBeforeHeApproves() {
        // The same text as in tests/decisions.test.ts
        val preview = "🔁 Ogni mese\nAffitto\nBonifico"
        val plain = decision("create_reminder", "text" to "Affitto", "previewText" to preview)
        assertEquals(preview, plain.reminderPreview)
        assertEquals(preview, plain.cardSnippet)
        assertNull(plain.cardReminder)
        // The field that he edits and sends holds only the title
        assertTrue(plain.isEditableText)
        assertEquals("Affitto", plain.text)

        val fromChat = decision(
            "create_reminder", "text" to "Affitto", "previewText" to preview, "originalMessage" to "Ricordati l'affitto", "sender" to "Ada",
        )
        assertEquals("Ricordati l'affitto", fromChat.cardSnippet)
        assertEquals(preview, fromChat.cardReminder)
        assertEquals(preview, fromChat.reminderPreview)
    }

    @Test
    fun otherProposalsKeepTheirTexts() {
        val title = decision("create_reminder", "text" to "Affitto", "previewText" to "Affitto\n")
        assertNull(title.reminderPreview)
        assertEquals("Affitto", title.cardSnippet)
        val fromChat = decision("create_reminder", "text" to "Affitto", "previewText" to "Affitto", "originalMessage" to "Ciao")
        assertEquals("Ciao", fromChat.cardSnippet)
        assertNull(fromChat.cardReminder)
        val locked = decision("create_reminder", "previewText" to "Affitto\nBonifico", "locked" to true)
        assertNull(locked.reminderPreview)
        assertEquals("Affitto\nBonifico", locked.cardSnippet)
        // A server that sends no preview
        assertNull(decision("create_reminder", "text" to "Affitto").reminderPreview)
        assertEquals("Affitto", decision("create_reminder", "text" to "Affitto").cardSnippet)

        val texts = arrayOf<Pair<String, Any>>("text" to "Testo", "previewText" to "Anteprima", "originalMessage" to "Messaggio")
        for ((type, snippet) in listOf("send_email" to "Testo", "start_codex_session" to "Messaggio", "save_memory" to "Messaggio")) {
            val item = decision(type, *texts)
            assertEquals(type, snippet, item.cardSnippet)
            assertNull(type, item.cardReminder)
            assertNull(type, item.reminderPreview)
        }
        assertEquals("Anteprima", decision("save_memory", "previewText" to "Anteprima").cardSnippet)
    }

    @Test
    fun alertsSnapshotDistinguishesWaitingSnoozedMutedAndExcluded() {
        val raw = JSONObject(
            """
            {
              "waiting": [
                {
                  "id": "att_1",
                  "conversationId": "c1",
                  "title": "Elena Rossi",
                  "platform": "WhatsApp",
                  "reason": "vip",
                  "priority": "urgent",
                  "senderName": "Elena Rossi",
                  "summary": "Pranzo giovedì?",
                  "waitingMs": 1800000,
                  "firstMessageAt": "2026-12-21T09:00:00Z",
                  "projectSlugs": ["toro-core"],
                  "messages": [{"id": "m1", "senderName": "Elena", "sentAt": "2026-12-21T09:00:00Z", "content": "Ci sei?"}]
                }
              ],
              "snoozed": [],
              "muted": [{"id": "mut_1", "title": "Offerte", "source": "telegram_user", "mutedUntil": null}],
              "excluded": [{"id": "exc_1", "title": "Spam", "source": "whatsapp"}],
              "quietHours": "23:00-07:30",
              "quietNow": false
            }
            """.trimIndent()
        )
        val snap = AlertsSnapshot.read(raw)
        assertEquals(1, snap.waiting.size)
        assertTrue(snap.waiting[0].isUrgent)
        assertEquals(listOf("toro-core"), snap.waiting[0].projectSlugs)
        assertEquals(1, snap.muted.size)
        assertEquals(1, snap.excluded.size)
        assertFalse(snap.quietNow)
    }

    @Test
    fun draftOfAnAlertIsShownOnTheAlertOnly() {
        fun decision(id: String) = DecisionItem.read(
            JSONObject().put("id", id).put("version", "v").put("actionType", "send_email").put("status", "pending")
        )
        val alert = AlertItem.read(
            JSONObject().put("id", "att_1").put("title", "Ada").put("platform", "Email").put("priority", "normal").put("draftActionId", "act_1")
        )
        assertEquals("act_1", alert.draftActionId)
        val decisions = listOf(decision("act_1"), decision("act_2"))
        val state = TodayUiState(decisions = decisions, alerts = AlertsSnapshot(waiting = listOf(alert)))
        assertEquals(listOf("act_2"), state.openDecisions.map { it.id })
        assertEquals(2, state.badgeCount)
        assertEquals(decisions, TodayUiState(decisions = decisions).openDecisions)
        assertEquals(1, TodayUiState(decisions = decisions, alerts = AlertsSnapshot(snoozed = listOf(alert))).badgeCount)
    }

    @Test
    fun chatgptLinkOpensOnlyChatgpt() {
        val link = ChatgptLink.read(JSONObject().put("url", "https://chatgpt.com/?q=ciao").put("prompt", "ciao"))
        assertTrue(link.isValid)
        assertFalse(link.copy(url = "https://chatgpt.com.example.test/?q=ciao").isValid)
        assertFalse(link.copy(url = "intent://x").isValid)
    }

    @Test
    fun emailAccountKnowsIfToroListens() {
        assertTrue(EmailAccountItem.read(JSONObject().put("id", "a").put("listening", true)).listening)
        assertFalse(EmailAccountItem.read(JSONObject().put("id", "a")).listening)
    }

    @Test
    fun formatHelpersProduceReadableCompactItalianStrings() {
        assertEquals("ora", formatDurationCompact(15_000))
        assertEquals("42m", formatDurationCompact(42 * 60_000L))
        assertEquals("2h 15m", formatDurationCompact(135 * 60_000L))
        assertEquals("14s", formatElapsed(14_200L))
        assertEquals("2m 15s", formatElapsed(135_000L))
        assertEquals("512 B", formatBytes(512))
    }

    @Test
    fun widgetSortsOpenRemindersOverdueFirstAndFormatsMeta() {
        val now = Instant.parse("2026-12-21T10:00:00Z")
        val items = listOf(
            Reminder(id = "undated", title = "Caffè", dueAt = null, status = "pending"),
            Reminder(id = "done", title = "Fatto", dueAt = now.minusSeconds(60), status = "done"),
            Reminder(id = "tomorrow", title = "Palestra", dueAt = now.plusSeconds(86_400), status = "pending"),
            Reminder(id = "overdue", title = "Fattura", dueAt = now.minusSeconds(3600), categories = listOf("Lavoro"), status = "pending"),
            Reminder(id = "today", title = "Call Ada", dueAt = now.plusSeconds(3600), status = "pending"),
        )
        val sorted = ToroRemindersWidget.sortForWidget(items, now)
        assertEquals(listOf("overdue", "today", "tomorrow", "undated"), sorted.map { it.id })
        val meta = ToroRemindersWidget.formatWidgetMeta(sorted.first(), now)
        assertTrue(meta.startsWith("In ritardo · "))
        assertTrue(meta.contains("#Lavoro"))
    }

    @Test
    fun sha256FingerprintFormatsUppercaseColonSeparatedBytes() {
        val fp = ToroApi.sha256Fingerprint("toro-cert".toByteArray())
        assertEquals(32 * 3 - 1, fp.length)
        assertTrue(fp.matches(Regex("^([0-9A-F]{2}:){31}[0-9A-F]{2}$")))
    }
}
