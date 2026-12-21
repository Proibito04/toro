package it.toro.app

import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import android.util.Base64OutputStream
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.IntentCompat
import java.io.ByteArrayOutputStream
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

data class SharedInput(val text: String, val uris: List<Uri>)

fun readToroShare(intent: Intent?): SharedInput? {
    if (intent == null || intent.action !in setOf(Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE)) return null
    // Treat all extras from an exported activity as untrusted. Only the user's own
    // selection in ShareDialog can open a document, and nothing is sent here.
    return runCatching {
        val uris = when (intent.action) {
            Intent.ACTION_SEND_MULTIPLE -> IntentCompat
                .getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
            else -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
        }.ifEmpty {
            intent.clipData?.let { clip -> (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri } }.orEmpty()
        }.distinct()
        val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
            ?: intent.clipData?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString().orEmpty()
        SharedInput(text, uris).takeIf { text.isNotBlank() || uris.isNotEmpty() }
    }.getOrNull()
}

internal const val MAX_FILES = 10
internal const val MAX_BYTES = 15 * 1024 * 1024

internal data class SharedFile(
    val filename: String, val contentType: String, val contentBase64: String, val sizeBytes: Int
)

internal suspend fun importFiles(
    resolver: ContentResolver,
    uris: List<Uri>,
    availableBytes: Int = MAX_BYTES,
    availableFiles: Int = MAX_FILES,
    store: suspend (SharedFile) -> Unit
) = withContext(Dispatchers.IO) {
    if (uris.size > availableFiles) throw IOException("Puoi allegare fino a 10 file.")
    var remaining = availableBytes
    for (uri in uris) {
        try {
            if (uri.scheme != ContentResolver.SCHEME_CONTENT) throw IOException()
            val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                if (it.moveToFirst()) it.getString(0) else null
            }?.substringAfterLast('/')?.take(160)?.takeIf(String::isNotBlank) ?: "allegato"
            val type = resolver.getType(uri) ?: "application/octet-stream"
            val encoded = ByteArrayOutputStream()
            var size = 0
            resolver.openInputStream(uri)?.use { source ->
                Base64OutputStream(encoded, Base64.NO_WRAP).use { target ->
                    val buffer = ByteArray(32 * 1024)
                    while (true) {
                        val count = source.read(buffer)
                        if (count < 0) break
                        size += count
                        if (size > remaining) throw FileLimitException()
                        target.write(buffer, 0, count)
                    }
                }
            } ?: throw IOException()
            if (size == 0) throw IOException()
            remaining -= size
            store(SharedFile(name, type, encoded.toString("US-ASCII"), size))
        } catch (e: CancellationException) {
            throw e
        } catch (_: FileLimitException) {
            throw IOException("Gli allegati superano 15 MiB in totale.")
        } catch (_: Exception) {
            throw IOException("File vuoto o non leggibile. Selezionalo di nuovo.")
        }
    }
}

private class FileLimitException : IOException()

suspend fun readSharedFiles(resolver: ContentResolver, uris: List<Uri>): JSONArray {
    val result = JSONArray()
    importFiles(resolver, uris) {
        result.put(JSONObject().put("filename", it.filename)
            .put("contentType", it.contentType).put("contentBase64", it.contentBase64))
    }
    return result
}

@Composable
fun ShareDialog(
    input: SharedInput,
    projects: List<JSONObject>,
    model: ChatViewModel,
    onDismiss: () -> Unit,
    onOpenChat: () -> Unit
) {
    val resolver = LocalContext.current.contentResolver
    val summary = listOfNotNull(
        input.text.trim().takeIf(String::isNotEmpty),
        when (input.uris.size) {
            0 -> null
            1 -> "1 allegato"
            else -> "${input.uris.size} allegati"
        }
    ).joinToString("\n")
    ChatDestinationDialog(projects, "Prepara una bozza", summary, onDismiss) { slug ->
        model.select(slug)
        model.importShare(resolver, input)
        onDismiss()
        onOpenChat()
    }
}

@Composable
internal fun ChatDestinationDialog(
    projects: List<JSONObject>,
    title: String,
    summary: String,
    onDismiss: () -> Unit,
    onSelect: (String?) -> Unit
) {
    val destinations = remember(projects) {
        projects.filter { it.optBoolean("registered", true) && it.str("slug").isNotBlank() }
            .distinctBy { it.str("slug") }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            LazyColumn {
                item {
                    Text(summary, style = MaterialTheme.typography.bodyMedium, maxLines = 4,
                        overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(bottom = 12.dp))
                    TextButton(onClick = { onSelect(null) }, modifier = Modifier.fillMaxWidth()) {
                        Text("Toro · Generale", Modifier.fillMaxWidth())
                    }
                }
                items(destinations, key = { it.str("slug") }) { project ->
                    val slug = project.str("slug")
                    TextButton(onClick = { onSelect(slug) }, modifier = Modifier.fillMaxWidth()) {
                        Text("Progetto · $slug", Modifier.fillMaxWidth())
                    }
                }
            }
        },
        confirmButton = { TextButton(onDismiss) { Text("Annulla") } }
    )
}
