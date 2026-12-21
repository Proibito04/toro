# Toro per Android

Lavora nel repository corrente di Toro come ingegnere Android senior con responsabilità sul prodotto, sull'interazione e sulle prestazioni. Progetta, implementa, esegui e verifica l'app. Scrivi in italiano con me e nell'interfaccia. Usa nomi inglesi nel codice. Voglio un'app che sceglierei di aprire ogni giorno su un telefono Android di grandi dimensioni.

## Obiettivo

Devo poter fare dal telefono tutto quello che faccio oggi con il bot Telegram, anche se non apro Telegram. Quando apro Toro devo capire in pochi secondi chi aspetta una risposta, cosa scade e quali decisioni bloccano un lavoro. Devo anche poter scrivere a Toro con un tocco, senza prima scegliere un progetto.

Crea un progetto Android nativo autonomo in `android/`, apribile in Android Studio, con Kotlin, Jetpack Compose, Material 3 personalizzato e Gradle Wrapper. Mantieni il backend TypeScript, Fastify e SQLite nella posizione attuale. Conserva bot, integrazioni e MCP funzionanti. Lascia il desktop a una fase separata.

## Prima di modificare il codice

Leggi le istruzioni applicabili, `README.md`, `package.json` e lo stato Git. Preserva le modifiche locali, comprese quelle non ancora tracciate. Non avviare l'istanza personale di Toro per i test.

Esamina `src/bot/telegram.bot.ts`, i pannelli e le tastiere in `src/bot/`, `src/index.ts`, `src/api/server.ts`, `src/tools/registry.ts`, servizi e test. Includi comandi, pulsanti, notifiche, richieste in linguaggio naturale e flussi in più passaggi. Crea in `android/docs/parity.md` una tabella con funzione del bot, percorso Android, servizio o API, stato e test. Per le interazioni specifiche di Telegram indica l'equivalente mobile.

Spiegami brevemente l'organizzazione delle schermate e il primo percorso che realizzerai. Poi procedi subito con il codice. Lavora per flussi completi, verifica ogni incremento e prosegui fino alla parità. Evita schermate dimostrative scollegate e controlli finti.

## Esperienza sul telefono

Parti da quattro destinazioni in basso, **Oggi**, **Chat**, **Progetti** e **Promemoria**. Tieni i lavori in corso e le approvazioni raggiungibili da Oggi e dal progetto. Cambia questa organizzazione se le prove d'uso mostrano un percorso più semplice.

- In **Oggi** presenta prima ciò che richiede una decisione. Per ogni richiesta mostra mittente, canale, tempo di attesa, motivo e azione utile. Fai emergere un'urgenza anche in presenza di molte attività. Quando è tutto risolto, lascia spazio al prossimo impegno e all'inserimento rapido. Evita contatori vuoti e griglie di riquadri ripetitivi.
- In **Chat** rendi evidente se sto parlando con Toro in generale o dentro un progetto. Mantieni separati cronologia, bozze, allegati e operazioni in corso. Se leggo messaggi precedenti, una nuova risposta non deve spostarmi. Integra la condivisione Android di testo, immagini e documenti con scelta della destinazione.
- In **Progetti** riunisci stato, conversazioni collegate, attività, file e sessioni Codex. Posso seguire un lavoro, uscire dalla schermata e ritrovarlo al punto giusto.
- In **Promemoria** privilegia inserimento rapido in italiano, scadenze, filtri per categoria, rinvio, ricorrenze, completamento e riapertura. Per le azioni reversibili offri Annulla.

Progetta per un telefono alto usato anche con una mano. Metti le azioni frequenti e la composizione vicino al pollice. Usa lo spazio in alto per il contesto. Adatta il layout alla finestra in dp e il testo in sp. Verifica tastiera aperta, ritaglio della fotocamera, barre di sistema, gesto Indietro, schermo diviso e caratteri ingranditi. Garantisci bersagli tattili di almeno 48 dp, contrasto leggibile, TalkBack e alternative visibili ai gesti.

## Identità visiva e movimento

Usa il mio kit di personal brand come fonte primaria. Individua gli asset prima di definire il tema. Il sito di riferimento usa General Sans per il testo, Zilla Slab per i titoli e Fira Code per dettagli tecnici. I riferimenti sono fondo chiaro `#F2F2EB`, testo `#16201D`, accento `#557A16`, fondo scuro `#0A1110`, superficie `#101C19` e lime `#C6F04D` con testo scuro. Verifica licenze e formati adatti ad Android. Segnala eventuali sostituzioni.

Centralizza colori semantici, tipografia, spaziature, forme, icone e movimento nel tema Compose. Cura tema chiaro e scuro. Usa il colore per guidare l'attenzione. Dai continuità al passaggio dalla richiesta al dettaglio, anima il riordino dopo un completamento e accompagna la tastiera senza salti. Le animazioni devono poter essere interrotte, rispettare le impostazioni di sistema e lasciare subito utilizzabili i controlli. Ispeziona schermate e registrazioni, correggi il risultato e riprova.

## Primo percorso da portare fino in fondo

