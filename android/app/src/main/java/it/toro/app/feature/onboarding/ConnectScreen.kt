package it.toro.app.feature.onboarding

import android.os.Build
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import it.toro.app.BuildConfig
import it.toro.app.ToroApi
import it.toro.app.UntrustedCertInfo
import it.toro.app.UntrustedCertificateException
import it.toro.app.core.theme.Bosco
import it.toro.app.core.theme.BoscoDeep
import it.toro.app.core.theme.Carta
import it.toro.app.core.theme.OttoneBright
import it.toro.app.core.theme.Salvia
import it.toro.app.core.theme.ToroMonoBody
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.ui.CuteThinkingDots
import it.toro.app.core.ui.PorticoMark
import it.toro.app.core.ui.rememberToroHaptics
import kotlinx.coroutines.launch

@Composable
fun ConnectScreen(
    api: ToroApi,
    onConnected: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val haptics = rememberToroHaptics()
    val isEmulator = remember { isProbablyEmulator() }
    var url by rememberSaveable {
        mutableStateOf(
            api.currentBaseUrl().ifBlank { if (isEmulator) "http://10.0.2.2:3457" else "" }
        )
    }
    var token by rememberSaveable { mutableStateOf(api.currentToken()) }
    var showToken by rememberSaveable { mutableStateOf(false) }
    var testing by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var untrustedCert by remember { mutableStateOf<UntrustedCertInfo?>(null) }

    fun connect() {
        if (testing || url.isBlank()) return
        testing = true
        error = null
        scope.launch {
            try {
                api.testConnection(url, token)
                api.saveCredentials(url, token)
                haptics.confirm()
                onConnected()
            } catch (e: UntrustedCertificateException) {
                haptics.tick()
                untrustedCert = e.cert
            } catch (e: Exception) {
                haptics.reject()
                error = e.message ?: "Impossibile connettersi al server Toro."
            } finally {
                testing = false
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .imePadding()
            .verticalScroll(rememberScrollState()),
    ) {
        // Architectural Bosco hero band (top context area for tall S24 Ultra display)
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(bottomStart = 32.dp, bottomEnd = 32.dp))
                .background(
                    Brush.verticalGradient(
                        listOf(BoscoDeep, Bosco)
                    )
                )
                .statusBarsPadding()
                .padding(horizontal = 24.dp, vertical = 32.dp),
        ) {
            Column {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = Color.White.copy(alpha = 0.08f),
                        border = BorderStroke(1.dp, Salvia.copy(alpha = 0.25f)),
                    ) {
                        PorticoMark(
                            size = 30.dp,
                            tint = Carta,
                            alive = testing,
                            modifier = Modifier.padding(11.dp),
                        )
                    }
                    Column {
                        Text(
                            "TORO",
                            style = ToroMonoLabel,
                            color = OttoneBright,
                        )
                        Text(
                            "Assistente personale",
                            style = MaterialTheme.typography.titleMedium,
                            color = Salvia,
                        )
                    }
                }
                Spacer(Modifier.height(28.dp))
                Text(
                    "Decisioni, chat, progetti e promemoria in un solo posto.",
                    style = MaterialTheme.typography.displaySmall,
                    color = Carta,
                )
                Spacer(Modifier.height(10.dp))
                Text(
                    "Collega la tua istanza privata di Toro. Le credenziali restano protette nel Keystore del dispositivo.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = Salvia.copy(alpha = 0.85f),
                )
            }
        }

        // Thumb-friendly form area
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 20.dp, vertical = 24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            OutlinedTextField(
                value = url,
                onValueChange = { url = it; error = null },
                label = { Text("Indirizzo del server Toro") },
                placeholder = { Text("https://toro.tailnet.ts.net o http://192.168.1.10:3456") },
                singleLine = true,
                enabled = !testing,
                shape = RoundedCornerShape(18.dp),
                leadingIcon = { Icon(Icons.Rounded.Dns, null) },
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Uri,
                    imeAction = ImeAction.Next,
                ),
                modifier = Modifier.fillMaxWidth().testTag("connectUrlInput"),
            )

            OutlinedTextField(
                value = token,
                onValueChange = { token = it; error = null },
                label = { Text("Chiave API (TORO_API_KEY)") },
                placeholder = { Text("Token Bearer dal file .env") },
                singleLine = true,
                enabled = !testing,
                shape = RoundedCornerShape(18.dp),
                leadingIcon = { Icon(Icons.Rounded.Key, null) },
                trailingIcon = {
                    IconButton(onClick = { showToken = !showToken }) {
                        Icon(
                            if (showToken) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                            contentDescription = if (showToken) "Nascondi chiave" else "Mostra chiave",
                        )
                    }
                },
                visualTransformation = if (showToken) VisualTransformation.None else PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Password,
                    imeAction = ImeAction.Done,
                ),
                keyboardActions = KeyboardActions(onDone = { connect() }),
                modifier = Modifier.fillMaxWidth().testTag("connectTokenInput"),
            )

            // Quick address presets for convenience
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                AssistChip(
                    onClick = { url = "https://" },
                    label = { Text("https://", style = ToroMonoLabel) },
                )
                AssistChip(
                    onClick = { url = "http://127.0.0.1:3456" },
                    label = { Text("127.0.0.1:3456", style = ToroMonoLabel) },
                )
                if (isEmulator || BuildConfig.DEBUG) {
                    AssistChip(
                        onClick = { url = if (isEmulator) "http://10.0.2.2:3457" else "http://127.0.0.1:3457" },
                        label = { Text(if (isEmulator) "Emulatore :3457" else "USB :3457", style = ToroMonoLabel) },
                    )
                }
            }

            AnimatedVisibility(visible = error != null) {
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = MaterialTheme.colorScheme.errorContainer,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier.padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(
                            Icons.Rounded.ErrorOutline,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onErrorContainer,
                        )
                        Text(
                            error.orEmpty(),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onErrorContainer,
                        )
                    }
                }
            }

            Surface(
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.surfaceContainerLow,
                border = BorderStroke(1.dp, ToroThemeTokens.colors.subtleBorder),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier.padding(14.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        Icons.Rounded.VerifiedUser,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(20.dp),
                    )
                    Text(
                        "Connessione privata cifrata con Android Keystore AES-256. Nessun invio esterno avviene senza conferma.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }

            Spacer(Modifier.height(6.dp))

            Button(
                onClick = ::connect,
                enabled = !testing && url.isNotBlank(),
                shape = RoundedCornerShape(18.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 56.dp)
                    .testTag("connectButton"),
            ) {
                if (testing) {
                    CuteThinkingDots(color = MaterialTheme.colorScheme.onPrimary)
                    Spacer(Modifier.width(10.dp))
                    Text("Verifica connessione…")
                } else {
                    Icon(Icons.Rounded.Bolt, null, Modifier.size(20.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Collega Toro", style = MaterialTheme.typography.labelLarge)
                }
            }
        }
    }

    untrustedCert?.let { cert ->
        AlertDialog(
            onDismissRequest = { untrustedCert = null },
            icon = { Icon(Icons.Rounded.VerifiedUser, null, tint = MaterialTheme.colorScheme.primary) },
            title = { Text("Certificato privato · ${cert.host}") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "Questo server usa una CA privata o un certificato self-signed non presente nei certificati di sistema. Verifica l'impronta prima di fidarti.",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = MaterialTheme.colorScheme.surfaceContainerLow,
                        border = BorderStroke(1.dp, ToroThemeTokens.colors.subtleBorder),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            if (cert.subject.isNotBlank()) {
                                Text("Soggetto: ${cert.subject}", style = ToroMonoBody)
                            }
                            if (cert.issuer.isNotBlank()) {
                                Text("Emittente: ${cert.issuer}", style = ToroMonoBody)
                            }
                            Text("Valido fino al: ${cert.validUntil}", style = ToroMonoBody)
                            Spacer(Modifier.height(4.dp))
                            Text("SHA-256", style = ToroMonoLabel, color = MaterialTheme.colorScheme.primary)
                            Text(cert.sha256, style = ToroMonoBody)
                        }
                    }
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        api.pinCertificate(cert.host, cert.pinSha256)
                        untrustedCert = null
                        connect()
                    },
                    shape = RoundedCornerShape(14.dp),
                ) {
                    Text("Fidati e collega")
                }
            },
            dismissButton = {
                TextButton(onClick = { untrustedCert = null }) {
                    Text("Annulla")
                }
            },
        )
    }
}

private fun isProbablyEmulator(): Boolean =
    Build.FINGERPRINT.contains("generic", ignoreCase = true) ||
        Build.FINGERPRINT.contains("emulator", ignoreCase = true) ||
        Build.MODEL.contains("Emulator", ignoreCase = true) ||
        Build.MODEL.contains("Android SDK built for", ignoreCase = true)
