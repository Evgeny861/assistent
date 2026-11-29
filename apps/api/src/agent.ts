import type { Database } from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { deleteCategory, ensureCategory, findCategory, renameCategory, validCategoryName } from './categories.js';

// V1 executor: explicit allowlist, owner-scoped SQL, no shell/HTTP/code execution.
export type AgentCandidate = { id: string; title: string; status: string; category: string | null; updated_at: string };
export function agentCandidates(db: Database, owner: string): AgentCandidate[] {
  return db.prepare(`SELECT id, title, status, NULLIF(project, 'Inbox') AS category, updated_at
    FROM entries WHERE owner_id = ? ORDER BY created_at DESC LIMIT 40`).all(owner) as AgentCandidate[];
}
export function findEntries(db: Database, owner: string, query: string): AgentCandidate[] {
  const words = query.normalize('NFKC').toLocaleLowerCase('ru').trim().split(/\s+/u).filter(Boolean);
  if (!words.length || words.join(' ').length > 180) return [];
  // Read-only and bounded. Every token must occur in the record's own text/category.
  return agentCandidates(db, owner).filter((entry) => {
    const text = `${entry.title} ${entry.category ?? ''}`.normalize('NFKC').toLocaleLowerCase('ru');
    return words.every((word) => text.includes(word));
  }).slice(0, 8);
}
export type AgentUpdate = { entryId: string; status?: 'inbox' | 'active' | 'done' | 'archived'; category?: string | null };
export type AgentResult =
  | { action: 'updated'; title: string; status: string; category: string | null }
  | { action: 'created_category'; name: string }
  | { action: 'cancelled_reminder'; entryId: string }
  | { action: 'rescheduled_reminder'; entryId: string; title: string; dueAt: number; timeZone: string }
  | { action: 'renamed_category'; name: string }
  | { action: 'deleted_category'; name: string }
  | { action: 'stale' | 'missing' | 'invalid' };
export function createCategoryAction(db: Database, owner: string, name: string): AgentResult {
  if (!validCategoryName(name)) return { action: 'invalid' };
  const category = ensureCategory(db, owner, name);
  return { action: 'created_category', name: category.name };
}
export function updateEntryAction(db: Database, owner: string, action: AgentUpdate, expectedUpdatedAt: string | undefined): AgentResult {
  if ((!action.status && action.category === undefined) || expectedUpdatedAt === undefined) return { action: 'invalid' };
  if (action.category !== undefined && action.category !== null && !validCategoryName(action.category)) return { action: 'invalid' };
  const entry = db.prepare('SELECT id, title, status, category_id, project, updated_at FROM entries WHERE owner_id = ? AND id = ?')
    .get(owner, action.entryId) as { id: string; title: string; status: string; category_id: string | null; project: string; updated_at: string } | undefined;
  if (!entry) return { action: 'missing' };
  if (entry.updated_at !== expectedUpdatedAt) return { action: 'stale' };
  let categoryId = entry.category_id;
  let categoryName = entry.project;
  if (action.category !== undefined) {
    const category = action.category ? findCategory(db, owner, action.category) ?? ensureCategory(db, owner, action.category) : undefined;
    categoryId = category?.id ?? null;
    categoryName = category?.name ?? 'Inbox';
  }
  const now = new Date().toISOString();
  const changed = db.prepare(`UPDATE entries SET status = ?, category_id = ?, project = ?,
      manual_fields = json_patch(manual_fields, ?), updated_at = ?
      WHERE owner_id = ? AND id = ? AND updated_at = ?`)
    .run(action.status ?? entry.status, categoryId, categoryName,
      action.category === undefined ? '{}' : '{"category_id":true,"project":true}', now, owner, action.entryId, expectedUpdatedAt);
  if (!changed.changes) return { action: 'stale' };
  return { action: 'updated', title: entry.title, status: action.status ?? entry.status,
    category: categoryName === 'Inbox' ? null : categoryName };
}

export type AgentWriteStep =
  | { tool: 'create_category'; name: string }
  | { tool: 'update_entry'; entryId: string; status?: 'inbox' | 'active' | 'done' | 'archived'; category?: string | null }
  | { tool: 'cancel_reminder'; entryId: string }
  | { tool: 'reschedule_reminder'; entryId: string; dueAt: number }
  | { tool: 'rename_category'; from: string; to: string }
  | { tool: 'delete_category'; name: string };
export const AGENT_MAX_STEPS = 6;
export const AGENT_CONFIRM_TTL_MS = 15 * 60_000;
export const TOOL_REGISTRY = Object.freeze({
  find_entries: { readOnly: true, requiresApproval: false },
  create_category: { readOnly: false, requiresApproval: true },
  update_entry: { readOnly: false, requiresApproval: true },
  cancel_reminder: { readOnly: false, requiresApproval: true },
  reschedule_reminder: { readOnly: false, requiresApproval: true },
  rename_category: { readOnly: false, requiresApproval: true },
  delete_category: { readOnly: false, requiresApproval: true },
} as const);