1. Una richiesta arriva da una chat WhatsApp collegata a un progetto. Apro l'avviso direttamente sulla richiesta, con messaggio originale e contesto.
2. Modifico il prompt suggerito e avvio Codex. Posso inviare, cambiare o scartare il primo riscontro al mittente.
3. Seguo l'avanzamento, chiudo l'app e la riapro. Ritrovo la sessione corretta e il risultato.
4. Rileggo la risposta suggerita, verifico destinatario, canale e allegati, modifico il testo e confermo l'invio. Un doppio tocco o una decisione già presa da Telegram non devono produrre un secondo invio.

Completa anche briefing, memoria, obiettivi, email e allegati, avvisi rinviati o silenziati, regole di importanza, collegamenti chat-progetto, gestione del contesto, approvazioni singole e di gruppo, modelli, strumenti e ogni altro flusso emerso dalla tabella. Distingui il silenziamento dall'esclusione che elimina lo storico salvato. Spiega l'effetto prima di chiedere conferma.

## Backend e affidabilità

Riusa i servizi di Toro. Controlla in particolare il contesto progetto e gli allegati di `POST /api/chat`, la modifica delle proposte, le notifiche collegate al bot in `src/index.ts` e lo stop di Codex. Per lo stop verifica anche l'identificativo del turno mostrato, così una vecchia notifica non interrompe un turno nuovo. Estrai la logica condivisa dal bot quando serve. Aggiungi API autenticate, compatibili e testate. Non simulare le azioni inviando comandi al bot.

Prevedi configurazione iniziale dell'indirizzo privato e accesso autenticato. Proteggi le credenziali con Android Keystore. Tieni i segreti fuori da APK, log e repository. Mostra le bozze prima dell'invio e mantieni le autorizzazioni lato server. Gestisci scadenze, conflitti, connessione assente e risposte perse. Dopo un esito incerto verifica lo stato prima di ritentare.

Usa aggiornamenti in tempo reale con l'app aperta e notifiche Android a schermo spento. Rispetta priorità e fasce di silenzio. Per eventuali push esterni usa identificativi opachi. Se mancano credenziali per le push, mantieni disponibile Telegram e rendi esplicito cosa resta da configurare. Recupera gli eventi persi alla riapertura. Evita connessioni permanenti in background e richieste periodiche aggressive.

## Prestazioni verificabili

Usa stato immutabile, ViewModel, coroutine e Flow dove utili. Tieni rete, database, parsing e immagini pesanti fuori dal thread principale. Carica lo storico a pagine, usa chiavi stabili e limita le ricomposizioni durante gli aggiornamenti. Mostra rapidamente i dati locali disponibili indicando quando sono obsoleti. Conserva bozze e posizione di lettura dopo la ricreazione del processo.

Punta alla fluidità a 120 Hz quando il dispositivo li rende disponibili. Prepara [Macrobenchmark](https://developer.android.com/topic/performance/benchmarking/macrobenchmark-metrics) su una build ottimizzata per avvio a freddo, scorrimento di una chat lunga, apertura di un avviso e aggiornamenti durante lo scorrimento. Usa dati riproducibili. Come obiettivo iniziale sul telefono reale punta a `frameOverrunMs` P95 ≤ 0 ms durante lo scorrimento. Riporta anche P99, tempo al primo contenuto utile, dispositivo, frequenza osservata e numero di prove. Correggi i colli di bottiglia misurati. Se il telefono non è disponibile, lascia i benchmark eseguibili e indica quali misure mancano.

## Strumenti, prove e consegna

Puoi scaricare e installare la CLI Android, il JDK, l'SDK, ADB e gli strumenti necessari seguendo le linee guida locali e le fonti ufficiali. Controlla prima architettura, spazio, versioni, licenze e compatibilità. Preferisci installazioni per utente e verifica i checksum disponibili. Blocca le versioni compatibili nel progetto.

Controlla il sistema operativo e l'architettura dell'host. Verifica i [pacchetti CLI](https://developer.android.com/tools/agents/android-cli/download) e i [requisiti dell'emulatore](https://developer.android.com/studio/install) prima dei download. Usa un emulatore compatibile se utile, un dispositivo di test disponibile o un ambiente di build già autorizzato. Se l'host limita la compilazione o l'emulazione, completa le verifiche indipendenti e prepara comandi riproducibili per un host compatibile.

Usa database temporanei, account fittizi e integrazioni simulate ai confini esterni. Mai invii reali o modifiche ai dati personali durante le prove. Esegui typecheck e test del backend, build Gradle, lint, test unitari, test Compose e prove di integrazione. Includi cambio progetto, riavvio, perdita di rete, approvazione concorrente, azione scaduta, notifica vecchia, modalità scura e testo grande.

Consegna il codice, la tabella di parità aggiornata, un README con comandi di build e configurazione, il percorso dell'APK di prova generato, schermate reali con dati fittizi e risultati delle misure. Distingui ciò che è stato eseguito da ciò che rimane da verificare. Risolvi i problemi riproducibili prima di concludere.
