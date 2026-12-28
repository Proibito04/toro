# Toro per Android

Client Android nativo (Kotlin + Jetpack Compose + Material 3) per **Toro**, progettato per l'uso quotidiano su schermi grandi come **Samsung Galaxy S24 Ultra** (120 Hz LTPO AMOLED, ergonomia ad una mano) con parità funzionale completa rispetto al bot Telegram.

## Identità visiva

Basata sul personal brand kit di Edoardo Balzano:
- **Palette**: Bosco (`#062F24`) e Carta (`#F3F0E8`) come sfondi, scuro e chiaro; Salvia (`#B6D4BC`) per i riempimenti; Edera (`#32644F`) per testi secondari e link; Ottone (`#BC985C`) solo per filetti e bordi sottili; Bianco (`#FFFFFF`) per il monogramma su Bosco.
- **Tipografia** (SIL OFL 1.1, licenze in `app/src/main/assets/licenses/`): **Manrope** (titoli), **Instrument Sans** (testo UI), **DM Mono** (codice, branch Git, timestamp, ID sessioni, badge).
- **Marchio**: monogramma *eb*, mai deformato o animato: icona adattiva (con variante monocromatica per One UI), splash, widget e, nella variante per piccole dimensioni, notifiche.
- **Movimento**: lo splash resta finché la copia locale è pronta; aggiornamenti, stato offline e caricamenti usano spazi già riservati e non spostano il contenuto. Le animazioni sono brevi, senza rimbalzi.

## Requisiti e build

- **JDK 21** (es. `~/.local/jdks/jdk-21*`)
- **Android SDK 35** (`ANDROID_HOME` o `android/local.properties` con `sdk.dir=...`)

```bash
export JAVA_HOME=$(ls -d ~/.local/jdks/jdk-21* | head -n 1)
cd android

# Test unitari JVM
./gradlew :app:testDebugUnitTest

# APK Debug
./gradlew :app:assembleDebug

# APK Release/Benchmark ottimizzato
./gradlew :app:assembleBenchmark

# Android Lint
./gradlew :app:lintDebug

# Test Compose strumentati (su emulatore o telefono collegato)
./gradlew :app:connectedDebugAndroidTest

# Macrobenchmark (su dispositivo reale o emulatore con profilo benchmark)
./gradlew :benchmark:connectedBenchmarkAndroidTest
```

La build Debug si chiama **toroDEV** (`it.toro.app.dev`) e si installa accanto a **Toro** (`it.toro.app`). Ha dati e credenziali separati. Al primo avvio collegala al server di sviluppo. Nel selettore dei widget cerca **Promemoria toroDEV**. Le build Release e Benchmark mantengono l'identità di Toro.

Gli APK generati si trovano in:
- Debug: `android/app/build/outputs/apk/debug/app-debug.apk`
- Benchmark/ottimizzato: `android/app/build/outputs/apk/benchmark/app-benchmark.apk`
- Release (R8-minified + resource-shrunk): `android/app/build/outputs/apk/release/app-release.apk`

## Widget Home Screen · Promemoria Toro

Il pacchetto include il widget nativo ridimensionabile **Promemoria Toro** (`4×3` predefinito, ridimensionabile `3×2`–`5×5`) in stile **Bosco & Carta** con adattamento automatico a **Dark AMOLED** (`values-night`):
- Lista scorrevole dei promemoria aperti ordinati per priorità (*In ritardo → Oggi → Domani → Prossimi → Senza scadenza*) con badge conteggio e badge ritardi.
- **Spunta diretta dalla Home** (completa via `POST /api/mobile/reminders/:id/complete` con aggiornamento ottimistico immediato e refresh delle ricorrenze).
- **Tocco su un promemoria** → apre direttamente l'editor di quel promemoria in Toro.
- **Pulsante `+`** → apre la scheda *Promemoria* e mette subito il focus sul campo *Nuovo promemoria*.
- **Pulsante `↻`** → sincronizza dal server Toro (con fallback automatico alla cache cifrata locale offline).
- Aggiungibile sia dal selettore widget di One UI (con anteprima nativa) sia in 1 tocco dall'icona **Widget** nell'intestazione della scheda *Promemoria*.

## Prestazioni verificate su Samsung Galaxy S24 Ultra (`SM-S928B`, Android 17)

