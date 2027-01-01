import type { z } from 'zod';

export type Source = 'local' | 'gemini' | 'rules';
type Task = 'planner' | 'classifier';
type Failure = 'unavailable' | 'busy' | 'timeout' | 'invalid';
export type Routing = {
  // Server-side dependencies only. No wire endpoint or model-selected policy.
  permitted?: () => boolean;
  policy?: 'local-only';
  local?: (task: Task, prompt: string, signal: AbortSignal) => Promise<unknown>;
  timeoutMs?: number;
  singleAttempt?: boolean;
};
type Generation<T> =
  | { source: Exclude<Source, 'rules'>; value: T }
  | { source: 'rules'; value: null; reason: Failure };

const offline = (reason: Failure) => ({ source: 'rules', value: null, reason } as const);

export function cloudAllowed(route: Routing = {}) {
  // Only an unset or explicit auto policy retains the existing Gemini opt-in.
  // Unknown settings (including an explicit empty value) fail closed. A call
  // can tighten but never relax process policy.
  const policy = process.env.AI_PROVIDER_POLICY;
  return route.permitted?.() === true && route.policy === undefined && (policy === undefined || policy === 'auto') &&
    !!process.env.GEMINI_API_KEY;
}

export async function generateJson<T>(
  task: Task, prompt: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, route: Routing = {},
): Promise<Generation<T>> {
  const allowCloud = cloudAllowed(route);
  if (route.local) {
    const controller = new AbortController();
    const ms = route.timeoutMs ?? 5000;
    if (!Number.isInteger(ms) || ms < 1 || ms > 10000) return offline('invalid');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, ms);
      });
      const reply = await Promise.race([route.local(task, prompt, controller.signal), deadline]);
      if (controller.signal.aborted) return offline('timeout');
      if (!reply || typeof reply !== 'object' || !('status' in reply) || !Object.hasOwn(reply, 'status')) return offline('invalid');
      if (reply.status === 'ok' && 'value' in reply) {
        const parsed = schema.safeParse(reply.value);
        return parsed.success ? { source: 'local', value: parsed.data } : offline('invalid');
      }
      if (reply.status === 'busy' || reply.status === 'timeout') return offline(reply.status);
      // Only an explicit refusal before inference permits cloud fallback.
      if (reply.status !== 'unavailable' || Object.keys(reply).length !== 1) return offline('invalid');
    } catch {
      return offline(controller.signal.aborted ? 'timeout' : 'invalid');
    } finally {
      clearTimeout(timer);
    }
  }
  if (!allowCloud || !cloudAllowed(route)) return offline('unavailable');
  return new GeminiProvider().generateJson(prompt, schema, route);
}

class GeminiProvider {
  private readonly key = process.env.GEMINI_API_KEY;
  async generateJson<T>(prompt: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, route: Routing): Promise<Generation<T>> {
    if (!this.key) return offline('unavailable');
    const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    let attempt = 0;
    while (attempt < 2) {
      attempt += 1;
      try {
        if (!cloudAllowed(route)) return offline('unavailable');
        const res = await fetch(endpoint, {
          method: 'POST', redirect: 'error',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.key },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.1 },
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!route.singleAttempt && !res.ok && (res.status === 429 || res.status >= 500) && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        if (!res.ok) return offline(res.status === 429 ? 'busy' : 'unavailable');
        const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
        const raw = data.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map((p) => p.text || '').join('') || '';
        const json = raw.startsWith('```') ? raw.replace(/^```[a-z]*\n?|```$/g, '').trim() : raw;
        if (!cloudAllowed(route)) return offline('invalid');
        const parsed = schema.safeParse(JSON.parse(json));
        return parsed.success ? { source: 'gemini', value: parsed.data } : offline('invalid');
      } catch (error) {
        if (error instanceof Error && error.name === 'TimeoutError') return offline('timeout');
        return offline(error instanceof SyntaxError ? 'invalid' : 'unavailable');
      }
    }
    return offline('unavailable');
  }
}
