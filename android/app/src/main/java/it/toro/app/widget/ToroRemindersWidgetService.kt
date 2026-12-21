package it.toro.app.widget

import android.content.Context
import android.content.Intent
import android.widget.RemoteViews
import android.widget.RemoteViewsService
import it.toro.app.Reminder
import it.toro.app.ToroApplication
import java.time.Instant
import kotlinx.coroutines.runBlocking

/**
 * Fallback RemoteViewsService for Android 8–11 (API 26–30).
 * Android 12+ uses RemoteViews.RemoteCollectionItems directly in ToroRemindersWidget.
 */
class ToroRemindersWidgetService : RemoteViewsService() {
    override fun onGetViewFactory(intent: Intent): RemoteViewsFactory =
        ToroRemindersWidgetFactory(applicationContext)
}

private class ToroRemindersWidgetFactory(
    private val context: Context,
) : RemoteViewsService.RemoteViewsFactory {
    private var items: List<Reminder> = emptyList()

    override fun onCreate() {
        loadFromCache()
    }

    override fun onDataSetChanged() {
        loadFromCache()
    }

    override fun onDestroy() {
        items = emptyList()
    }

    override fun getCount(): Int = items.size

    override fun getViewAt(position: Int): RemoteViews? {
        val reminder = items.getOrNull(position) ?: return null
        return ToroRemindersWidget.buildRowRemoteViews(context, reminder, Instant.now())
    }

    override fun getLoadingView(): RemoteViews? = null

    override fun getViewTypeCount(): Int = 2

    override fun getItemId(position: Int): Long = items.getOrNull(position)?.id?.hashCode()?.toLong() ?: position.toLong()

    override fun hasStableIds(): Boolean = true

    private fun loadFromCache() {
        val app = context.applicationContext as? ToroApplication ?: return
        items = runBlocking {
            ToroRemindersWidget.sortForWidget(ToroRemindersWidget.readCachedReminders(app))
        }
    }
}
