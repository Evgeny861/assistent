import { dialogSchema } from './cloudDialog.js';
import { turnPolicySchema } from './turnPolicy.js';
import { topicSchema } from './conversationTopic.js';
import { importantDateSchema } from './importantDates.js';
import { migrateMemory } from './memory.js';
import { localJobSchema } from './localJobs.js';
import { configurePolicy, migratePolicy } from './dataPolicy.js';
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Classification, Classifier } from './classifier.js';
import { categoryKey, ensureCategory, validCategoryName } from './categories.js';

const file = process.env.DB_PATH || './data/ideaflow.db';
mkdirSync(dirname(file), { recursive: true });
export const db = new Database(file);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

// Versioned schema migrations. Each runs once, tracked in schema_migrations.
type Migration = { version: number; up: () => void };
const migrations: Migration[] = [
  {
    version: 1,
    up: () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS entries (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          original_text TEXT NOT NULL,
          title TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'note',
          project TEXT NOT NULL DEFAULT 'Inbox',
          status TEXT NOT NULL DEFAULT 'active',
          tags TEXT NOT NULL DEFAULT '[]',
          ai_state TEXT NOT NULL DEFAULT 'pending',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_entries_owner_created ON entries(owner_id, created_at DESC);
      `);
    },
  },
  {
    // Align with the planned data model: original_text is the immutable capture text.
    // Also add the owner+kind and owner+status indices from the plan.
    version: 2,
    up: () => {
      const hasText = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='entries'").get();
      if (!hasText) return;
      const cols = db.prepare('PRAGMA table_info(entries)').all() as { name: string }[];
      if (cols.some((c) => c.name === 'text') && !cols.some((c) => c.name === 'original_text')) {
        db.exec('ALTER TABLE entries RENAME COLUMN text TO original_text');
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_entries_owner_kind ON entries(owner_id, kind);
        CREATE INDEX IF NOT EXISTS idx_entries_owner_status ON entries(owner_id, status);
      `);
    },
  },
  {
    // AI retry/recovery bookkeeping. Empty next_ai_at = due now.
    version: 3,
    up: () => {
      const cols = db.prepare('PRAGMA table_info(entries)').all() as { name: string }[];
      if (!cols.some((c) => c.name === 'ai_attempts')) db.exec('ALTER TABLE entries ADD COLUMN ai_attempts INTEGER NOT NULL DEFAULT 0');
      if (!cols.some((c) => c.name === 'next_ai_at')) db.exec('ALTER TABLE entries ADD COLUMN next_ai_at TEXT NOT NULL DEFAULT \'\'');
    },
  },
  {
    // Telegram update dedup: guarantees at-most-once entry creation per update id
    // across process restarts (long polling redelivers updates before ack timeout).
    version: 4,
    up: () => {
      db.exec('CREATE TABLE IF NOT EXISTS tg_updates (update_id INTEGER PRIMARY KEY, processed_at TEXT NOT NULL)');
    },
  },
  {
    version: 5,
    up: () => {
      db.exec(`
        ALTER TABLE entries ADD COLUMN manual_fields TEXT NOT NULL DEFAULT '{}';
        ALTER TABLE entries ADD COLUMN classification_source TEXT;
        -- Older pending rows that changed may contain manual edits. Preserve all their existing fields.
        UPDATE entries SET manual_fields = '{"title":true,"kind":true,"project":true,"tags":true}'
          WHERE ai_state = 'pending' AND updated_at <> created_at;
      `);
    },
  },
  {
    version: 6,
    up: () => {
      db.exec(`
        CREATE TABLE telegram_drafts (
          owner_id TEXT PRIMARY KEY,
          revision TEXT NOT NULL,
          message_id INTEGER,
          state TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 7,
    up: () => {
      db.exec(`
        CREATE TABLE reminders (
          entry_id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
          owner_id TEXT NOT NULL,
          chat_id INTEGER NOT NULL,
          due_at INTEGER NOT NULL,
          time_zone TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK(status IN ('pending', 'sending', 'sent', 'failed', 'cancelled')),
          next_attempt_at INTEGER NOT NULL,
          lease_until INTEGER,
          attempts INTEGER NOT NULL DEFAULT 0,
          telegram_message_id INTEGER
        );
        CREATE INDEX idx_reminders_poll ON reminders(status, next_attempt_at, lease_until);
        CREATE INDEX idx_reminders_owner ON reminders(owner_id, status, due_at);
        CREATE TRIGGER cancel_closed_entry_reminder AFTER UPDATE OF status ON entries
        WHEN NEW.status IN ('done', 'archived')
        BEGIN
          UPDATE reminders SET status = 'cancelled'
          WHERE entry_id = NEW.id AND status IN ('pending', 'sending', 'failed');
        END;
      `);
    },
  },
  {
    // V1: real, owner-scoped categories. Preserve old project labels as data.
    version: 8,
    up: () => {
      db.exec(`
        CREATE TABLE categories (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          name TEXT NOT NULL,
          normalized_name TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(owner_id, normalized_name)
        );
        ALTER TABLE entries ADD COLUMN category_id TEXT REFERENCES categories(id) ON DELETE SET NULL;
        CREATE INDEX idx_entries_owner_category ON entries(owner_id, category_id);
      `);
      const previous = db.prepare("SELECT DISTINCT owner_id, project FROM entries WHERE project != 'Inbox'")
        .all() as { owner_id: string; project: string }[];
      for (const row of previous) {
        if (!validCategoryName(row.project)) continue;
        const category = ensureCategory(db, row.owner_id, row.project);
        db.prepare('UPDATE entries SET category_id = ?, project = ? WHERE owner_id = ? AND project = ?')
          .run(category.id, category.name, row.owner_id, row.project);
      }
    },
  },
  {
    // Auditable V1 agent actions and durable, owner-scoped dialogue events.
    version: 9,
    up: () => db.exec(`
      CREATE TABLE agent_action_log (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, revision TEXT NOT NULL,
        action TEXT NOT NULL, payload TEXT NOT NULL, outcome TEXT NOT NULL,
        summary TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX idx_agent_log_owner_created ON agent_action_log(owner_id, created_at DESC);
      CREATE TABLE agent_conversation_log (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, direction TEXT NOT NULL,
        message TEXT NOT NULL, context_message TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX idx_agent_conversation_owner_created ON agent_conversation_log(owner_id, created_at DESC);
    `),
  },
  {
    version: 10,
    up: () => db.exec(`
      CREATE TABLE telegram_search_results (
        chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        owner_id TEXT NOT NULL,
        entry_id TEXT REFERENCES entries(id) ON DELETE SET NULL,
        PRIMARY KEY (chat_id, message_id)
      );
      CREATE INDEX idx_telegram_search_results_entry ON telegram_search_results(entry_id);
    `),
  },
  {
    version: 11,
    up: () => db.exec(`
      UPDATE entries SET status = 'active', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE status = 'inbox';
      UPDATE entries SET status = 'archived', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE status = 'done';
      DELETE FROM telegram_drafts
      WHERE EXISTS (
        SELECT 1 FROM json_tree(telegram_drafts.state)
        WHERE key = 'status' AND value IN ('inbox', 'done')
      );

      DROP TRIGGER cancel_closed_entry_reminder;
      CREATE TRIGGER cancel_closed_entry_reminder AFTER UPDATE OF status ON entries
      WHEN NEW.status = 'archived'
      BEGIN
        UPDATE reminders SET status = 'cancelled'
        WHERE entry_id = NEW.id AND status IN ('pending', 'sending', 'failed');
      END;
      CREATE TRIGGER enforce_entry_status_on_insert BEFORE INSERT ON entries
      WHEN NEW.status NOT IN ('active', 'archived')
      BEGIN
        SELECT RAISE(ABORT, 'Invalid entry status');
      END;
      CREATE TRIGGER enforce_entry_status_on_update BEFORE UPDATE OF status ON entries
      WHEN NEW.status NOT IN ('active', 'archived')
      BEGIN
        SELECT RAISE(ABORT, 'Invalid entry status');
      END;
    `),
  },
  { version: 12, up: () => migratePolicy(db) },
  { version: 13, up: () => db.exec(localJobSchema) },
  { version: 14, up: () => db.exec(`
    CREATE TABLE classifier_worker_mode (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      mode TEXT NOT NULL CHECK(mode IN ('legacy','test-local'))
    ) STRICT;
    INSERT INTO classifier_worker_mode SELECT 1,'test-local'
      WHERE EXISTS (SELECT 1 FROM local_jobs WHERE task='classifier');
  `) },
  { version: 15, up: () => migrateMemory(db) },
  { version: 16, up: () => db.exec(importantDateSchema) },
  { version: 17, up: () => db.exec(topicSchema) },
  { version: 18, up: () => db.exec(turnPolicySchema) },
  { version: 19, up: () => db.exec(dialogSchema) },
];
function migrate() {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const apply = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)');
  const tx = db.transaction(() => {
    for (const m of migrations) {
      const done = db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(m.version);
      if (!done) { m.up(); apply.run(m.version, new Date().toISOString()); }
    }
  });
  tx();
}
migrate();
configurePolicy(db);

export type Entry = {
  id: string; owner_id: string; original_text: string; title: string;
  kind: string; project: string; category_id: string | null; status: string; tags: string;
  ai_state: string; classification_source: Classifier['name'] | 'cloud-mock' | null; created_at: string; updated_at: string;
};
const INSERT_SQL = `INSERT INTO entries (id,owner_id,original_text,title,kind,project,status,tags,ai_state,classification_source,created_at,updated_at,category_id,data_policy)
  VALUES (@id,@owner_id,@original_text,@title,@kind,@project,@status,@tags,@ai_state,@classification_source,@created_at,@updated_at,@category_id,CASE WHEN @private THEN 'local-only' ELSE ai_policy(@owner_id) END)`;
const SELECT_SQL = `SELECT e.id, e.owner_id, e.original_text, e.title, e.kind, e.project, e.category_id, e.status, e.tags,
  e.ai_state, e.classification_source, e.created_at, e.updated_at,
  r.due_at AS reminder_due_at, r.time_zone AS reminder_time_zone, r.status AS reminder_status
  FROM entries e LEFT JOIN reminders r ON r.entry_id = e.id WHERE e.owner_id = ? ORDER BY e.created_at DESC`;
type EntryWithReminder = Entry & {
  reminder_due_at: number | null;
  reminder_time_zone: string | null;
  reminder_status: string | null;
};
export function listEntries(owner: string): EntryWithReminder[] {
  return db.prepare(SELECT_SQL).all(owner) as EntryWithReminder[];
}
export function addEntry(
  owner: string,
  text: string,
  database = db,
  completed?: { classification: Classification; source: Classifier['name'] },
  privateOnly = false,
): Entry {
  const now = new Date().toISOString();
  const classification = completed?.classification;
  const entry: Entry = {
    id: randomUUID(), owner_id: owner, original_text: text,
    title: classification?.title ?? text.trim().slice(0, 90),
    kind: classification?.kind ?? 'note', project: classification?.project ?? 'Inbox', category_id: null,
    status: 'active', tags: JSON.stringify(classification?.tags ?? []),
    ai_state: completed ? 'done' : 'pending', classification_source: completed?.source ?? null,
    created_at: now, updated_at: now,
  };
  // A category may only be created by an explicit user action or by confirming
  // a Telegram draft. A pending HTTP capture is not permission to create one.
  if (completed?.classification.project && validCategoryName(completed.classification.project)) {
    const existing = database.prepare('SELECT id, name FROM categories WHERE owner_id = ? AND normalized_name = ?')
      .get(owner, categoryKey(completed.classification.project)) as { id: string; name: string } | undefined;
    if (existing) { entry.category_id = existing.id; entry.project = existing.name; }
  }
  database.prepare(INSERT_SQL).run({ ...entry, private: Number(privateOnly) });
  return entry;
}
export function closeDb() {
  try { db.close(); } catch { /* already closed */ }
}
