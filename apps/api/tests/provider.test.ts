import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyNote, classificationSchema } from '../src/classifier.js';
import { planConversation } from '../src/conversation.js';
import { generateJson, type Routing } from '../src/llmProvider.js';

const note = 'Идея: проверить каталог';
const value = { title: 'Каталог', kind: 'idea', confidence: 1 };
const draft = { decision: { action: 'draft', classification: value } };
const plan = (route: Routing, text = note) =>
  planConversation({ originalText: text, turns: [{ text }] }, [], 'UTC', [], [], route);
const generate = (route: Routing) => generateJson('classifier', note, classificationSchema, { permitted: () => true, ...route });

test('planner and classifier share policy, schema and trusted provenance', async t => {
  process.env.GEMINI_API_KEY = 'synthetic';
  delete process.env.AI_PROVIDER_POLICY;
  let cloud = 0;
  let answer: unknown = value;
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    cloud++;
    requests.push(String(init.body));
    return Response.json({ candidates: [{ content: { parts: [
      { thought: true, text: 'private-sentinel' }, { text: JSON.stringify(answer) },
    ] } }] });
  });
  const local: Routing = { local: async task => ({ status: 'ok', value: {
    ...(task === 'planner' ? draft : value), source: 'gemini', reasoning: 'private-sentinel',
  } }) };
  const first = await plan(local);
  const classified = await classifyNote(note, [], local);
  assert.equal(first.source, 'local');
  assert.equal(classified?.source, 'local');
  assert.doesNotMatch(JSON.stringify([first, classified]), /private-sentinel/);
  assert.equal(cloud, 0);

  const down: Routing = { permitted: () => true, local: async () => ({ status: 'unavailable' }) };
  assert.equal((await classifyNote(note, [], down))?.source, 'gemini');
  answer = draft;
  const next = await planConversation(first, [], 'UTC', [], [], down);
  assert.equal(next.source, 'gemini');
  assert.doesNotMatch(JSON.stringify([requests, next]), /private-sentinel/);
  assert.equal(cloud, 2);
  for (const route of [down, {}]) {
    const privateRoute = { ...route, policy: 'local-only' } as const;
    assert.equal((await plan(privateRoute)).source, 'rules');
    assert.equal((await classifyNote(note, [], privateRoute))?.source, 'rules');
  }
  process.env.AI_PROVIDER_POLICY = 'local-only';
  assert.equal((await plan(down)).source, 'rules');
  assert.equal((await classifyNote(note, []))?.source, 'rules');
  assert.equal((await plan(local)).source, 'local');
  assert.equal(cloud, 2);
  delete process.env.AI_PROVIDER_POLICY;
  delete process.env.GEMINI_API_KEY;
  assert.equal((await classifyNote(note, []))?.source, 'rules');
  assert.equal(cloud, 2);
});

test('busy, timeout, invalid and ambiguous results cannot trigger a second provider', async t => {
  process.env.GEMINI_API_KEY = 'synthetic';
  delete process.env.AI_PROVIDER_POLICY;
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  for (const [reply, reason] of [
    [{ status: 'busy' }, 'busy'], [{ status: 'timeout' }, 'timeout'],
    [{ status: 'unavailable', value }, 'invalid'], [{ status: 'ok', value: { kind: 'bad' } }, 'invalid'],
  ] as const) {
    assert.deepEqual(await generate({ local: async () => reply }), { source: 'rules', value: null, reason });
  }
  const rejected = await plan({ local: async () => ({ status: 'ok', value: {
    decision: { action: 'plan', steps: [{ tool: 'shell', command: 'forbidden' }] },
  } }) }, 'создай категорию Работа');
  assert.equal(rejected.source, 'rules');
  assert.equal(rejected.turns[0].decision?.action, 'reply');
  let signal: AbortSignal | undefined;
  let calls = 0;
  const delayed = await generate({ timeoutMs: 15, local: async (_, __, abort) => {
    signal = abort;
    calls++;
    return new Promise(resolve => setTimeout(() => resolve({ status: 'ok', value }), 40));
  } });
  assert.deepEqual(delayed, { source: 'rules', value: null, reason: 'timeout' });
  assert.ok(signal?.aborted);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(calls, 1);
  assert.equal((await classifyNote(note, [], { local: async () => { throw Error('unknown'); } }))?.source, 'rules');
  assert.equal(fetch.mock.callCount(), 0);
});

test('Gemini retry is limited to inference and malformed replies stay offline', async t => {
  process.env.GEMINI_API_KEY = 'synthetic';
  delete process.env.AI_PROVIDER_POLICY;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls <= 2) return new Response(null, { status: 429 });
    return Response.json({ candidates: [{ content: { parts: [{ text: '{"kind":"not_a_kind"}' }] } }] });
  });
  assert.deepEqual(await generate({}), { source: 'rules', value: null, reason: 'busy' });
  assert.equal(calls, 2);
  assert.deepEqual(await generate({}), { source: 'rules', value: null, reason: 'invalid' });
  assert.equal(calls, 3);
  process.env.AI_PROVIDER_POLICY = 'typo';
  assert.deepEqual(await generate({}), { source: 'rules', value: null, reason: 'unavailable' });
  assert.equal(calls, 3);
});


test('deployment passes privacy policy and explicit auto preserves only the legacy fallback', async t => {
  const compose = readFileSync(new URL('../../../compose.yaml', import.meta.url), 'utf8');
  assert.match(compose, /^\s*AI_PROVIDER_POLICY:\s*"\$\{AI_PROVIDER_POLICY-auto\}"\s*$/m);
  const previous = { key: process.env.GEMINI_API_KEY, policy: process.env.AI_PROVIDER_POLICY };
  process.env.GEMINI_API_KEY = 'synthetic';
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }],
  }));
  try {
    process.env.AI_PROVIDER_POLICY = 'auto';
    assert.equal((await generate({})).source, 'gemini');
    assert.equal((await generate({ policy: 'local-only' })).source, 'rules');
    for (const policy of ['local-only', '', 'unknown']) {
      process.env.AI_PROVIDER_POLICY = policy;
      assert.equal((await generate({})).source, 'rules');
      assert.equal((await generate({ local: async () => ({ status: 'unavailable' }) })).source, 'rules');
    }
    delete process.env.AI_PROVIDER_POLICY;
    assert.equal((await generate({})).source, 'gemini');
    assert.equal(fetch.mock.callCount(), 2);
  } finally {
    if (previous.key === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous.key;
    if (previous.policy === undefined) delete process.env.AI_PROVIDER_POLICY;
    else process.env.AI_PROVIDER_POLICY = previous.policy;
  }
});