Misurate con Jetpack Macrobenchmark (`app-benchmark.apk`, R8-minified, `1080×2340 @ 120 Hz`, `CompilationMode.Partial()`, 5 iterazioni per scenario):
- **Avvio a freddo (`coldStartup`)**: min **269.1 ms**, mediana **289.7 ms**, max **363.4 ms**
- **Scroll `Oggi` + apertura sheet (`scrollTodayAndOpenSheet`)**: `frameDurationCpuMs` P50 **4.7 ms** / P90 **6.8 ms** / P95 **7.1 ms**; `frameOverrunMs` P50 **-0.2 ms** / P95 **+1.4 ms**
- **Scroll `Chat` + cambio tab dock (`scrollChatAndSwitchTabs`)**: `frameDurationCpuMs` P50 **5.7 ms** / P90 **7.7 ms** / P95 **8.6 ms**; `frameOverrunMs` P50 **-0.3 ms** / P95 **+8.0 ms**

## Server di prova isolato (senza toccare dati personali)

Dalla radice del repository Toro:

```bash
npx tsx android/scripts/fixture-server.ts
```

Avvia un'istanza temporanea su `http://127.0.0.1:3457` (da emulatore: `http://10.0.2.2:3457`, oppure con `adb reverse tcp:3457 tcp:3457`) con chiave `toro-dev-fixture-key`, database SQLite effimero in `/tmp` e provider AI/Codex/WhatsApp/Email simulati.

## Configurazione con il tuo server Toro reale

1. Assicurati che `TORO_API_KEY` sia impostata in `.env` sul server Toro.
2. Esponi Toro solo sulla tua rete privata (es. Tailscale / WireGuard / LAN privata).
3. Apri **Toro** sul telefono, inserisci l'URL privato del server e la chiave Bearer: le credenziali vengono cifrate tramite **Android Keystore (AES-256-GCM)**.
4. Per le notifiche istantanee a schermo spento collega il tuo progetto Firebase al server: [guida](../docs/integrations.md#android-notifications). L'APK non contiene nulla di Firebase, l'app riceve la configurazione da Toro.

## Notifiche

- `GET /api/mobile/notifications` elenca tutto ciò che deve comparire tra le notifiche. L'app mostra una volta ogni `key` nuova con `ring: true` e toglie quelle non più in elenco, quindi un elemento gestito altrove sparisce anche dal telefono.
- Quando l'elenco cambia, il server invia un messaggio FCM senza contenuto (`type: sync`). Ha priorità alta solo se c'è una novità (`news: 1`). `ToroMessagingService` rilegge l'elenco dalla rete privata.
- `ToroSyncWorker` ripete il controllo ogni 15 minuti. È la riserva se un push si perde e l'unico controllo se Firebase non è configurato.
- Con l'app aperta gli aggiornamenti arrivano via SSE (`GET /api/mobile/events`).

## Automazioni

Apri **Automazioni** da **Oggi**, **Attività** o **Strumenti**. Seleziona un’automazione e poi un’esecuzione per vedere la revisione usata, i passaggi conclusi e quelli in attesa. La checklist indica durata, uso dell’AI, risultato ed eventuale errore per ogni passaggio. Per i lavori con browser restano disponibili la supervisione e l’accesso al sito.

La notifica **Automazione in attesa** apre soltanto la checklist. La domanda, le opzioni e i dettagli di un invio compaiono nell’app. Puoi rispondere, autorizzare o rifiutare la proposta. La pausa ha effetto al primo punto sicuro. Quando Toro si ferma, **Riprendi** rimette l’esecuzione in coda.

Servono la chiave del proprietario e l’indirizzo HTTPS privato di Toro. L’app aggiorna la checklist quando riceve l’evento `workflows` o si riconnette. Se un altro dispositivo gestisce la richiesta, l’app rilegge lo stato dal server. [Dettagli sulle conferme](docs/decisions.md#automazioni).

## Accesso ai siti dal telefono

Quando un lavoro automatico si ferma su una pagina di accesso, la notifica *Accesso richiesto* apre la richiesta in Toro e **Oggi** la elenca tra gli *Accessi richiesti*. *Accedi* mostra la pagina aperta nel browser del server: [come funziona e cosa si aspetta dal server](docs/login.md).

## Documentazione

- [Parità funzionale Telegram → Android](docs/parity.md)
- [Contratto API decisioni e concorrenza](docs/decisions.md)
- [Accesso ai siti dal telefono](docs/login.md)
