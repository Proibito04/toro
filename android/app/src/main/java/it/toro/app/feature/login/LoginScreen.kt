package it.toro.app.feature.login

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.view.Window
import android.view.WindowManager
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ArrowDownward
import androidx.compose.material.icons.rounded.ArrowUpward
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Keyboard
import androidx.compose.material.icons.rounded.KeyboardHide
import androidx.compose.material.icons.rounded.LockOpen
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import it.toro.app.core.theme.ToroMonoBody
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroMotion
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.*
import it.toro.app.data.LoginRequest
import it.toro.app.data.ViewerInput
import java.util.WeakHashMap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withContext
import okio.ByteString

/** The request he opened, then the site itself. Leaving it closes the page and keeps the request open. */
@Composable
fun LoginScreen(model: LoginViewModel, onDone: () -> Unit) {
    SecureWindow()
    WatchForeground(model::onForeground, model::onBackground)
    val state by model.state.collectAsState()
    val page by rememberPage(model.frame)
    val session = state.open
    val back = { if (session?.stage?.isWatching == true) model.closePage() else onDone() }
    BackHandler(onBack = back)
    if (session != null) {
        LoginPage(
            session = session,
            page = page,
            onBack = back,
            onSignIn = model::signIn,
            onRecheck = model::recheck,
            onCancel = model::cancel,
            onInput = model::send,
        )
    }
}

// Login, supervision and the underlying checklist can overlap during navigation.
private val protectedScreens = WeakHashMap<Window, Int>()

/** No screenshots, recordings or preview among the recent apps while this is on screen */
@Composable
internal fun SecureWindow() {
    val window = LocalActivity.current?.window ?: return
    DisposableEffect(window) {
        protectedScreens[window] = (protectedScreens[window] ?: 0) + 1
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        onDispose {
            val remaining = protectedScreens.getValue(window) - 1
            if (remaining > 0) protectedScreens[window] = remaining else {
                protectedScreens.remove(window)
                window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
            }
        }
    }
}

/** Tells when another app comes in front, to close the page. Turning the phone does not count. */
@Composable
internal fun WatchForeground(onForeground: () -> Unit, onBackground: () -> Unit) {
    val back by rememberUpdatedState(onForeground)
    val away by rememberUpdatedState(onBackground)
    DisposableEffect(Unit) {
        val lifecycle = ProcessLifecycleOwner.get().lifecycle
        val observer = object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) = back()
            override fun onStop(owner: LifecycleOwner) = away()
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
}

/** The latest picture, ready to draw. A broken one leaves the previous in place. */
@Composable
internal fun rememberPage(frames: StateFlow<ByteString?>): State<Bitmap?> = produceState<Bitmap?>(null, frames) {
    frames.collect { jpeg ->
        value = if (jpeg == null) null else withContext(Dispatchers.Default) { decodePage(jpeg) } ?: value
    }
}

private fun decodePage(jpeg: ByteString): Bitmap? {
    val bytes = jpeg.toByteArray()
    val size = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, size)
    if (size.outWidth !in 1..MAX_PAGE_SIDE || size.outHeight !in 1..MAX_PAGE_SIDE) return null
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
}

private const val MAX_PAGE_SIDE = 4096

@Composable
internal fun LoginPage(
    session: LoginSession,
    page: Bitmap?,
    onBack: () -> Unit,
    onSignIn: () -> Unit,
    onRecheck: () -> Unit,
    onCancel: () -> Unit,
    onInput: (ViewerInput) -> Unit,
) {
    var confirmCancel by remember { mutableStateOf(false) }
    val stage = session.stage
    Column(
        Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding()
            .testTag("loginPage"),
    ) {
        ToroBackHeader(
            title = if (stage.isWatching) session.request?.provider.orEmpty() else "Accesso richiesto",
            onBack = onBack,
            working = stage.isBusy && stage != LoginStage.Live,
            // The picture has no address bar: this one comes from Toro, not from the page
            subtitle = if (!stage.isWatching) null else ({
                Text(
                    session.request?.origin.orEmpty(),
                    style = ToroMonoLabel,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("loginOrigin"),
                )
            }),
        ) {
            if (stage.isWatching) TextButton(onClick = { confirmCancel = true }) { Text("Annulla") }
        }
        when {
            stage.isWatching -> Viewer(session, page, onInput)
            stage.isOver -> Outcome(stage, onBack)
            else -> Details(session, onSignIn, onRecheck, onCancel = { confirmCancel = true })
        }
    }

    if (confirmCancel && session.canCancel) {
        AlertDialog(
            onDismissRequest = { confirmCancel = false },
            title = { Text("Annullare l'accesso?") },
            text = { Text("Toro chiude la pagina e smette di aspettare. Il lavoro non va avanti senza accesso.") },
            confirmButton = {
                TextButton(onClick = { confirmCancel = false; onCancel() }) { Text("Annulla accesso") }
            },
            dismissButton = {
                TextButton(onClick = { confirmCancel = false }) { Text("Continua") }
            },
        )
    }
}

