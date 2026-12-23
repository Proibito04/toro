package it.toro.app

import it.toro.app.core.notifications.notificationChanges
import it.toro.app.data.PhoneNotification
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class NotificationSyncTest {
    private fun item(key: String, ring: Boolean = true) =
        PhoneNotification(key, key.substringBefore(':'), key.substringAfter(':'), ring, "Titolo", "Testo")

    private fun keys(items: List<PhoneNotification>) = items.map { it.key }

    @Test
    fun showsEveryNewItemOnce() {
        val items = listOf(item("alert:1"), item("alert:2"), item("decision:3"))
        val first = notificationChanges(items, emptySet())
        assertEquals(listOf("alert:1", "alert:2", "decision:3"), keys(first.show))
        val again = notificationChanges(items, first.shown)
        assertEquals(emptyList<String>(), keys(again.show))
        assertEquals(first.shown, again.shown)
    }

    @Test
    fun removesHandledItemsAndShowsThemAgainIfTheyComeBack() {
        val handled = notificationChanges(listOf(item("alert:2")), setOf("alert:1", "alert:2"))
        assertEquals(setOf("alert:1"), handled.cancel)
        assertEquals(setOf("alert:2"), handled.shown)
        // A snoozed alert leaves the list and then returns
        val back = notificationChanges(listOf(item("alert:1"), item("alert:2")), handled.shown)
        assertEquals(listOf("alert:1"), keys(back.show))
    }

    @Test
    fun quietHoursKeepWhatIsShownAndHoldTheRestForLater() {
        val night = notificationChanges(listOf(item("alert:1", ring = false), item("alert:2", ring = false)), setOf("alert:1"))
        assertEquals(emptyList<String>(), keys(night.show))
        assertEquals(emptySet<String>(), night.cancel)
        val morning = notificationChanges(listOf(item("alert:1"), item("alert:2")), night.shown)
        assertEquals(listOf("alert:2"), keys(morning.show))
    }

    @Test
    fun aLongListAfterDaysOfflineShowsOnlyTheMostImportant() {
        val items = (1..20).map { item("decision:$it") }
        val changes = notificationChanges(items, emptySet())
        assertEquals((1..6).map { "decision:$it" }, keys(changes.show))
        assertEquals(20, changes.shown.size)
    }

    @Test
    fun readsTheServerListAndNamesProposals() {
        val alert = PhoneNotification.read(
            JSONObject("""{"key":"alert:a","kind":"alert","id":"a","ring":true,"title":"Anna · WhatsApp","body":""}""")
        )
        assertEquals("Anna · WhatsApp", alert.title)
        assertEquals("Messaggio urgente in attesa di risposta", alert.body)
        val decision = PhoneNotification.read(
            JSONObject("""{"key":"decision:g","kind":"decision","id":"d","ring":false,"title":"","body":"Ci vediamo?","actionType":"send_whatsapp_message","phase":"ack"}""")
        )
        assertEquals("Primo riscontro WhatsApp", decision.title)
        assertFalse(decision.ring)
    }
}