export type ReminderCandidate = {
  entryId: string; title: string; dueAt: number; status: string; timeZone: string;
};
export function reminderCandidates(db: Database, owner: string): ReminderCandidate[] {
  return db.prepare(`SELECT r.entry_id AS entryId, e.title, r.due_at AS dueAt,
      r.status, r.time_zone AS timeZone
    FROM reminders r JOIN entries e ON e.id = r.entry_id AND e.owner_id = r.owner_id
    WHERE r.owner_id = ? AND r.status IN ('pending', 'failed') ORDER BY r.due_at LIMIT 20`)
    .all(owner) as ReminderCandidate[];
}
export type ReminderVersion = { dueAt: number; status: string };
export function executeStep(db: Database, owner: string, step: AgentWriteStep,
  versionById: Record<string, string>, reminderVersions: Record<string, ReminderVersion> = {}): AgentResult {
  if (!Object.hasOwn(TOOL_REGISTRY, step.tool) || TOOL_REGISTRY[step.tool].readOnly) return { action: 'invalid' };
  if (step.tool === 'reschedule_reminder') {
    const previous = reminderVersions[step.entryId];
    if (!previous || !Number.isSafeInteger(step.dueAt) || step.dueAt <= Date.now()) return { action: 'invalid' };
    // Compare-and-swap: no race with an already sending reminder, a changed
    // schedule, a closed entry, or a different owner's record.
    const updated = db.prepare(`UPDATE reminders SET status = 'pending', due_at = ?,
        next_attempt_at = ?, lease_until = NULL, attempts = 0, telegram_message_id = NULL
      WHERE entry_id = ? AND owner_id = ? AND status = ? AND due_at = ?
        AND status IN ('sent', 'pending', 'failed')
        AND EXISTS (SELECT 1 FROM entries e WHERE e.id = reminders.entry_id
          AND e.owner_id = ? AND e.status IN ('inbox', 'active'))`)
      .run(step.dueAt, step.dueAt, step.entryId, owner, previous.status, previous.dueAt, owner);
    if (!updated.changes) return { action: 'stale' };
    const row = db.prepare(`SELECT e.title, r.time_zone AS timeZone
      FROM reminders r JOIN entries e ON e.id = r.entry_id AND e.owner_id = r.owner_id
      WHERE r.entry_id = ? AND r.owner_id = ?`).get(step.entryId, owner) as { title: string; timeZone: string };
    return { action: 'rescheduled_reminder', entryId: step.entryId,
      title: row.title, dueAt: step.dueAt, timeZone: row.timeZone };
  }
  if (step.tool === 'create_category') return createCategoryAction(db, owner, step.name);
  if (step.tool === 'update_entry') return updateEntryAction(db, owner, step, versionById[step.entryId]);
  if (step.tool === 'rename_category') {
    const category = findCategory(db, owner, step.from);
    if (!category) return { action: 'missing' };
    const status = renameCategory(db, owner, category.id, step.to);
    return status === 'ok' ? { action: 'renamed_category', name: step.to } : { action: 'invalid' };
  }
  if (step.tool === 'delete_category') {
    const category = findCategory(db, owner, step.name);
    if (!category) return { action: 'missing' };
    return deleteCategory(db, owner, category.id)
      ? { action: 'deleted_category', name: category.name } : { action: 'stale' };
  }
  const removed = db.prepare(`UPDATE reminders SET status = 'cancelled', next_attempt_at = 0, lease_until = NULL
    WHERE entry_id = ? AND owner_id = ? AND status IN ('pending', 'failed')`).run(step.entryId, owner);
  return removed.changes ? { action: 'cancelled_reminder', entryId: step.entryId } : { action: 'stale' };
}
export type AgentPlanResult = AgentResult | { action: 'batch'; steps: AgentResult[] } | { action: 'expired' };
class PlanAborted extends Error { constructor(readonly result: AgentResult) { super(result.action); } }
export function executePlan(db: Database, owner: string, steps: AgentWriteStep[], versions: Record<string, string>,
  reminderVersions: Record<string, ReminderVersion> = {}): AgentPlanResult {
  if (!steps.length || steps.length > AGENT_MAX_STEPS) return { action: 'invalid' };
  try {
    const done = db.transaction(() => steps.map((step) => {
      const result = executeStep(db, owner, step, versions, reminderVersions);
      if (result.action === 'missing' || result.action === 'stale' || result.action === 'invalid') throw new PlanAborted(result);
      return result;
    }))();
    return { action: 'batch', steps: done };
  } catch (error) {
    if (error instanceof PlanAborted) return error.result;
    throw error;
  }
}
export function logAgentAction(db: Database, owner: string, revision: string, action: string, payload: unknown, result: AgentPlanResult): void {
  db.prepare(`INSERT INTO agent_action_log (id, owner_id, revision, action, payload, outcome, summary, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), owner, revision, action,
    JSON.stringify(payload), result.action, JSON.stringify(result), new Date().toISOString());
}
export function logConversation(db: Database, owner: string, direction: 'user' | 'assistant', message: string, contextMessage?: string): void {
  db.prepare(`INSERT INTO agent_conversation_log (id, owner_id, direction, message, context_message, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(randomUUID(), owner, direction, message.slice(0, 4096), contextMessage?.slice(0, 600) ?? null,
    new Date().toISOString());
}
export function recentAgentActions(db: Database, owner: string) {
  return db.prepare(`SELECT id, revision, action, outcome, summary, created_at
    FROM agent_action_log WHERE owner_id = ? ORDER BY created_at DESC LIMIT 30`).all(owner);
}
