import { isTelegramUserAllowed } from './auth.js';
import type { Database } from 'better-sqlite3';
import type { Routing } from './llmProvider.js';

// All current sources used in provider prompts. Logs are write-only for inference.
const inputs = ['entries', 'categories', 'reminders', 'telegram_drafts', 'telegram_search_results'];

export function migratePolicy(db: Database) {
  db.exec(`CREATE TABLE ai_scope (
    owner_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, blocked INTEGER NOT NULL
  )`);
  for (const table of inputs) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN data_policy TEXT NOT NULL DEFAULT 'local-only'
        CHECK(data_policy IN ('local-only','cloud-eligible'));
      INSERT OR IGNORE INTO ai_scope SELECT DISTINCT owner_id,1,1 FROM ${table};
      CREATE TRIGGER ${table}_owner BEFORE UPDATE ON ${table}
        WHEN NEW.owner_id IS NOT OLD.owner_id OR
          (OLD.data_policy='local-only' AND NEW.data_policy!='local-only')
        BEGIN SELECT RAISE(ABORT,'Invalid policy change'); END;`);
    for (const event of ['INSERT','UPDATE','DELETE']) {
      const row = event === 'DELETE' ? 'OLD' : 'NEW';
      db.exec(`CREATE TRIGGER ${table}_policy_${event} AFTER ${event} ON ${table}
        BEGIN
          INSERT INTO ai_scope VALUES (${row}.owner_id,1,${row}.data_policy!='cloud-eligible')
          ON CONFLICT(owner_id) DO UPDATE SET epoch=epoch+1, blocked=max(blocked,excluded.blocked);
        END;`);
    }
  }
}

export function configurePolicy(db: Database) {
  db.function('ai_policy', (owner: unknown) => {
    if (typeof owner !== 'string' || !/^[1-9][0-9]*$/.test(owner) || !isTelegramUserAllowed(owner) ||
        owner !== process.env.AI_CLOUD_OWNER_ID ||
        ![undefined,'auto'].includes(process.env.AI_PROVIDER_POLICY)) return 'local-only';
    return 'cloud-eligible';
  });
  // Connection-local restriction also covers edits, confirmation and derived writes.
  for (const table of inputs) for (const event of ['INSERT', 'UPDATE']) db.exec(`CREATE TEMP TRIGGER tighten_${table}_${event}
    AFTER ${event} ON main.${table} WHEN NEW.data_policy='cloud-eligible'
    AND (ai_policy(NEW.owner_id)='local-only' OR EXISTS (SELECT 1 FROM ai_scope WHERE owner_id=NEW.owner_id AND blocked=1))
    BEGIN UPDATE ${table} SET data_policy='local-only' WHERE rowid=NEW.rowid; END;`);
}

// Pin before gathering context. Even delete + reinsert changes the epoch.
export function pinPolicy(db: Database, owner: string, route: Routing = {}): Routing {
  const read = db.prepare("SELECT epoch FROM ai_scope WHERE owner_id=? AND blocked=0 AND ai_policy(owner_id)='cloud-eligible'").pluck();
  const epoch = read.get(owner);
  return { ...route, permitted: () => Number.isSafeInteger(epoch) &&
    (!route.permitted || route.permitted() === true) && read.get(owner) === epoch };
}
