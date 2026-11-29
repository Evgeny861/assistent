import type { Database } from 'better-sqlite3';
import { z } from 'zod';
import { categoryKey, ensureCategory, findCategory, listCategories, validCategoryName } from './categories.js';

// Classification is OPTIONAL and never blocks saving.
// Deterministic rules first (this is not AI); Gemini behind the same interface when configured.
// On provider failure, use the offline rules. The original text is always preserved.

export const KINDS = ['note', 'idea', 'wish', 'task', 'event', 'purchase'] as const;
export type Kind = (typeof KINDS)[number];

export const classificationSchema = z.object({
  title: z.string().trim().min(1).max(180),
  kind: z.enum(KINDS),
  project: z.string().trim().min(1).max(100).optional(),
  tags: z.array(z.string().trim().min(1).max(30)).max(8).default([]),
  confidence: z.number().min(0).max(1),
});
export type Classification = z.infer<typeof classificationSchema>;

export interface Classifier {
  name: 'gemini' | 'rules';
  classify(text: string, existingProjects: string[]): Promise<Classification | null>;
}

export const projectAllowlist: string[] = (process.env.PROJECT_ALLOWLIST || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// Simple deterministic fallback: explicit prefixes and Russian/English keywords.
// Deterministic and offline; never throws.
export const deterministicClassifier: Classifier = {
  name: 'rules',
  async classify(text: string): Promise<Classification | null> {
    const t = text.trim();
    if (!t) return null;
    const lower = t.toLowerCase();
    const m = t.match(/^(\s*(?:идея|idea|задача|task|желание|wish|событие|event|покупка|purchase))[:\-–—\s]+(.+)/i);
    const body = m ? m[2].trim() : t;
    let kind: Kind = 'note';
    if (m) {
      const kw = m[1].toLowerCase();
      kind = /^(идея|idea)/.test(kw) ? 'idea'
        : /^(задача|task)/.test(kw) ? 'task'
        : /^(желание|wish)/.test(kw) ? 'wish'
        : /^(событие|event)/.test(kw) ? 'event'
        : 'purchase';
    } else if (/(?<![а-яёa-z0-9])(хочу|хочется|хотел|хотела|хотим|мечтаю|мечтай)(?![а-яёa-z0-9])/u.test(lower)) kind = 'wish';
    else if (/(?<![а-яёa-z0-9])(надо|нужно|нужен|должен|следует|сделать|записать в план|не забыть)(?![а-яёa-z0-9])/u.test(lower)) kind = 'task';
    else if (/(?<![а-яёa-z0-9])(идея|придумал|придумала|предлагаю|можно бы)(?![а-яёa-z0-9])/u.test(lower)) kind = 'idea';
    else if (/(?<![а-яёa-z0-9])(купить|заказать|привезти|сделать заказ)(?![а-яёa-z0-9])/u.test(lower)) kind = 'purchase';
    else if (/(?<![а-яёa-z0-9])(встреча|съездить|поехать|билет|вход в|\d{1,2}\.\d{1,2}\.?\d{0,2})(?![а-яёa-z0-9])/u.test(lower)) kind = 'event';

    let project: string | undefined;
    for (const p of projectAllowlist) {
      if (lower.includes(p.toLowerCase())) { project = p; break; }
    }

    const tags: string[] = [];
    const tagMatch = t.match(/#[\p{L}\p{N}_-]+/gu);
    if (tagMatch) tags.push(...tagMatch.map((x) => x.slice(1)).slice(0, 8));

    return classificationSchema.parse({
      title: body.slice(0, 90),
      kind,
      project,
      tags,
      confidence: m ? 0.6 : 0.35,
    });
  },
};

// Optional Gemini provider. Used only when GEMINI_API_KEY is set.
// ~10s timeout, single attempt (1 retry on 429/5xx), fail-open to null.
export class GeminiClassifier implements Classifier {
  readonly name = 'gemini';
  private key: string;
  constructor() {
    this.key = process.env.GEMINI_API_KEY || '';
  }
  get enabled(): boolean {
    return !!this.key;
  }
  async classify(text: string, existingProjects: string[]): Promise<Classification | null> {
    if (!text.trim()) return null;
    const prompt = [
      'You are a personal-memory assistant. Classify the user note below.',
      'Allowed kinds: ' + KINDS.join(', ') + '.',
      existingProjects.length ? 'Allowed projects: ' + existingProjects.join(', ') + '. Use one only if it clearly matches, otherwise omit project.' : 'Omit project unless the note names one clearly.',
      'Return ONLY JSON matching: {"title":string(<=90 chars),"kind":"one of the kinds","project"?:string,"tags":string[] (max 8),"confidence":number 0..1}',
      'Note: ' + text,
    ].join('\n');
    return this.requestJson(prompt, classificationSchema);
  }

  async requestJson<T>(prompt: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T | null> {
    if (!this.enabled) return null;
    const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    let attempt = 0;
    while (attempt < 2) {
      attempt += 1;
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.key },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.1 },
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok && (res.status === 429 || res.status >= 500) && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        if (!res.ok) return null;
        const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
        const raw = data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
        const json = raw.startsWith('```') ? raw.replace(/^```[a-z]*\n?|```$/g, '').trim() : raw;
        return schema.safeParse(JSON.parse(json)).data ?? null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

let provider: Classifier | null = null;
export function getClassifier(): Classifier {
  if (provider) return provider;
  const gemini = new GeminiClassifier();
  provider = gemini.enabled ? gemini : deterministicClassifier;
  return provider;
}

// Run the primary classifier, returning null on any failure. Never throws.
async function safeClassify(classifier: Classifier, text: string, existing: string[]): Promise<Classification | null> {
  try {
    return await classifier.classify(text, existing);
  } catch {
    return null;
  }
}

export function getExistingProjects(db: Database, ownerId: string): string[] {
  return listCategories(db, ownerId).map(({ name }) => name);
}

export function getAvailableProjects(db: Database, ownerId: string): string[] {
  return [...new Set([...getExistingProjects(db, ownerId), ...projectAllowlist])];
}

export function findProject(projects: string[], name: string): string | undefined {
  const key = projectKey(name);
  return key === 'inbox' ? 'Inbox' : projects.find((project) => projectKey(project) === key);
}

function projectKey(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

// Apply a validated classification to an entry. Never throws.
// Optimistic concurrency: applies only if the entry is still pending and unmodified
// (updated_at unchanged) since the snapshot was taken — a manual edit or a delete wins.
// Falls back to the deterministic classifier when the primary provider fails, so a
// note is never stuck because of an external AI outage.
// Returns: 'done' = applied; 'skipped' = entry deleted/changed/not pending; 'failed' = no classifier produced a result.
export async function classifyEntry(entry: { id: string; owner_id: string; original_text: string; title: string; kind: string; project: string; tags: string; ai_state: string; updated_at: string }, db: Database): Promise<'done' | 'skipped' | 'failed'> {
  if (entry.ai_state !== 'pending') return 'skipped';
  try {
    const existingProjects = getExistingProjects(db, entry.owner_id);
    const classifier = getClassifier();
    let source = classifier.name;
    let result = await safeClassify(classifier, entry.original_text, existingProjects);
    if (!result && classifier !== deterministicClassifier) {
      result = await safeClassify(deterministicClassifier, entry.original_text, existingProjects);
      source = deterministicClassifier.name;
    }
    if (!result) return 'failed';
    // The AI cannot create arbitrary categories in the background. It can
    // select existing categories; configured allowlist values are explicitly approved.
    const wanted = result.project;
    const approvedByConfig = wanted && projectAllowlist.some((a) => categoryKey(a) === categoryKey(wanted));
    const now = new Date().toISOString();
    const tags = result.tags.length ? JSON.stringify(result.tags) : entry.tags;
    const applied = db.transaction(() => {
      const fresh = db.prepare(`SELECT ai_state, updated_at, manual_fields, project, category_id
        FROM entries WHERE id = ? AND owner_id = ?`).get(entry.id, entry.owner_id) as {
        ai_state: string; updated_at: string; manual_fields: string; project: string; category_id: string | null;
      } | undefined;
      if (!fresh || fresh.ai_state !== 'pending' || fresh.updated_at !== entry.updated_at) return 0;
      const manual = JSON.parse(fresh.manual_fields) as Record<string, boolean>;
      let category = wanted ? findCategory(db, entry.owner_id, wanted) : undefined;
      if (!category && wanted && approvedByConfig && validCategoryName(wanted) && !manual.project && !manual.category_id) {
        category = ensureCategory(db, entry.owner_id, wanted);
      }
      const chosen = manual.project || manual.category_id ? undefined : category;
      const res = db.prepare(`
        UPDATE entries SET
          title = CASE WHEN json_extract(manual_fields, '$.title') THEN title ELSE ? END,
          kind = CASE WHEN json_extract(manual_fields, '$.kind') THEN kind ELSE ? END,
          project = CASE WHEN json_extract(manual_fields, '$.project') OR json_extract(manual_fields, '$.category_id') THEN project ELSE ? END,
          category_id = CASE WHEN json_extract(manual_fields, '$.project') OR json_extract(manual_fields, '$.category_id') THEN category_id ELSE ? END,
          tags = CASE WHEN json_extract(manual_fields, '$.tags') THEN tags ELSE ? END,
          ai_state = 'done', classification_source = ?, updated_at = ?
        WHERE id = ? AND owner_id = ? AND ai_state = 'pending' AND updated_at = ?
      `).run(result.title, result.kind, chosen?.name ?? fresh.project, chosen?.id ?? fresh.category_id,
        tags, source, now, entry.id, entry.owner_id, entry.updated_at);
      return res.changes;
    })();
    return applied > 0 ? 'done' : 'skipped';
  } catch {
    return 'failed'; // fail-open: entry stays pending, original text untouched
  }
}
