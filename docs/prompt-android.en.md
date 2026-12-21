# Toro for Android

Work in the current Toro repository as a senior Android engineer responsible for product design, interaction design, and performance. Design, implement, run, and verify the app. Communicate with me in Italian and write the app's interface in Italian. Use English identifiers in code. I want an app I would choose to open every day on a large Android phone.

## Goal

I should be able to do everything I currently do through the Telegram bot without opening Telegram. Within seconds of opening Toro, I should know who is waiting for a reply, what is due, and which decisions are holding up work. I should also be able to start writing to Toro with one tap, without having to select a project first.

Create a standalone native Android project in `android/` that opens directly in Android Studio. Use Kotlin, Jetpack Compose, a custom Material 3 theme, and the Gradle Wrapper. Keep the existing TypeScript, Fastify, and SQLite backend in place. Keep the bot, integrations, and MCP working. Leave the desktop experience for a separate phase.

## Before changing code

Read the applicable instructions, `README.md`, and `package.json`. Check the Git working tree and preserve all local changes, including untracked files. Keep tests isolated from my personal Toro instance.

Inspect `src/bot/telegram.bot.ts`, the boards and keyboards in `src/bot/`, `src/index.ts`, `src/api/server.ts`, `src/tools/registry.ts`, the services, and the tests. Cover commands, buttons, notifications, natural language requests, and multi-step workflows. Create a table in `android/docs/parity.md` with columns for the bot feature, the Android user flow, the service or API, implementation status, and tests. Identify a mobile equivalent for each Telegram-specific interaction.

Briefly explain how you will organize the screens and which flow you will build first. Then start implementing it right away. Build complete workflows, verify each increment, and continue until you reach feature parity. Avoid disconnected demo screens and controls that do nothing.

## Mobile experience

Start with four bottom navigation destinations, **Oggi**, **Chat**, **Progetti**, and **Promemoria**. Make active jobs and pending approvals accessible from both Oggi and the relevant project. Adjust the navigation if usability testing reveals a simpler path.

- **Oggi** should put decisions first. For each request, show the sender, channel, time spent waiting, why it matters, and the next useful action. Make urgent requests easy to spot even on a busy day. When everything is resolved, show the next commitment and a quick way to add something. Avoid empty counters and repetitive grids of cards.
- **Chat** should make it obvious whether I am talking to Toro in general or within a project. Keep each conversation's history, drafts, attachments, and ongoing operations separate. If I am reading earlier messages, keep my place when a reply arrives. Support sharing text, images, and documents into Toro through Android and let me choose the destination.
- **Progetti** should bring together project status, linked conversations, tasks, files, and Codex sessions. I should be able to follow a job, leave the screen, and pick up where I left off.
- **Promemoria** should prioritize quick entry in Italian, due dates, category filters, snoozing, recurrence, completion, and reopening. Offer **Annulla** for reversible actions.

Design for one-handed use on a tall phone. Keep frequent actions and the message composer within thumb reach. Use the upper part of the screen for context. Adapt the layout to the available window size using dp for dimensions and sp for text. Test with the keyboard open, camera cutouts, system bars, the back gesture, split screen, and larger fonts. Provide touch targets of at least 48 dp, readable contrast, TalkBack support, and visible alternatives to gestures.

## Visual identity and motion

Use my personal brand kit as the primary design reference. Locate the assets before defining the theme. My reference website uses General Sans for body text, Zilla Slab for headings, and Fira Code for technical details. Its light theme uses `#F2F2EB` for the background, `#16201D` for text, and `#557A16` for accents. Its dark theme uses `#0A1110` for the background, `#101C19` for surfaces, and lime `#C6F04D` with dark text. Check licenses and Android format compatibility. Report any substitutions.

Centralize semantic colors, typography, spacing, shapes, icons, and motion in the Compose theme. Give light and dark modes equal attention. Use color to guide attention. Preserve visual continuity as a request opens into its detail view, animate list changes after a task is completed, and keep the composer moving smoothly with the keyboard. Animations should be interruptible, respect system settings, and leave controls immediately responsive. Inspect screenshots and recordings, refine the design, and test again.