@Composable
private fun ColumnScope.Details(session: LoginSession, onSignIn: () -> Unit, onRecheck: () -> Unit, onCancel: () -> Unit) {
    val haptics = rememberToroHaptics()
    val status = when (session.stage) {
        LoginStage.Checking -> "Controllo la richiesta…"
        LoginStage.Paused -> "Pagina chiusa mentre sei in un'altra app."
        LoginStage.Verifying -> "Toro ha chiuso la pagina e controlla l'accesso…"
        LoginStage.Cancelling -> "Annullo l'accesso…"
        else -> session.message
    }
    Column(
        Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        session.request?.let { RequestCard(it) }
        if (status != null) {
            Text(
                status,
                style = MaterialTheme.typography.bodyLarge,
                color = if (session.stage == LoginStage.Failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onBackground,
                modifier = Modifier.testTag("loginStatus").semantics { liveRegion = LiveRegionMode.Polite },
            )
        }
        if (session.canSignIn) {
            Text(
                "Vedrai la pagina aperta nel browser di Toro, sul tuo server. Quello che scrivi arriva lì e il telefono non lo conserva. Accedere non autorizza nessun invio.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
    Column(Modifier.padding(horizontal = 20.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (session.stage == LoginStage.Failed && !session.confirmed) {
            Button(
                onClick = { haptics.tap(); onRecheck() },
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp).testTag("loginRecheck"),
            ) { Text("Riprova") }
        } else {
            Button(
                onClick = { haptics.tap(); onSignIn() },
                enabled = session.canSignIn,
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp).testTag("loginStart"),
            ) { Text("Accedi") }
        }
        TextButton(
            onClick = onCancel,
            enabled = session.canCancel,
            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("loginCancel"),
        ) { Text("Annulla accesso") }
    }
}

@Composable
private fun RequestCard(request: LoginRequest) {
    ToroCard(Modifier.fillMaxWidth()) {
        Text(request.provider, style = MaterialTheme.typography.headlineSmall)
        Filetto(Modifier.padding(vertical = 12.dp))
        Fact("Sito", request.origin, ToroMonoBody)
        Fact("Account", request.maskedAccount, ToroMonoBody)
        Fact("Lavoro in attesa", request.job, MaterialTheme.typography.bodyLarge)
    }
}

@Composable
private fun Fact(label: String, value: String, style: TextStyle) {
    if (value.isBlank()) return
    ToroCaption(label, Modifier.padding(top = 6.dp))
    Text(value, style = style)
}

@Composable
private fun ColumnScope.Outcome(stage: LoginStage, onDone: () -> Unit) {
    val (title, text) = when (stage) {
        LoginStage.Resumed -> "Accesso riuscito" to "Toro ha ripreso il lavoro."
        LoginStage.Cancelled -> "Accesso annullato" to "Toro non aspetta più questo accesso."
        // Toro does not say which one it was
        else -> "Richiesta chiusa" to "Toro non aspetta più questo accesso. Se sei entrato, il lavoro prosegue da solo. Altrimenti la richiesta è scaduta o è stata annullata."
    }
    ToroEmptyState(
        title = title,
        subtitle = text,
        icon = if (stage == LoginStage.Resumed) Icons.Rounded.CheckCircle else Icons.Rounded.LockOpen,
        actionLabel = "Fine",
        onAction = onDone,
        modifier = Modifier.weight(1f).testTag("loginOutcome").semantics { liveRegion = LiveRegionMode.Polite },
    )
}

@Composable
private fun ColumnScope.Viewer(session: LoginSession, page: Bitmap?, onInput: (ViewerInput) -> Unit) = RemotePage(
    page = page,
    live = session.stage == LoginStage.Live,
    description = "Pagina di accesso di ${session.request?.provider.orEmpty()}, aperta sul server",
    waiting = if (session.stage == LoginStage.Reconnecting) "Connessione persa. Mi ricollego e intanto non invio quello che scrivi."
    else "Apro la pagina sul server. Può volerci un minuto.",
    onInput = onInput,
)

/** The page on the server and, when he may act on it, the keys. Used for a sign-in and for a run. */
@Composable
internal fun ColumnScope.RemotePage(
    page: Bitmap?,
    live: Boolean,
    description: String,
    waiting: String,
    /** Null = he can only look */
    onInput: ((ViewerInput) -> Unit)?,
) {
    val density = LocalDensity.current
    val keyboard = (WindowInsets.ime.getBottom(density) - WindowInsets.navigationBars.getBottom(density)).coerceAtLeast(0)
    var view by remember { mutableStateOf<RemotePageView?>(null) }
    val input by rememberUpdatedState(onInput.takeIf { live && page != null })

    Box(Modifier.weight(1f).fillMaxWidth().background(MaterialTheme.colorScheme.surfaceContainerHigh)) {
        AndroidView(
            factory = { RemotePageView(it) { event -> input?.invoke(event) }.also { created -> view = created } },
            update = {
                it.page = page
                it.keyboardHeight = keyboard
                // On the view itself: TalkBack does not see what Compose says about it
                it.contentDescription = description
                // Codes often have to be read from somewhere else
                it.keepScreenOn = live
            },
            onRelease = { it.page = null; it.hideKeyboard() },
            modifier = Modifier.fillMaxSize().testTag("loginViewer"),
        )
        androidx.compose.animation.AnimatedVisibility(
            visible = !live,
            enter = fadeIn(ToroMotion.fastTween()),
            exit = fadeOut(ToroMotion.fastTween()),
            modifier = Modifier.align(Alignment.Center).padding(24.dp),
        ) {
            ToroCard {
                CuteThinkingDots()
                Spacer(Modifier.height(10.dp))
                Text(
                    waiting,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.testTag("loginStatus").semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
        }
    }
    if (onInput != null) KeyRow(
        enabled = live,
        keyboardOpen = keyboard > 0,
        onKeyboard = { open -> if (open) view?.showKeyboard() else view?.hideKeyboard() },
        onKey = onInput,
    )
}

/** The keys a phone keyboard lacks */
@Composable
private fun KeyRow(enabled: Boolean, keyboardOpen: Boolean, onKeyboard: (Boolean) -> Unit, onKey: (ViewerInput) -> Unit) {
    val haptics = rememberToroHaptics()
    val press = { key: ViewerInput.Key -> haptics.tick(); onKey(key) }
    Row(
        Modifier.fillMaxWidth().background(ToroThemeTokens.colors.cardSurface).padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        FilledTonalButton(
            onClick = { haptics.tap(); onKeyboard(!keyboardOpen) },
            enabled = enabled,
            shape = RoundedCornerShape(14.dp),
            contentPadding = PaddingValues(horizontal = 14.dp),
            modifier = Modifier.heightIn(min = 48.dp).testTag("loginKeyboard"),
        ) {
            Icon(if (keyboardOpen) Icons.Rounded.KeyboardHide else Icons.Rounded.Keyboard, null)
            Spacer(Modifier.width(8.dp))
            Text(if (keyboardOpen) "Chiudi" else "Scrivi")
        }
        TextButton(onClick = { press(ViewerInput.Key.Tab) }, enabled = enabled, modifier = Modifier.heightIn(min = 48.dp)) { Text("Tab") }
        IconButton(onClick = { press(ViewerInput.Key.ArrowUp) }, enabled = enabled) { Icon(Icons.Rounded.ArrowUpward, "Freccia su") }
        IconButton(onClick = { press(ViewerInput.Key.ArrowDown) }, enabled = enabled) { Icon(Icons.Rounded.ArrowDownward, "Freccia giù") }
        TextButton(onClick = { press(ViewerInput.Key.Enter) }, enabled = enabled, modifier = Modifier.heightIn(min = 48.dp)) { Text("Invio") }
    }
}
