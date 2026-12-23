# Accesso ai siti dal telefono

Un lavoro automatico può fermarsi su una pagina di accesso. Il telefono mostra quella pagina, aperta nel browser del server, e le invia tocchi e tasti. Non ci sono WebView né moduli dell’app.

## Percorso

1. La notifica dice solo *Accesso richiesto*. Sito, account e lavoro si vedono dentro Toro.
2. Toccarla mostra la richiesta e la verifica sul server. Nessun link apre la pagina: serve *Accedi*, attivo solo dopo la verifica.
3. *Accedi* chiede un codice monouso e apre la pagina. In alto restano nome e indirizzo del sito forniti da Toro. Se l'indirizzo è cambiato, l'app scarta il codice e mostra di nuovo la richiesta. Controlla il nuovo indirizzo prima di proseguire.
4. Il server controlla l’account, chiude la pagina e riprende il lavoro. L’app dice che l’accesso è riuscito solo quando la richiesta è uscita dall’elenco.

*Indietro* chiude la pagina e lascia aperta la richiesta. *Annulla* la chiude sul server, dopo una conferma. L’accesso non approva nessun invio.

## Contratto con il server

Ogni chiamata usa `Authorization: Bearer <chiave API>`. Nessun dato passa nella query.

| Operazione | Richiesta | Risultato |
| --- | --- | --- |
| Elenco | `GET /api/automations/logins` | `{"items":[{"runId","provider","origin","maskedAccount","job"}]}` |
| Codice | `POST /api/automations/logins/:runId/grant` con `{"deviceId":"…"}` | `{"grant","expiresAt","origin"}`, oppure `{"resumed":true}` se l’accesso c’è già |
| Annulla | `POST /api/automations/logins/:runId/cancel` con `{}` | Qualsiasi 2xx |
| Pagina | WSS `/api/automations/viewer` con `X-Toro-Device`, `X-Toro-Grant`, `X-Toro-Run` | Immagini JPEG in messaggi binari |

Il telefono invia `{"type":"tap","x","y"}` da 0 a 1, `{"type":"scroll","dy"}` da -800 a 800 in pixel della pagina (positivo verso il fondo), `{"type":"text","text"}` fino a 64 caratteri e `{"type":"key","key"}` con `Enter`, `Tab`, `Backspace`, `ArrowUp` o `ArrowDown`.

L’app conta anche su questi comportamenti:

- **Prima immagine.** Arriva entro 20 secondi da ogni collegamento, anche se la pagina è ferma. Fino ad allora l’app non invia nulla.
- **Dimensioni.** Al massimo 8 MB e 4096 pixel per lato. Una finestra verticale da telefono si legge senza ingrandire.
- **Ping.** Il server risponde ai ping WebSocket. L’app ne invia uno ogni 10 secondi.
- **Ritmo.** L’app manda uno scorrimento ogni 100 ms e al massimo 16 `Backspace` insieme, perché il server chiude con più di 32 invii in coda.
- **Richiesta chiusa.** `404`, `409` o `410` sul codice fanno rileggere l’elenco. Se la richiesta manca, l’app si ferma. Riprova da sola solo dopo `408`, `429`, `500`, `502` e `504`.
- **Aggiornamenti.** L’evento SSE `logins` fa rileggere elenco e notifiche.

Il codice di chiusura del WebSocket decide che cosa succede:

| Codice | Significato | App |
| --- | --- | --- |
| `1000` | Accesso completato | Rilegge l’elenco per 30 secondi, poi *Accesso riuscito* |
| `1001` | Il server si ferma | Lo dice e aspetta *Accedi* |
| `4000` | Pagina aperta altrove | Lo dice e aspetta *Accedi*, così due telefoni non se la contendono |
| `4001` | Il lavoro non aspetta più | Rilegge l’elenco, poi *Richiesta chiusa* |
| `4002` | Tempo finito | Lo dice e aspetta *Accedi* |
| `4003` | Account diverso | Lo dice e aspetta *Accedi* |
| `4004` | Browser chiuso | Lo dice e aspetta *Accedi* |
| `4005` | Accesso non ancora completo | Riapre la pagina con un nuovo codice |
| Altri, o linea caduta | | Riapre la pagina con un nuovo codice |

## Connessione

- Serve HTTPS verso un indirizzo privato: rete di casa, VPN o `100.64.0.0/10`. HTTP, indirizzi pubblici e redirect sono rifiutati prima di inviare la chiave.
- Un certificato privato approvato vale solo per il suo host e solo se la catena del server porta davvero a quel certificato, con firme e date valide.
- Se la linea cade l’app riprova dopo 1, 2, 4 e 8 secondi, ogni volta con un codice nuovo. Poi serve un altro tocco su *Accedi*.
- Passare a un’altra app chiude la pagina. Entro 5 minuti si riapre da sola al ritorno, sempre con un codice nuovo. Dopo serve *Accedi*.

## Riservatezza

Lo schermo è protetto da screenshot, registrazioni e anteprima delle app recenti. Codici, immagini e testo restano in memoria solo mentre servono e non finiscono nei log. La tastiera riceve un campo di tipo password con l’apprendimento disattivato.

**Rischio da conoscere:** le credenziali vengono scritte nel browser del server. Chi controlla il server può vederle. TalkBack non può leggere la pagina, perché è un’immagine.

## Prove

```bash
./gradlew :app:testDebugUnitTest
# Solo su un emulatore o un telefono con Toro non collegato: altrimenti il test si salta
./gradlew :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=it.toro.app.LoginFlowTest
```