## First end-to-end workflow

1. A request arrives in a WhatsApp chat linked to a project. Tapping the notification opens that request with the original message and its context.
2. I edit the suggested prompt and start Codex. I can send, edit, or discard the initial acknowledgment to the sender.
3. I follow the progress, close the app, and reopen it. I can find the correct session and its result.
4. I review the suggested reply, check the recipient, channel, and attachments, edit the text, and confirm the send. A double tap or a decision already made through Telegram must never cause a duplicate send.

Also cover briefings, memory, goals, email and attachments, snoozed and muted alerts, priority rules, chat-to-project links, context management, individual and group approvals, models, tools, and every other workflow identified in the parity table. Clearly distinguish muting a chat from excluding it from tracking, which deletes its stored history. Explain the consequences before asking for confirmation.

## Backend and reliability

Reuse Toro's services. Pay particular attention to project context and attachments in `POST /api/chat`, editing proposals, notifications wired to the bot in `src/index.ts`, and stopping Codex. When stopping a session, verify the ID of the displayed turn so an old notification cannot interrupt a newer turn. Extract shared logic from the bot where necessary. Add authenticated, backward-compatible APIs with tests. Call the backend directly instead of sending commands to the Telegram bot.

Provide first-run setup for the private server address and authenticated access. Protect credentials using Android Keystore. Keep secrets out of the APK, logs, and repository. Show drafts before sending and enforce authorization on the server. Handle expired actions, conflicts, lost connectivity, and missing responses. If an operation's outcome is uncertain, check its status before retrying.

Use real-time updates while the app is open and Android notifications when the screen is off. Respect priority rules and quiet hours. Use opaque identifiers for external push notifications. If push credentials are missing, keep Telegram available and explain what remains to be configured. Catch up on missed events when the app reopens. Avoid permanent background connections and aggressive polling.

## Measurable performance

Use immutable state, ViewModels, coroutines, and Flow where appropriate. Keep network calls, database work, parsing, and expensive image processing off the main thread. Page through message history, use stable item keys, and limit recomposition during updates. Display locally available data quickly and indicate when it is stale. Restore drafts and reading position after process recreation.

Aim for smooth interaction at 120 Hz when the device supports it. Set up [Macrobenchmark](https://developer.android.com/topic/performance/benchmarking/macrobenchmark-metrics) tests on an optimized build for cold startup, scrolling through a long conversation, opening an alert, and receiving live updates while scrolling. Use reproducible test data. On the physical phone, set an initial scrolling target of P95 `frameOverrunMs` ≤ 0 ms. Also report P99, time to first useful content, device, observed refresh rate, and number of runs. Fix measured bottlenecks. If the phone is unavailable, leave runnable benchmarks and identify the measurements still needed.

## Tools, testing, and delivery

You may download and install the Android CLI, JDK, SDK, ADB, and other necessary tools. Follow local guidelines and use official sources. Check architecture, disk space, versions, licenses, and compatibility first. Prefer per-user installations and verify published checksums where available. Pin compatible versions in the project.

Check the host operating system and CPU architecture. Review the [CLI packages](https://developer.android.com/tools/agents/android-cli/download) and [emulator requirements](https://developer.android.com/studio/install) before downloading. Use a compatible emulator when helpful, an available test device, or an already authorized build environment. If the host limits compilation or emulation, complete all independent checks and provide reproducible commands for a compatible host.

Use temporary databases, fictional accounts, and test doubles for external integrations. Never send real messages or modify personal data during tests. Run backend type checks and tests, Gradle builds, lint, unit tests, Compose UI tests, and integration tests. Cover project switching, restarts, network loss, concurrent approvals, expired actions, stale notifications, dark mode, and large text.

Deliver the code, the updated parity table, a README with build commands and setup instructions, the path to the generated test APK, actual app screenshots using fictional data, and performance results. Clearly distinguish completed checks from anything still unverified. Resolve reproducible issues before finishing.
