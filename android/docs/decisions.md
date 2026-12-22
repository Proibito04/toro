# Decisioni e risposte da telefono

Il client usa il Bearer di Toro. Una proposta è identificata da `id`, anche quando arriva da Telegram o da una notifica. Si può rileggere il dettaglio dopo la chiusura dell’app. L’identificativo del messaggio originale è separato da quello della proposta.

| Operazione | Richiesta | Risultato |
| --- | --- | --- |
| Elenco | `GET /api/mobile/decisions` | Fino a 200 proposte pendenti, dalle più recenti |
| Dettaglio | `GET /api/mobile/decisions/:id` | Proposta corrente, anche dopo la decisione |
| Salva una modifica | `PATCH /api/mobile/decisions/:id` | Proposta aggiornata con nuova versione |
| Conferma | `POST /api/mobile/decisions/:id/approve` | Proposta con stato ed eventuale sessione |
| Scarta | `POST /api/mobile/decisions/:id/reject` | Proposta rifiutata |
| Conferma o scarta una selezione | `POST /api/mobile/decisions/groups/:groupId/approve` o `/reject` | Array con l’esito di ogni proposta selezionata |
| Segui il lavoro | `GET /api/codex/sessions/:id` | Sessione, progetto, esecuzioni locali, turni condivisi, `turnId` attivo se disponibile |
| Interrompi | `POST /api/mobile/sessions/:id/cancel` | Conferma solo per il `turnId` mostrato |

## Come presentare una proposta

Mostra il motivo in `summary` e `reason`, il mittente in `sender`, il canale in `channel`, la conversazione in `chatTitle`, il tempo dal messaggio in `sentAt` e l’urgenza in `priority`. Quando il messaggio è ancora disponibile, `originalMessage` contiene il testo intero. `context` è il riepilogo della conversazione. I campi possono mancare per proposte senza chat o dopo l’eliminazione dello storico.

Per le richieste Codex usa `projectSlug`, `previewText` e il prompt completo in `text`. Dopo l’avvio conserva il riferimento a `sessionId`. `ackActionId` apre la bozza del primo riscontro. Quando il lavoro termina, rileggi la proposta per ottenere `replyActionId`. Su ogni bozza `phase` vale `ack` oppure `reply`. Entrambe hanno un proprio consenso e riportano `proposalId` e `sessionId`.

Prima di ogni invio mostra `recipient`, `channel`, il testo integrale, tutti i nomi e le dimensioni disponibili in `attachments`. Per le email aggiungi `accountSlug` e `subject`. Nell’anteprima del destinatario della posta sono incluse le copie conoscenza.

Una bozza che risponde a un avviso compare nell’avviso come `draftActionId` e resta anche nell’elenco delle decisioni. Mostrala una volta sola, dall’avviso.

## Chiedi a ChatGPT

`POST /api/mobile/chatgpt-requests` con `{"kind":"alert|decision|email","id":"…"}` restituisce `id`, `url`, `prompt` ed `expiresAt`. L’app copia `prompt` negli appunti come riserva e apre `url`, solo se inizia con `https://chatgpt.com/`. Il testo contiene solo l’identificativo della richiesta, valido 24 ore: ChatGPT legge il messaggio via MCP.

La risposta concordata in ChatGPT torna come bozza `pending`, nuova o con una nuova `version` se ne esisteva già una. L’invio richiede sempre la conferma nell’app o su Telegram. Prima di creare la richiesta da una bozza modificata, salva la modifica con PATCH.

## Ascolto delle email

`GET /api/email/accounts` indica `listening` per ogni account. `POST /api/email/accounts/:slug/listening` con `{"enabled":true}` attiva l’ascolto da quel momento in poi. Tutti gli account partono spenti.

## Modifiche, concorrenza e recupero

Tutte le operazioni su una proposta includono nel corpo JSON la `version` opaca della bozza rivista. `reject` accetta solo questo campo. Per modificare o approvare aggiungi, se necessario, `text` per prompt, messaggio, corpo email o titolo del promemoria. `dueAt` è riservato ai promemoria e accetta un istante ISO 8601 con offset o `null`. Per provare un nuovo stile usa PATCH con `{"version":"…","restyle":true}` se `canRestyle` è vero. Il testo precedente alla personalizzazione compare in `originalText`.

Usa la conferma con modifica per applicare in un’unica transazione il testo mostrato e la decisione. Destinatari, file e progetto sono fissati sul server. Per un gruppo invia `{"items":[{"id":"…","version":"…"}]}` includendo solo gli elementi rivisti. Il server prenota insieme tutti gli elementi richiesti. Ogni servizio esterno ha un esito indipendente.

| Stato o codice | Comportamento |
| --- | --- |
| `pending` | Consenti modifica, conferma o rifiuto previa verifica della versione |
| `approved` | La decisione è stata registrata. L’esito del servizio è ancora da verificare |
| `executed` | Operazione eseguita. Per Codex indica l’avvio del lavoro |
| `failed` | Esito negativo o incerto. Controlla la conversazione o il servizio prima di creare una nuova proposta |
| `rejected`, `expired` | Disattiva le azioni sulla proposta |
| `rejected` con `dismissedReason` | Toro ha ritirato la bozza da solo: `answered_in_chat` se Edoardo ha già risposto o reagito nella chat (dal telefono o da un altro dispositivo), `alert_dismissed` se ha chiuso l’avviso di quella chat, `superseded` se è arrivato un nuovo messaggio e la bozza è stata sostituita. Togli la proposta e la sua notifica senza mostrare un errore |
| HTTP 409 | Rileggi lo stato. Una bozza, un gruppo o il turno visualizzato sono cambiati |
| HTTP 410 | Proposta scaduta |
| Risposta HTTP persa | Rileggi ogni `id`, compresi quelli del gruppo. Evita il reinvio automatico |

Per interrompere un lavoro invia `{"turnId":"…"}` usando l’identificativo conservato al momento della visualizzazione. Se manca o è cambiato, aggiorna la scheda prima di proporre nuovamente lo stop.

## Prove isolate

Dalla radice del repository esegui il seguente comando. I test Codex usano un socket Unix simulato in una cartella temporanea.

```sh
npm test -- tests/decisions.test.ts tests/alerts-board.test.ts tests/telegram-topics.test.ts tests/codex-handoff.test.ts tests/codex-app-server.test.ts --maxWorkers=2 --minWorkers=1
```
