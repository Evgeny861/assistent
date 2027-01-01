import type { Database } from 'better-sqlite3';
import { planReminder, reminderWallTime } from './reminderTime.js';

export type ReferencedReminder = {
  entryId: string;
  title: string;
  originalText: string;
  dueAt: number;
  timeZone: string;
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';
  entryStatus: string;
  telegramMessageId: number | null;
};
export type ReminderReference =
  | { kind: 'match'; reminder: ReferencedReminder }
  | { kind: 'ambiguous' }
  | { kind: 'none' };

const canonical = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ru')
  .replace(/ё/gu, 'е').replace(/[\p{P}\p{S}]+/gu, ' ').replace(/\s+/gu, ' ').trim();

function quoteLines(text: string) {
  return text.split(/\r?\n/u).map((line) => canonical(line.replace(/^\s*🔔\s*/u, ''))).filter(Boolean);
}

export function saveSearchReference(db: Database, owner: string, chatId: number, messageId: number, entryId: string | null) {
  db.prepare(`INSERT INTO telegram_search_results (owner_id, chat_id, message_id, entry_id, data_policy)
    VALUES (?, ?, ?, (SELECT id FROM entries WHERE id = ? AND owner_id = ?), ai_policy(?))`)
    .run(owner, chatId, messageId, entryId, owner, owner);
}

export function findSearchReference(db: Database, owner: string, chatId: number, messageId?: number) {
  if (messageId === undefined) return undefined;
  return db.prepare(`SELECT e.id, e.title, e.status, NULLIF(e.project, 'Inbox') AS category, e.updated_at
    FROM telegram_search_results s LEFT JOIN entries e ON e.id = s.entry_id AND e.owner_id = s.owner_id
    WHERE s.owner_id = ? AND s.chat_id = ? AND s.message_id = ?`).get(owner, chatId, messageId) as
      { id: string; title: string; status: string; category: string | null; updated_at: string } | { id: null } | undefined;
}

export function findReferencedEntries(db: Database, owner: string, quotedText: string) {
  const lines = quoteLines(quotedText);
  if (!lines.length) return [];
  const entries = db.prepare(`SELECT id, title, original_text AS originalText, status,
      NULLIF(project, 'Inbox') AS category, updated_at
    FROM entries WHERE owner_id = ? ORDER BY created_at DESC LIMIT 5000`).all(owner) as
      { id: string; title: string; originalText: string; status: string; category: string | null; updated_at: string }[];
  return entries.filter((entry) => [entry.title, entry.originalText].some((value) => {
    const label = canonical(value);
    // Telegram search messages contain "• Title — Category (Status)". Match
    // the whole displayed label, not a title substring: same-title records
    // in different categories must not be silently mixed up.
    const displayed = canonical(`${entry.title} — ${entry.category ?? 'Без категории'}`);
    return label.length >= 8 && lines.some((line) =>
      line === label || line === displayed || line.startsWith(displayed + ' '));
  })).slice(0, 3);
}

// Forwarded Telegram messages normally don't carry the original message ID.
// In that case compare the actual quoted lines to owner-scoped saved records.
// No fuzzy first-hit behaviour: collisions must be clarified by the user.
export function resolveReminderReference(
  db: Database, owner: string, chatId: number, messageId?: number, quotedText?: string,
): ReminderReference {
  const rows = db.prepare(`SELECT r.entry_id AS entryId, e.title, e.original_text AS originalText,
      r.due_at AS dueAt, r.time_zone AS timeZone, r.status, e.status AS entryStatus,
      r.telegram_message_id AS telegramMessageId
    FROM reminders r JOIN entries e ON e.id = r.entry_id AND e.owner_id = r.owner_id
    WHERE r.owner_id = ? AND r.chat_id = ?`).all(owner, chatId) as ReferencedReminder[];
  const search = findSearchReference(db, owner, chatId, messageId);
  if (search) {
    const reminder = rows.find((row) => row.entryId === search.id);
    return reminder ? { kind: 'match', reminder } : { kind: 'none' };
  }
  if (messageId != null) {
    const found = rows.filter((row) => row.telegramMessageId === messageId);
    if (found.length === 1) return { kind: 'match', reminder: found[0] };
    if (found.length > 1) return { kind: 'ambiguous' };
  }
  if (!quotedText?.trim()) return { kind: 'none' };
  const references = findReferencedEntries(db, owner, quotedText);
  if (references.length > 1) return { kind: 'ambiguous' };
  const linked = rows.find((row) => row.entryId === references[0]?.id);
  return linked ? { kind: 'match', reminder: linked } : { kind: 'none' };
}

export function isRescheduleRequest(text: string) {
  return /(?:^|[\s,.!?])(?:перенес[иь]|перенести|перенесём|перенесем|отложи|отложить|сдвинь|сдвинуть|передвинь|передвинуть|переставь|переставить|поменяй\s+(?:дату|время)|измени\s+(?:дату|время))(?=$|[\s,.!?])/iu.test(text)
    || /^(?:(?:давай|лучше|поставь)\s+)?на\s+(?:сегодня|завтра|послезавтра|\d{1,2}[./]\d{2})(?=$|[\s,.!?])/iu.test(text)
    || /^(?:напомни|напоминай)\s+(?:(?:снова|еще|ещё|об этом)\s+)?(?:на\s+)?(?:сегодня|завтра|послезавтра)(?=$|[\s,.!?])/iu.test(text);
}

export function proposeReschedule(text: string, sentAt: number, reminder: ReferencedReminder) {
  const previous = reminderWallTime(reminder.dueAt, reminder.timeZone);
  const result = planReminder(text, sentAt, reminder.timeZone,
    { ...previous, title: reminder.title, timeZone: reminder.timeZone, dueAt: reminder.dueAt }, { scheduleOnly: true });
  return result.question || !result.draft.dueAt || result.draft.dueAt === reminder.dueAt
    ? { question: result.question ?? 'На какой день или время перенести напоминание?' }
    : { dueAt: result.draft.dueAt };
}
