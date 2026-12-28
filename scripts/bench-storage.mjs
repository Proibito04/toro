// Run with node --import tsx scripts/bench-storage.mjs. Uses only synthetic in-memory data.
import { performance } from "node:perf_hooks";
import { AutomationStore } from "../src/automations/store.ts";
import { Supervision } from "../src/automations/supervision/index.ts";
import { createDatabase } from "../src/db/client.ts";
import { ConversationService } from "../src/services/conversation.service.ts";
import { JobTrackerService } from "../src/services/job-tracker.service.ts";
import { LinkService } from "../src/services/link.service.ts";
import { describeMonitoredChats, TriageQueueStore } from "../src/services/triage-queue.ts";

const db = createDatabase(":memory:");
const { sqlite } = db;
const chats = new ConversationService(db);
const queue = new TriageQueueStore(db, 60_000);
const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const measure = (work, times) => {
  const samples = [];
  for (let i = 0; i <= times; i++) {
    const start = performance.now();
    work();
    if (i) samples.push(performance.now() - start);
  }
  return median(samples).toFixed(2);
};

try {
  sqlite.exec(`
    INSERT INTO projects (id, slug, name, root_path, created_at, updated_at)
      VALUES ('p', 'p', 'Project', '/synthetic', '2020', '2020');
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100)
    INSERT INTO conversations (id, source, external_id, title, created_at, updated_at)
      SELECT 'c'||i, 'whatsapp', i, 'Chat '||i, '2020', '2020' FROM n;
    INSERT INTO project_links (id, project_id, conversation_id, created_at)
      SELECT 'l'||id, 'p', id, '2020' FROM conversations;
    INSERT INTO triage_runs (id, link_id, message_count, verdict, window_started_at, created_at)
      SELECT 'r'||id, id, 1, 'silent', '2020', '2020' FROM project_links;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO messages (id, conversation_id, role, content, created_at, sent_at)
      SELECT 'm'||i, 'c'||(1+i%100), 'member', 'Synthetic message '||i, '2020', '2020' FROM n;
  `);
  const monitor = measure(() => {
    if (describeMonitoredChats(chats, queue).length !== 100) throw Error("Incomplete monitor");
  }, 15);
  // Roll back each sample to keep the workload identical.
  const prune = measure(() => {
    sqlite.exec("BEGIN");
    try {
      const { changes } = sqlite.prepare("DELETE FROM messages WHERE rowid <= 250").run();
      if (changes !== 250) throw Error("Incomplete deletion");
    } finally {
      sqlite.exec("ROLLBACK");
    }
  }, 5);
  console.log(`Median ms, 100 monitored chats: ${monitor}, delete 250 of 5000 messages: ${prune}`);

  sqlite.exec("UPDATE conversations SET summary = printf('%4096s', 'summary')");
  const links = new LinkService(db, chats, {});
  const search = measure(() => {
    const matches = links.findChatCandidates("Chat");
    if (matches.length !== 8 || matches.some(match => match.linkedProjects[0] !== "p")) throw Error("Incomplete search");
  }, 15);
  console.log(`Median ms, search 100 linked chats with 4 KiB summaries: ${search}`);

  const store = new AutomationStore(db);
  const { id, revision } = store.create({
    name: "Synthetic history", handler: "heartbeat", version: 1, mode: "live", trigger: { kind: "manual" }, parameters: {},
  }, null);
  store.setState(id, revision, "resume");
  for (let i = 0; i < 20; i++) store.admit(id, revision, String(i));
  sqlite.exec(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 1000)
    INSERT INTO automation_run_events (run_id, at, attempt, kind, code, actor)
      SELECT id, created_at, attempts, 'browser', 'page_changed', 'worker' FROM automation_runs CROSS JOIN n;
    UPDATE automation_runs SET step = 'heartbeat', status = 'succeeded';
    DELETE FROM automation_dispatches;
  `);
  const supervision = new Supervision(db, {}, new JobTrackerService(), () => null);
  try {
    const history = measure(() => {
      const { history } = supervision.list();
      if (history.length !== 20 || history.some(run => !run.step?.ref || !run.seq)) throw Error("Incomplete history");
    }, 15);
    console.log(`Median ms, 20 successful runs with 1000 browser events each: ${history}`);
  } finally {
    supervision.close();
  }
} finally {
  db.close();
}
