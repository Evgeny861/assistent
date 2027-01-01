import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// Real grammY Bot + real handlers + real SQLite, but the Telegram API is mocked:
// the bot's ApiClient points at a local HTTP server instead of api.telegram.org.
const BOT_TOKEN = '123456:TEST-TOKEN-ONLY-FOR-BOT-E2E';

function makeUpdate(partial: Record<string, unknown>): Record<string, unknown> {
  return { update_id: 1, ...partial };
}

function privateText(updateId: number, userId: number, text: string, replyTo?: number): Record<string, unknown> {
  return makeUpdate({
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: userId, is_bot: false, first_name: 'User' },
      chat: { id: userId, type: 'private', first_name: 'User' },
      date: Math.floor(Date.now() / 1000),
      text,
      ...(replyTo ? { reply_to_message: botMessage(replyTo, userId) } : {}),
    },
  });
}

function botMessage(messageId: number, userId: number) {
  return {
    message_id: messageId,
    from: { id: 424242, is_bot: true, first_name: 'TestBot' },
    chat: { id: userId, type: 'private', first_name: 'User' },
    date: Math.floor(Date.now() / 1000),
    text: 'Предложение',
  };
}

function press(updateId: number, userId: number, messageId: number, data: string) {
  return makeUpdate({
    update_id: updateId,
    callback_query: {
      id: String(updateId),
      from: { id: userId, is_bot: false, first_name: 'User' },
      chat_instance: String(userId),
      message: botMessage(messageId, userId),
      data,
    },
  });
}

function groupText(updateId: number, userId: number, text: string): Record<string, unknown> {
  return makeUpdate({
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: userId, is_bot: false, first_name: 'User' },
      chat: { id: 999999, type: 'group', title: 'Group' },
      date: Math.floor(Date.now() / 1000),
      text,
    },
  });
}

function commandUpdate(updateId: number, userId: number, command: string): Record<string, unknown> {
  // Real Telegram always sends a bot_command entity for command messages;
  // grammY's command filter requires it.
  return makeUpdate({
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: userId, is_bot: false, first_name: 'User' },
      chat: { id: userId, type: 'private', first_name: 'User' },
      date: Math.floor(Date.now() / 1000),
      text: '/' + command,
      entities: [{ type: 'bot_command', offset: 0, length: 1 + command.length }],
    },
  });
}

type TelegramRequest = {
  method: string;
  text?: string;
  callback_query_id?: string;
  message_id: number;
  reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
};

async function waitFor(check: () => boolean, description: string) {
  const deadline = performance.now() + 5000;
  while (!check() && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(check(), description);
}

test('Telegram drafts: discuss, correct, confirm once, cancel, and reject obsolete buttons', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ideaflow-bot-test-'));
  process.env.DB_PATH = join(dir, 'bot.db');
  process.env.AI_CLOUD_OWNER_ID = '111';
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.TELEGRAM_ALLOWED_USER_IDS = '111,333';
  const { db, closeDb } = await import('../src/db.js');
  const { startTelegramBot } = await import('../src/bot.js');
  process.env.REMINDER_TIME_ZONE = 'Europe/Moscow';
  const { startReminderDelivery } = await import('../src/reminders.js');
  const geyser = 'Завтра в 13 позвонить договориться по обслуживанию гейзера';
  const aiReminders = new Map([
    [geyser, { title: 'Позвонить по обслуживанию гейзера', when: 'Завтра в 13' }],
    ['Забрать заказ завтра вечером', { title: 'забрать заказ', when: 'завтра вечером' }],
    ['Отправить заявку к пятнице', { title: 'Отправить заявку', when: 'к пятнице' }],
    ['Завтра в 130 проверить отчёт', { title: 'Проверить отчёт', when: 'Завтра в 13' }],
  ]);
  const realFetch = globalThis.fetch;
  const generalGift = 'Подарок маме — пауэрбанк';
  const newYearGift = 'Запиши подарок на Новый год — настолка';
  const nextGift = 'На НГ подарить папе наушники';
  const marchGift = 'Подарок маме на 8 марта — цветы';
  const correction = 'Это на Новый год';
  const giftProjects = new Map([
    [generalGift, 'Подарки'], [newYearGift, 'Подарки на Новый год'],
    [nextGift, 'подарки  на новый год'], [marchGift, 'Подарки на 8 Марта'],
    [correction, 'Подарки на Новый год'],
  ]);
  const categoryLists = new Map<string, string[]>();
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).startsWith('https://generativelanguage.googleapis.com/')) return realFetch(input, init);
    const body = JSON.parse(String(init?.body));
    const data = JSON.parse(body.contents[0].parts[0].text.split('\n').at(-1));
    assert.equal(Object.hasOwn(data, "replyContext"), false);
    const latest = data.turns.at(-1).text;
    const reminder = aiReminders.get(latest);
    const payload = reminder
      ? { action: 'reminder', ...reminder }
      : latest === 'Мстители в кино'
      ? { action: 'clarify', question: 'Хочешь сходить или узнать дату?', choices: ['Хочу сходить', 'Узнать дату'] }
      : latest === 'Узнать дату'
        ? { action: 'reply', text: 'Сейчас у меня нет доступа к поиску.' }
        : latest === 'Создай категорию Аниме'
          ? { action: 'create_category', name: 'Аниме' }
          : latest === 'Покажи подарки на Новый год'
            ? { action: 'find_entries', query: 'Подарки на Новый год' }
            : latest === 'Найди задачу проверить фильтр под мойкой'
              ? { action: 'find_entries', query: 'Проверить фильтр под мойкой' }
              : latest === 'Найди задачу про гейзер'
                ? { action: 'find_entries', query: 'обслуживание гейзера на даче' }
            : latest === 'Отметь подарок папе готовым'
              ? { action: 'update_entry', entryId: data.candidates.find((e: { title: string }) => e.title === nextGift)?.id,
                status: 'archived' }
      : latest === 'Хочу сходить'
          ? { action: 'clarify', question: 'Добавить на эти выходные?', choices: ['Да', 'Нет'] }
          : {
          action: 'draft',
          classification: {
            title: latest.includes('поправка') ? 'Подключить Claude' : latest === 'да' ? 'Сходить на Мстителей в выходные' : latest,
            kind: latest.includes('поправка') ? 'task' : 'idea',
            project: giftProjects.get(latest) ?? (latest.includes('Management OS') ? 'Management OS' : undefined),
            tags: ['recall'],
            confidence: 0.9,
          },
        };
    if (latest === 'Задача: офлайн') return Promise.resolve(new Response(null, { status: 401 }));
    if (giftProjects.has(latest)) categoryLists.set(latest, data.projects);
    const decision = { decision: payload, newTopic: giftProjects.has(latest) && latest !== correction };
    return Promise.resolve(Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(decision) }] } }] }));
  });

  const queue: Record<string, unknown>[] = [];
  const calls: TelegramRequest[] = [];
  let messageId = 1000;
  const cardTexts=new Map<number,string>();
  let rejectNextReminder = false;
  const mock = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += String(d)));
    req.on('end', () => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const method = url.pathname.replace(/^\/bot[^/]+\//, '');
      const reply = (payload: unknown) => {
        const body = Buffer.from(JSON.stringify(payload));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': body.length });
        res.end(body);
      };
      if (method === 'getMe') {
        reply({ ok: true, result: { id: 424242, is_bot: true, first_name: 'TestBot', username: 'testbot' } });
      } else if (method === 'getUpdates') {
        reply({ ok: true, result: queue.splice(0) });
      } else {
        const args = body ? JSON.parse(body) : {};
        if (method === 'sendMessage') args.message_id = ++messageId;
        calls.push({ method, ...args });
        if(method==='sendMessage' && args.link_preview_options?.is_disabled) cardTexts.set(args.message_id,args.text);
        if(cardTexts.has(args.message_id) && ['sendMessage','editMessageReplyMarkup'].includes(method)){
          return reply({ok:true,result:{...botMessage(args.message_id,Number(args.chat_id)),
            text:cardTexts.get(args.message_id),reply_markup:args.reply_markup}});
        }
        if (method === 'sendMessage' && args.text?.startsWith('🔔') && rejectNextReminder) {
          rejectNextReminder = false;
          return reply({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 45 } });
        }
        reply({ ok: true, result: method === 'answerCallbackQuery' ? true : botMessage(args.message_id, args.chat_id) });
      }
    });
  });
  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', () => r()));
  const mockPort = (mock.address() as { port: number }).port;

  const errors: unknown[] = [];
  const log = { info: () => {}, warn: () => {}, error: (error: unknown) => errors.push(error) };
  const startBot = () => startTelegramBot({ token: BOT_TOKEN, db, log, apiBaseURL: `http://127.0.0.1:${mockPort}` });
  let bot = startBot();
  let worker: ReturnType<typeof startReminderDelivery> | undefined;
  t.after(async () => {
    await worker?.stop();
    await bot.stop();
    await new Promise<void>((r) => mock.close(() => r()));
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  });

  const entries = () => db.prepare('SELECT original_text, title, kind, project, ai_state, classification_source FROM entries ORDER BY rowid').all();
  const draftMessages = () => calls.filter((call) => {
    const callback = call.reply_markup?.inline_keyboard[0]?.[0]?.callback_data;
    return call.method === 'sendMessage' && callback && !callback.startsWith('search-entry:');
  });
  const menu = (message: TelegramRequest) => message.reply_markup!.inline_keyboard.flat();
  const cleared = (id: number) => calls.some((call) => call.method === 'editMessageReplyMarkup'
    && call.message_id === id && call.reply_markup?.inline_keyboard.length === 0);

  const original = 'Сделать Claude ассистентом для Management OS';
  queue.push(privateText(1, 111, original));
  await waitFor(() => draftMessages().length === 1, 'a clear idea gets a draft');
  const first = draftMessages()[0];
  assert.equal(menu(first)[0].text, '✓ Создать и сохранить');
  assert.match(first.text!, /Создать категорию «Management OS»/);
  assert.deepEqual(entries(), []);

  // A correction hides the old keyboard and offers a new revision. Neither
  // another account nor a stale callback or reply can confirm this draft.
  queue.push(privateText(2, 111, 'поправка: это задача для Management OS'));
  await waitFor(() => draftMessages().length === 2, 'correction gets a new draft');
  assert.ok(cleared(first.message_id));
  const revised = draftMessages()[1];
  assert.match(revised.text!, /Задача: Подключить Claude/);
  assert.notEqual(menu(revised)[0].callback_data, menu(first)[0].callback_data);
  queue.push(
    press(3, 333, revised.message_id, menu(revised)[0].callback_data),
    press(4, 111, first.message_id, menu(first)[0].callback_data),
    privateText(5, 111, 'да', first.message_id),
  );
  await waitFor(() => calls.some((call) => call.text?.includes('не связано')), 'stale text reply rejected');
  assert.deepEqual(entries(), []);

  queue.push(
    press(6, 111, revised.message_id, menu(revised)[0].callback_data),
    press(7, 111, revised.message_id, menu(revised)[0].callback_data),
    privateText(2, 111, 'поправка: это задача для Management OS'),
  );
  await waitFor(() => calls.some((call) => call.callback_query_id === '7'), 'duplicate callback processed');
  assert.deepEqual(entries(), [{
    original_text: original, title: 'Подключить Claude', kind: 'task',
    project: 'Management OS', ai_state: 'done', classification_source: 'gemini',
  }]);
  const confirmation = calls.find((call) => call.method === 'editMessageText' && call.message_id === revised.message_id);
  assert.match(confirmation?.text ?? '', /Сохранено в «Management OS»/);
  assert.deepEqual(confirmation?.reply_markup?.inline_keyboard, []);

  queue.push(privateText(8, 111, 'Мстители в кино'));
  await waitFor(() => draftMessages().length === 3, 'ambiguous phrase gets a question');
  const clarification = draftMessages()[2];
  assert.deepEqual(menu(clarification).map(({ text }) => text), ['Хочу сходить', 'Узнать дату']);
  queue.push(press(9, 111, clarification.message_id, menu(clarification)[1].callback_data));
  await waitFor(() => calls.some((call) => call.text?.includes('нет доступа к поиску')), 'informational branch replies');
  assert.ok(cleared(clarification.message_id));
  assert.equal(entries().length, 1);

  queue.push(privateText(10, 111, 'Мстители в кино'));
  await waitFor(() => draftMessages().length === 4, 'second clarification');
  const nextQuestion = draftMessages()[3];
  queue.push(privateText(11, 111, 'Хочу сходить'));
  await waitFor(() => draftMessages().length === 5, 'ordinary text can answer a question');
  assert.ok(cleared(nextQuestion.message_id));
  const yesNo = draftMessages()[4];
  queue.push(privateText(12, 111, 'да'));
  await waitFor(() => draftMessages().length === 6, 'yes can answer a clarification without saving');
  assert.ok(cleared(yesNo.message_id));
  assert.equal(entries().length, 1);
  const canceled = draftMessages()[5];
  queue.push(privateText(13, 111, 'пока не сохраняй'), press(14, 111, canceled.message_id, menu(canceled)[0].callback_data));
  await waitFor(() => calls.some((call) => call.callback_query_id === '14'), 'button after cancellation handled');
  assert.ok(cleared(canceled.message_id));
  assert.equal(entries().length, 1);

  queue.push(privateText(15, 111, 'Запиши идею для Management OS'));
  await waitFor(() => entries().length === 2, 'explicit save request saves directly');
  assert.equal(draftMessages().length, 6);

  queue.push(privateText(16, 111, 'Задача: офлайн'));
  await waitFor(() => draftMessages().length === 7, 'provider outage still permits proposing a draft');
  // Verify the text confirmation transaction rolls back both the entry and update claim.
  db.exec(`CREATE TRIGGER fail_capture BEFORE INSERT ON entries
    WHEN NEW.original_text = 'Задача: офлайн' BEGIN SELECT RAISE(ABORT, 'test write failure'); END`);
  queue.push(privateText(17, 111, 'да'));
  await waitFor(() => calls.some((call) => call.text?.includes('Не получилось обработать')), 'save error is reported');
  assert.equal(db.prepare('SELECT 1 FROM tg_updates WHERE update_id = 17').get(), undefined);
  db.exec('DROP TRIGGER fail_capture');
  queue.push(privateText(17, 111, 'да'));
  await waitFor(() => entries().length === 3, 'text confirmation can be retried after rollback');
  assert.deepEqual(entries().at(-1), {
    original_text: 'Задача: офлайн', title: 'офлайн', kind: 'task', project: 'Inbox',
    ai_state: 'done', classification_source: 'rules',
  });

  queue.push(groupText(18, 111, 'кино в группе'), privateText(19, 222, 'Чужая заметка'), commandUpdate(20, 111, 'start'));
  await waitFor(() => calls.some((call) => call.text?.startsWith('Пришли мысль')), '/start replies');
  assert.equal(entries().length, 3);
  assert.deepEqual(db.prepare('SELECT owner_id FROM telegram_drafts').all(), []);
  assert.equal(errors.length, 1, 'only the injected storage error is expected');

  const scheduled = () => db.prepare('SELECT entry_id, status, due_at, next_attempt_at, attempts FROM reminders ORDER BY rowid').all() as {
    entry_id: string; status: string; due_at: number; next_attempt_at: number; attempts: number;
  }[];
  const sent = () => calls.filter((call) => call.method === 'sendMessage' && call.text?.startsWith('🔔'));
  const nextDraft = async (index: number) => {
    await waitFor(() => draftMessages().length > index, 'bot sends a reminder draft');
    return draftMessages()[index];
  };

  queue.push(privateText(21, 111, 'Забрать заказ завтра вечером'));
  const asksTime = await nextDraft(7);
  assert.match(asksTime.text!, /Во сколько/);
  assert.deepEqual(scheduled(), []);
  queue.push(privateText(22, 111, '19:30'));
  const proposal = await nextDraft(8);
  assert.match(proposal.text!, /Напомнить \d{2}\.\d{2}\.\d{4} в 19:30 \(МСК\)\?\nзабрать заказ/u);
  queue.push(privateText(23, 111, 'нет, лучше в 20:00'));
  const revision = await nextDraft(9);
  assert.ok(cleared(proposal.message_id));
  assert.match(revision.text!, /20:00 \(МСК\)\?\nзабрать заказ/u);
  queue.push(
    press(24, 111, proposal.message_id, menu(proposal)[0].callback_data),
    press(25, 333, revision.message_id, menu(revision)[0].callback_data),
    press(26, 111, revision.message_id, menu(revision)[0].callback_data),
    press(27, 111, revision.message_id, menu(revision)[0].callback_data),
  );
  await waitFor(() => calls.some((call) => call.callback_query_id === '27'), 'old, other-owner, and repeated callbacks handled');
  assert.equal(scheduled().length, 1);
  assert.equal(entries().at(-1)?.title, 'забрать заказ');
  assert.equal(entries().at(-1)?.classification_source, 'gemini');
  const savedReminder = calls.find((call) => call.method === 'editMessageText' && call.message_id === revision.message_id);
  assert.match(savedReminder?.text ?? '', /^✓ Напомню.*20:00/u);
  assert.deepEqual(savedReminder?.reply_markup?.inline_keyboard, []);

  queue.push(privateText(28, 111, 'через 3 часа напомни купить билеты на новый год'));
  const relativeProposal = await nextDraft(10);
  assert.match(relativeProposal.text!, /купить билеты на новый год/u);
  queue.push(privateText(29, 111, 'да'), commandUpdate(30, 111, 'reminders'));
  const list = await nextDraft(11);
  assert.match(list.text!, /купить билеты на новый год/u);
  const [firstReminder, secondReminder] = scheduled();
  assert.ok(secondReminder.due_at > Date.now() + 179 * 60_000);
  const cancel = menu(list).find((button) => button.callback_data.includes(secondReminder.entry_id))!;
  queue.push(press(31, 111, list.message_id, cancel.callback_data));
  await waitFor(() => scheduled()[1].status === 'cancelled', 'owner cancels a pending reminder in the list');

  const restartWorker = () => startReminderDelivery(db, bot.api, { error: () => {} }, 20);
  const forceDue = () => db.prepare('UPDATE reminders SET next_attempt_at = ? WHERE entry_id = ?').run(Date.now() - 1, firstReminder.entry_id);
  rejectNextReminder = true;
  forceDue();
  worker = restartWorker();
  await waitFor(() => scheduled()[0].status === 'pending' && scheduled()[0].attempts === 1, '429 reschedules persisted delivery');
  assert.ok(scheduled()[0].next_attempt_at >= Date.now() + 44_000);
  await worker.stop();

  forceDue();
  worker = restartWorker();
  await waitFor(() => scheduled()[0].status === 'sent', 'worker start picks up a persisted due reminder');
  assert.equal(sent().length, 2);
  const delivered = sent().at(-1)!;
  assert.match(delivered.text!, /забрать заказ/u);
  assert.deepEqual(menu(delivered).map(({ text }) => text), ['В архив', 'Через 10 минут']);
  queue.push(
    press(32, 111, delivered.message_id, menu(delivered)[1].callback_data),
    press(33, 111, delivered.message_id, menu(delivered)[1].callback_data),
  );
  await waitFor(() => calls.some((call) => call.callback_query_id === '33'), 'old button cannot snooze twice');
  assert.equal(scheduled()[0].status, 'pending');
  assert.ok(scheduled()[0].due_at > Date.now() + 9 * 60_000);
  assert.equal(sent().length, 2);
  const archive = db.prepare("UPDATE entries SET status = 'archived' WHERE id = ?");
  archive.run(firstReminder.entry_id);
  assert.equal(scheduled()[0].status, 'cancelled');
  db.prepare('DELETE FROM entries WHERE id = ?').run(firstReminder.entry_id);
  assert.equal(scheduled().length, 1);

  const before = entries().length;
  const nextDraftIndex = draftMessages().length;
  queue.push(privateText(34, 111, geyser));
  const geyserDraft = await nextDraft(nextDraftIndex);
  assert.match(geyserDraft.text!, /Напомнить \d{2}\.\d{2}\.\d{4} в 13:00 \(МСК\)\?\nПозвонить по обслуживанию гейзера/u);
  assert.equal(menu(geyserDraft)[0].text, '✓ Подтвердить');
  assert.equal(entries().length, before);
  assert.equal(scheduled().length, 1);
  queue.push(press(35, 111, geyserDraft.message_id, menu(geyserDraft)[0].callback_data));
  await waitFor(() => scheduled().length === 2, 'Gemini suggestion is scheduled after confirmation');
  assert.equal(entries().at(-1)?.original_text, geyser);

  queue.push(privateText(36, 111, 'Отправить заявку к пятнице'));
  const deadline = await nextDraft(nextDraftIndex + 1);
  assert.match(deadline.text!, /^В какой день и во сколько напомнить\? Срок — «к пятнице»\./u);
  queue.push(privateText(37, 111, 'отмена'), privateText(38, 111, 'Завтра в 130 проверить отчёт'));
  const ungrounded = await nextDraft(nextDraftIndex + 2);
  assert.match(ungrounded.text!, /^В какой день и во сколько напомнить/u);
  assert.ok(menu(ungrounded).every((button) => button.text !== '✓ Подтвердить'));
  assert.equal(scheduled().length, 2);

  queue.push(privateText(39, 111, 'отмена'), privateText(40, 111, 'Купить билеты на пятницу'));
  const ordinary = await nextDraft(nextDraftIndex + 3);
  assert.match(ordinary.text!, /^Записать\?/u);
  assert.equal(menu(ordinary)[0].text, '✓ Сохранить');

  const initialGifts = entries().length;
  const initialGiftReminders = scheduled().length;
  async function giftDraft(id: number, text: string) {
    const index = draftMessages().length;
    queue.push(privateText(id, 111, text));
    return nextDraft(index);
  }

  const general = await giftDraft(101, generalGift);
  assert.match(general.text!, /Создать категорию «Подарки»/u);
  assert.equal(entries().length, initialGifts);
  queue.push(press(102, 111, general.message_id, menu(general)[0].callback_data));
  await waitFor(() => entries().length === initialGifts + 1, 'one tap saves the gift and its category');

  const newYear = await giftDraft(103, newYearGift);
  assert.match(newYear.text!, /Создать категорию «Подарки на Новый год»/u);
  assert.ok(categoryLists.get(newYearGift)?.includes('Подарки'));
  assert.equal(entries().length, initialGifts + 1, 'a direct command still asks before creating a category');
  queue.push(privateText(104, 111, 'да'));
  await waitFor(() => entries().length === initialGifts + 2, 'text confirmation creates the category');

  const existing = await giftDraft(105, nextGift);
  assert.match(existing.text!, /Записать в «Подарки на Новый год»\?/u);
  assert.equal(menu(existing)[0].text, '✓ Сохранить');
  assert.ok(categoryLists.get(nextGift)?.includes('Подарки на Новый год'));
  queue.push(press(106, 111, existing.message_id, menu(existing)[0].callback_data));
  await waitFor(() => entries().length === initialGifts + 3, 'another gift uses the existing category');

  const march = await giftDraft(107, marchGift);
  assert.match(march.text!, /Создать категорию «Подарки на 8 Марта»/u);
  const corrected = await giftDraft(108, correction);
  assert.match(corrected.text!, /Записать в «Подарки на Новый год»\?/u);
  assert.ok(cleared(march.message_id));
  queue.push(
    press(109, 111, march.message_id, menu(march)[0].callback_data),
    press(110, 111, corrected.message_id, menu(corrected)[0].callback_data),
  );
  await waitFor(() => entries().length === initialGifts + 4, 'only the revised draft can be saved');
  assert.deepEqual(entries().slice(initialGifts).map((entry) => (entry as { project: string }).project), [
    'Подарки', 'Подарки на Новый год', 'Подарки на Новый год', 'Подарки на Новый год',
  ]);
  assert.equal(scheduled().length, initialGiftReminders, 'gift occasions leave reminders untouched');
  assert.equal(errors.length, 1, 'no additional errors during gift category prompts');
  const rows = db.prepare('SELECT id, category_id FROM entries WHERE owner_id = ? ORDER BY rowid').all('111') as { id: string; category_id: string | null }[];
  assert.ok(rows.slice(initialGifts).every((row) => row.category_id), 'all confirmed gifts have a persistent category ID');
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM categories WHERE owner_id = ?').get('111') as { c: number }).c, 3);

  const initialCategories = (db.prepare('SELECT name FROM categories WHERE owner_id = ?').all('111') as { name: string }[]).map((c) => c.name);
  const createAnime = await giftDraft(111, 'Создай категорию Аниме');
  assert.match(createAnime.text!, /Создать пустую категорию «Аниме»/u);
  assert.deepEqual((db.prepare('SELECT name FROM categories WHERE owner_id = ?').all('111') as { name: string }[]).map((c) => c.name), initialCategories,
    'AI cannot create a category before confirmation');
  queue.push(press(112, 111, createAnime.message_id, menu(createAnime)[0].callback_data));
  await waitFor(() => Boolean(db.prepare("SELECT 1 FROM categories WHERE name = 'Аниме' AND owner_id = '111'").get()), 'category created after confirmation');
  assert.equal(entries().length, initialGifts + 4, 'empty category does not create a bogus record');

  const updateGift = await giftDraft(113, 'Отметь подарок папе готовым');
  assert.match(updateGift.text!, /Изменить запись/u);
  assert.match(updateGift.text!, /Статус: Активные → Архив/u);
  const nextGiftRow = db.prepare('SELECT id, status FROM entries WHERE original_text = ? AND owner_id = ?').get(nextGift, '111') as { id: string; status: string };
  assert.equal(nextGiftRow.status, 'active', 'status unchanged until confirmation');
  queue.push(press(114, 111, updateGift.message_id, menu(updateGift)[0].callback_data));
  await waitFor(() => (db.prepare('SELECT status FROM entries WHERE id = ?').get(nextGiftRow.id) as { status: string }).status === 'archived',
    'agent executes only after confirmation');
  queue.push(press(115, 111, updateGift.message_id, menu(updateGift)[0].callback_data));
  await waitFor(() => calls.some((call) => call.callback_query_id === '115'), 'double confirmation rejected');

  queue.push(privateText(116, 111, 'Покажи подарки на Новый год'));
  await waitFor(() => calls.some((call) => call.method === 'sendMessage' && call.text?.includes('Найдено записей:')), 'agent read-only search');
  const searchGift = calls.find((call) => call.method === 'sendMessage' && call.text?.includes('Найдено записей:'))!;
  assert.match(searchGift.text!, /Найдено записей/u);
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM telegram_drafts').get() as { c: number }).c, 0, 'read-only search does not leave an active draft');

  // Reply to a delivered reminder by its Telegram ID. The quoted message
  // doesn't have to repeat the reminder title: its Telegram ID is authoritative.
  const linked = db.prepare(`SELECT r.entry_id AS id, e.title, r.due_at AS dueAt, r.time_zone AS zone
    FROM reminders r JOIN entries e ON e.id = r.entry_id WHERE e.original_text = ? AND r.owner_id = ?`)
    .get(geyser, '111') as { id: string; title: string; dueAt: number; zone: string };
  db.prepare("UPDATE reminders SET telegram_message_id = 90005, status = 'sent' WHERE entry_id = ?").run(linked.id);
  const beforeContextEntries = entries().length;
  const contextDraftIndex = draftMessages().length;
  queue.push(privateText(117, 111, 'перенеси на послезавтра', 90005));
  const replied = await nextDraft(contextDraftIndex);
  assert.match(replied.text!, /Перенести напоминание/u);
  assert.match(replied.text!, /в 13:00 \(МСК\)/u, 'keeps the old clock time');
  assert.equal((db.prepare('SELECT due_at FROM reminders WHERE entry_id = ?').get(linked.id) as { due_at: number }).due_at, linked.dueAt,
    'preview cannot modify reminder');
  queue.push(press(118, 111, replied.message_id, menu(replied)[0].callback_data));
  await waitFor(() => (db.prepare('SELECT due_at FROM reminders WHERE entry_id = ?').get(linked.id) as { due_at: number }).due_at !== linked.dueAt,
    'reply-linked reminder rescheduled only after confirmation');
  const changed = db.prepare('SELECT due_at, status FROM reminders WHERE entry_id = ?').get(linked.id) as { due_at: number; status: string };
  assert.equal(changed.status, 'pending', 'a sent notification is reactivated');
  assert.match((await import('../src/reminderTime.js')).formatReminder(changed.due_at, linked.zone), /в 13:00 \(МСК\)/u);
  assert.equal(entries().length, beforeContextEntries, 'no duplicate entry');
  queue.push(press(119, 111, replied.message_id, menu(replied)[0].callback_data));
  await waitFor(() => calls.some((call) => call.callback_query_id === '119'), 'old approval is not replayed');
  assert.equal((db.prepare('SELECT due_at FROM reminders WHERE entry_id = ?').get(linked.id) as { due_at: number }).due_at, changed.due_at);

  // Forwarding is not itself a new record. The next natural-language command
  // uses the saved forward as context, including a forwarded Telegram reminder.
  const quoted = `🔔 ${linked.title}\n${(await import('../src/reminderTime.js')).formatReminder(changed.due_at, linked.zone)}`;
  const forwarded = privateText(120, 111, quoted);
  (forwarded.message as Record<string, unknown>).forward_origin = {
    type: 'user', date: Math.floor(Date.now() / 1000),
    sender_user: { id: 424242, is_bot: true, first_name: 'TestBot' },
  };
  queue.push(forwarded);
  await waitFor(() => calls.some((call) => call.text?.includes('Получил пересланное сообщение')), 'forward is kept only as context');
  assert.equal(entries().length, beforeContextEntries);
  const forwardIndex = draftMessages().length;
  queue.push(privateText(121, 111, 'перенеси на завтра'));
  const forwardedPlan = await nextDraft(forwardIndex);
  assert.match(forwardedPlan.text!, /Перенести напоминание/u);
  assert.match(forwardedPlan.text!, /13:00 \(МСК\)/u);
  assert.equal((db.prepare('SELECT due_at FROM reminders WHERE entry_id = ?').get(linked.id) as { due_at: number }).due_at, changed.due_at);
  // Someone changes the reminder before approval: stale plan must not overwrite it.
  const concurrentDue = changed.due_at + 60_000;
  db.prepare('UPDATE reminders SET due_at = ? WHERE entry_id = ?').run(concurrentDue, linked.id);
  queue.push(press(122, 111, forwardedPlan.message_id, menu(forwardedPlan)[0].callback_data));
  await waitFor(() => calls.some((call) => call.method === 'editMessageText' && call.text?.includes('План устарел')),
    'concurrent edit invalidates approved reschedule');
  assert.equal((db.prepare('SELECT due_at FROM reminders WHERE entry_id = ?').get(linked.id) as { due_at: number }).due_at, concurrentDue);

  // Two saved reminders with identical titles must never be guessed from a
  // forwarded text, even if the LLM tries to select one.
  const duplicate = randomUUID();
  db.prepare(`INSERT INTO entries (id, owner_id, original_text, title, kind, project, status, tags,
      ai_state, classification_source, created_at, updated_at, category_id,data_policy)
    SELECT ?, owner_id, original_text, title, kind, project, status, tags,
      ai_state, classification_source, created_at, updated_at, category_id,data_policy FROM entries WHERE id = ?`)
    .run(duplicate, linked.id);
  db.prepare(`INSERT INTO reminders (entry_id, owner_id, chat_id, due_at, time_zone, next_attempt_at,data_policy)
    SELECT ?, owner_id, chat_id, due_at, time_zone, due_at,data_policy FROM reminders WHERE entry_id = ?`)
    .run(duplicate, linked.id);
  const ambiguous = privateText(123, 111, 'перенеси на послезавтра');
  (ambiguous.message as Record<string, unknown>).reply_to_message = {
    ...botMessage(90006, 111), text: quoted,
  };
  queue.push(ambiguous);
  await waitFor(() => calls.some((call) => call.text?.includes('Нашёл несколько похожих напоминаний')),
    'ambiguous textual references ask rather than guess');

  // Regression: "set a reminder for THIS saved record" must not create a
  // second card with the user's instruction as its original_text.
  const { ensureCategory } = await import('../src/categories.js');
  const { addEntry } = await import('../src/db.js');
  ensureCategory(db, '111', 'Дом');
  const saved = addEntry('111', 'Проверить фильтр под мойкой', db, { classification: {
    title: 'Проверить фильтр под мойкой', kind: 'task', project: 'Дом', tags: [], confidence: 1,
  }, source: 'rules' });
  // Anchor the Wednesday/Thursday reminder scenarios on Monday. Keep real
  // polling timers and a monotonic waitFor deadline independent of mock Date.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-16T09:00:00Z') });
  const beforeLinkCount = entries().length;
  const quotedSearch = privateText(124, 111, 'Поставь для этой записи напоминание на среду на 11', 90007);
  (quotedSearch.message as Record<string, unknown>).reply_to_message = {
    ...botMessage(90007, 111), text: 'Найдено записей: 1\n• Проверить фильтр под мойкой — Дом (Активные)',
  };
  const savedDraftIndex = draftMessages().length;
  queue.push(quotedSearch);
  const linkedDraft = await nextDraft(savedDraftIndex);
  assert.match(linkedDraft.text!, /для существующей записи/u);
  assert.match(linkedDraft.text!, /в 11:00 \(МСК\)/u);
  assert.equal(entries().length, beforeLinkCount, 'a reminder preview does not insert a task');
  queue.push(press(125, 111, linkedDraft.message_id, menu(linkedDraft)[0].callback_data));
  await waitFor(() => Boolean(db.prepare('SELECT entry_id FROM reminders WHERE entry_id = ?').get(saved.id)),
    'approval binds the reminder to the original entry');
  assert.equal(entries().length, beforeLinkCount, 'no duplicated entry after approval');
  assert.equal((db.prepare('SELECT project FROM entries WHERE id = ?').get(saved.id) as { project: string }).project, 'Дом');
  const firstDue = (db.prepare('SELECT due_at AS dueAt FROM reminders WHERE entry_id = ?').get(saved.id) as { dueAt: number }).dueAt;

  // Repeating the instruction updates the same reminder, rather than adding a
  // new entry or a new reminder. Query result context also survives one turn.
  queue.push(privateText(126, 111, 'Найди задачу проверить фильтр под мойкой'));
  await waitFor(() => calls.some((call) => call.method === 'sendMessage' &&
    call.text?.includes('• Проверить фильтр под мойкой — Дом')), 'found item is shown to the user');
  const fromSearchIndex = draftMessages().length;
  queue.push(privateText(127, 111, 'Поставь для этой записи напоминание на четверг в 12:00'));
  const fromSearch = await nextDraft(fromSearchIndex);
  assert.match(fromSearch.text!, /для существующей записи/u);
  queue.push(press(128, 111, fromSearch.message_id, menu(fromSearch)[0].callback_data));
  await waitFor(() => (db.prepare('SELECT due_at AS dueAt FROM reminders WHERE entry_id = ?').get(saved.id) as { dueAt: number }).dueAt !== firstDue,
    'same reminder rescheduled after confirmation');
  assert.equal(entries().length, beforeLinkCount);
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM reminders WHERE entry_id = ?').get(saved.id) as { c: number }).c, 1);

  // No reference means fail closed: never create a bogus note from "for this".
  queue.push(privateText(129, 111, 'Поставь для этой записи напоминание на завтра в 11:00'));
  await waitFor(() => calls.some((call) => call.method === 'sendMessage' &&
    call.text?.includes('Не знаю, к какой записи привязать')), 'missing reference is rejected');
  assert.equal(entries().length, beforeLinkCount);

  // A duplicate with the same title but no category must never be selected
  // arbitrarily from a quoted title. This protects pre-existing bad data.
  const oldDuplicate = addEntry('111', 'старая команда про фильтр', db, { classification: {
    title: saved.title, kind: 'task', tags: [], confidence: 1,
  }, source: 'rules' });
  const countWithDuplicate = entries().length;
  const ambiguousLink = privateText(130, 111, 'Поставь для этой записи напоминание на пятницу в 12:00', 90008);
  (ambiguousLink.message as Record<string, unknown>).reply_to_message = {
    ...botMessage(90008, 111), text: saved.title,
  };
  queue.push(ambiguousLink);
  await waitFor(() => calls.some((call) => call.text?.includes('Нашёл несколько записей')),
    'same-title context must be clarified');
  assert.equal(entries().length, countWithDuplicate);
  assert.equal(db.prepare('SELECT 1 FROM reminders WHERE entry_id = ?').get(oldDuplicate.id), undefined);

  // A new, unquoted reminder request also reuses an exact existing title.
  const directSaved = addEntry('111', 'Открыть окно на кухне', db, { classification: {
    title: 'Открыть окно на кухне', kind: 'task', project: 'Дом', tags: [], confidence: 1,
  }, source: 'rules' });
  const exactCount = entries().length;
  const exactIndex = draftMessages().length;
  queue.push(privateText(131, 111, 'Напомни завтра в 14:00 открыть окно на кухне'));
  const exactDraft = await nextDraft(exactIndex);
  assert.match(exactDraft.text!, /для существующей записи/u);
  queue.push(press(132, 111, exactDraft.message_id, menu(exactDraft)[0].callback_data));
  await waitFor(() => Boolean(db.prepare('SELECT 1 FROM reminders WHERE entry_id = ?').get(directSaved.id)),
    'exact-title reminder is linked, not duplicated');
  assert.equal(entries().length, exactCount);
  assert.equal((db.prepare('SELECT project FROM entries WHERE id = ?').get(directSaved.id) as { project: string }).project, 'Дом');

  const title = 'Обслуживание гейзера на даче';
  const classification = { title, kind: 'task' as const, tags: [], confidence: 1 };
  const originalGeyser = addEntry('111', title, db, { classification, source: 'rules' });
  const geyserSearches = () => calls.filter((call) => call.method === 'sendMessage'
    && call.text?.startsWith('Найдено записей:') && call.text.includes(title));
  queue.push(privateText(133, 111, 'Найди задачу про гейзер'));
  await waitFor(() => geyserSearches().length === 1, 'single search result is sent');
  const [oldSearch] = geyserSearches();
  assert.match(oldSearch.text!, /Без категории/u);
  // The mock records sendMessage before the bot receives the HTTP ACK and
  // persists its search reference. Wait for the durable binding, then assert.
  await waitFor(() => Boolean(db.prepare('SELECT entry_id FROM telegram_search_results WHERE chat_id = ? AND message_id = ?')
    .get(111, oldSearch.message_id)), 'search result binding is persisted after Telegram ACK');
  assert.deepEqual(db.prepare('SELECT entry_id FROM telegram_search_results WHERE chat_id = ? AND message_id = ?')
    .get(111, oldSearch.message_id), { entry_id: originalGeyser.id });

  const home = ensureCategory(db, '111', 'Дом');
  db.prepare('UPDATE entries SET category_id = ?, project = ?, title = ?, updated_at = ? WHERE id = ?')
    .run(home.id, home.name, 'Позвонить мастеру по гейзеру', new Date(Date.now() + 1000).toISOString(), originalGeyser.id);
  const geyserCopy = addEntry('111', 'Вторая карточка', db, { classification, source: 'rules' });
  const geyserEntryCount = entries().length;
  await bot.stop();
  bot = startBot();

  const replyToOldSearch = privateText(134, 111, 'Поставь для этой записи напоминание на среду на 11');
  (replyToOldSearch.message as Record<string, unknown>).reply_to_message = {
    ...botMessage(oldSearch.message_id, 111), text: oldSearch.text,
  };
  const oldSearchDraftIndex = draftMessages().length;
  queue.push(replyToOldSearch);
  const oldSearchDraft = await nextDraft(oldSearchDraftIndex);
  assert.match(oldSearchDraft.text!, /Позвонить мастеру по гейзеру/u);
  queue.push(press(135, 111, oldSearchDraft.message_id, menu(oldSearchDraft)[0].callback_data));
  await waitFor(() => Boolean(db.prepare('SELECT 1 FROM reminders WHERE entry_id = ?').get(originalGeyser.id)),
    'old search still points to the original entry after restart');
  assert.equal(db.prepare('SELECT 1 FROM reminders WHERE entry_id = ?').get(geyserCopy.id), undefined);
  assert.equal(entries().length, geyserEntryCount);

  // Restore the shared title so the next search shows both entries.
  db.prepare('UPDATE entries SET title = ? WHERE id = ?').run(title, originalGeyser.id);
  queue.push(privateText(136, 111, 'Найди задачу про гейзер'));
  await waitFor(() => geyserSearches().length === 2, 'multiple search results are sent');
  const multiSearch = geyserSearches()[1];
  assert.match(multiSearch.text!, /Найдено записей: 2/u);
  const multiReply = privateText(137, 111, 'Поставь для этой записи напоминание на завтра в 12');
  (multiReply.message as Record<string, unknown>).reply_to_message = {
    ...botMessage(multiSearch.message_id, 111), text: multiSearch.text,
  };
  queue.push(multiReply);
  await waitFor(() => calls.some((call) => call.text?.includes('Выбери конкретную карточку')), 'multi-result reply asks to narrow results');
  assert.equal(db.prepare('SELECT 1 FROM reminders WHERE entry_id = ?').get(geyserCopy.id), undefined);
  assert.equal(entries().length, geyserEntryCount);

  const selectCopy = menu(multiSearch).find((button) => button.callback_data === `search-entry:${geyserCopy.id}`);
  assert.ok(selectCopy);
  queue.push(press(138, 111, multiSearch.message_id, selectCopy.callback_data));
  await waitFor(() => calls.some((call) => call.text?.startsWith('Выбрана запись')), 'specific search result can be selected');
  const selected = calls.find((call) => call.text?.startsWith('Выбрана запись'))!;
  assert.deepEqual(db.prepare('SELECT entry_id FROM telegram_search_results WHERE chat_id = ? AND message_id = ?')
    .get(111, selected.message_id), { entry_id: geyserCopy.id });

  // The same Telegram handlers must still require an explicit confirmation
  // and reject a duplicate even when a local proposal is immediately ready.
  await bot.stop();
  let proposals = 0;
  bot = startTelegramBot({ token: BOT_TOKEN, db, log, apiBaseURL: `http://127.0.0.1:${mockPort}`,
    routing: { policy: 'local-only', local: async () => {
      proposals++;
      return { status: 'ok', value: { newTopic: true, reasoning: 'private-sentinel',
        decision: { action: 'draft', classification: { title: 'Локальная проверка', kind: 'idea', confidence: 1 } } } };
    } },
  });
  const count = entries().length;
  const index = draftMessages().length;
  queue.push(privateText(140, 111, 'Локальная проверка'));
  const localDraft = await nextDraft(index);
  assert.equal(entries().length, count);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT state FROM telegram_drafts').all()), /private-sentinel/);
  const confirm = menu(localDraft)[0].callback_data;
  queue.push(press(141, 111, localDraft.message_id, confirm), press(142, 111, localDraft.message_id, confirm));
  await waitFor(() => calls.some(call => call.callback_query_id === '142'), 'duplicate processed');
  assert.equal(proposals, 1);
  assert.equal(db.prepare("SELECT data_policy FROM entries WHERE classification_source='local'").pluck().get(), 'local-only');
  assert.equal(entries().length, count + 1);
  assert.equal((entries().at(-1) as { classification_source: string }).classification_source, 'local');
  assert.doesNotMatch(JSON.stringify(calls), /private-sentinel/);

  const {telegramDrafts,prepareLocalPreview} = await import('../src/telegramDrafts.js');
  const fresh = telegramDrafts(db,true).begin('111','Сохрани сразу: билеты');
  const preview = prepareLocalPreview(db,'111',fresh.revision,'Europe/Moscow')!.preview(
    JSON.stringify({decision:{action:'draft',classification:{title:'Билеты',kind:'note',confidence:1}}}))!;
  assert.ok(preview.install(9901));
  const callback = `draft:${preview.revision}:s`;
  queue.push(press(143,333,9901,callback),press(144,111,9902,callback));
  await waitFor(() => calls.some(call => call.callback_query_id === '144'), 'wrong preview rejected');
  assert.equal(entries().length,count+1);
  queue.push(press(145,111,9901,callback),press(146,111,9901,callback));
  await waitFor(() => calls.some(call => call.callback_query_id === '146'), 'strict proposal confirmed once');
  assert.equal(entries().length,count+2);
  assert.equal(proposals,1);

  const {runPlannerJob,deliverPreview}=await import('../src/telegramDrafts.js');
  const privateDrafts=telegramDrafts(db,true);
  const input=privateDrafts.begin('111','Запиши маршрут');
  assert.equal(await runPlannerJob(db,'111',input.revision,'Europe/Moscow','',{
    owner:'111',boot:randomUUID(),device:randomUUID(),timeoutMs:5000,
    async admit({lease}){return {lease,status:'ready',reservation:randomUUID()};},
    async infer({lease,reservation}){return {lease,reservation,raw:JSON.stringify({
      decision:{action:'draft',classification:{title:'Маршрут',kind:'note',confidence:1}}})};}
  }),'pending');
  const rev=privateDrafts.get('111')!.revision;
  const saveButton=`draft:${rev}:s`;
  let actualId=0;
  const previewDeliveryResult=await deliverPreview(db,'111',rev,async ({owner,revision,nonce,state})=>{
    const message=await bot.api.sendMessage(Number(owner),'Предпросмотр · '+state.originalText);
    actualId=message.message_id;
    queue.push(privateText(147,111,'да'),press(148,111,actualId,saveButton));
    await waitFor(()=>calls.some(call=>call.callback_query_id==='148'),'before activation');
    if(message.chat.type!=='private') return;
    return {owner:String(message.chat.id),chatType:message.chat.type,messageId:message.message_id,revision,nonce};
  });
  assert.equal(previewDeliveryResult,'installed');
  assert.equal(entries().length,count+2);
  assert.equal(privateDrafts.get('111')!.messageId,actualId);
  await bot.api.editMessageReplyMarkup(111,actualId,{reply_markup:{inline_keyboard:[
    [{text:'Сохранить',callback_data:saveButton}]]}});
  queue.push(press(149,111,actualId,saveButton),press(150,111,actualId,saveButton));
  await waitFor(()=>calls.some(call=>call.callback_query_id==='150'),'durable proposal confirmed once');
  assert.equal(entries().length,count+3);
  assert.equal(proposals,1);

  const {deliverLocalCard}=await import('../src/bot.js');
  const record=addEntry('111','Проверка маршрута',db);
  const note={action:'draft',classification:{title:'Карта',kind:'note',confidence:1}};
  let seq=151;
  for(const [mode,decision,expected] of [
    ['wrong-edit',note,'Записать'],['lost-send',note,'Записать'],['lost-edit',note,'Записать'],['cancel',note,'Записать'],
    ['changed',note,'Записать'],['category',{action:'create_category',name:'Трекинг'},'Создать пустую'],
    ['status',{action:'update_entry',entryId:record.id,status:'archived'},'Изменить запись'],
    ['plan',{action:'plan',steps:[{tool:'create_category',name:'Кемпинг'}]},'Применить план'],
    ['reminder',{action:'reminder',title:'Карта',when:'завтра в 13:00'},'Напомнить'],
    ['note',note,'Записать']
  ] as const){
    const text=mode==='reminder'?'Напомни завтра в 13:00 взять карту':'Проверка маршрута';
    const seed=privateDrafts.begin('111',text);
    assert.equal(await runPlannerJob(db,'111',seed.revision,'Europe/Moscow',mode==='status'?'маршрута':'',{
      owner:'111',boot:randomUUID(),device:randomUUID(),timeoutMs:5000,
      async admit({lease}){return {lease,status:'ready',reservation:randomUUID()};},
      async infer({lease,reservation}){return {lease,reservation,raw:JSON.stringify({decision})};}
    }),'pending',mode);
    const revision=privateDrafts.get('111')!.revision;
    const prefix=mode==='reminder'?'remdraft':'draft';
    const cb=`${prefix}:${revision}:s`;
    let sent=0, edits=0, mid=0;
    const api:Parameters<typeof deliverLocalCard>[1]={
      async sendMessage(...args){
        sent++;
        const msg=await bot.api.sendMessage(...args);
        mid=msg.message_id;
        if(mode==='lost-send') throw Error('lost');
        if(mode==='changed') addEntry('111','Контекст',db);
        return msg;
      },
      async editMessageReplyMarkup(...args){
        edits++;
        const result=await bot.api.editMessageReplyMarkup(...args);
        if(mode==='wrong-edit' && result!==true) return {...result,message_id:mid+1};
        if(mode==='cancel') privateDrafts.remove('111',revision);
        if(mode==='lost-edit') throw Error('lost');
        return result;
      }
    };
    assert.equal(await deliverLocalCard(db,api,'333',revision),'refused');
    const result=await deliverLocalCard(db,api,'111',revision);
    assert.ok(cardTexts.get(mid)?.startsWith(expected),mode);
    assert.equal(calls.find(r=>r.method==='sendMessage'&&r.message_id===mid)?.reply_markup,undefined);
    assert.equal(edits,['lost-send','changed'].includes(mode)?0:1);
    assert.equal(await deliverLocalCard(db,api,'111',revision),'refused');
    assert.equal(sent,1);
    if(mode==='lost-edit'){
      const {default:Database}=await import('better-sqlite3');
      const reopened=new Database(join(dir,'bot.db'));
      (await import('../src/dataPolicy.js')).configurePolicy(reopened);
      try{
        assert.equal(await deliverLocalCard(reopened,api,'111',revision),'refused');
        assert.equal(telegramDrafts(reopened).get('111')!.state.previewDelivery?.phase,'editing');
        assert.equal(sent,1);
        assert.equal(edits,1);
      }finally{reopened.close();}
    }
    if(['wrong-edit','lost-send','lost-edit','cancel','changed'].includes(mode)){
      assert.equal(result,'unknown');
      const n=entries().length;
      queue.push(privateText(seq++,111,'да'),press(seq++,111,mid,cb));
      await waitFor(()=>calls.some(r=>r.callback_query_id===String(seq-1)),'inactive');
      assert.equal(entries().length,n);
      continue;
    }
    assert.equal(result,'installed');
    assert.equal(calls.find(r=>r.method==='editMessageReplyMarkup'&&r.message_id===mid)?.reply_markup?.inline_keyboard[0][0].callback_data,cb);
    const wrong=press(seq++,111,mid,cb);
    (wrong.callback_query as any).message.chat.id=333;
    queue.push(wrong,press(seq++,333,mid,cb));
    await waitFor(()=>calls.some(r=>r.callback_query_id===String(seq-1)),'foreign');
    assert.equal(privateDrafts.get('111')?.revision,revision);
    queue.push(press(seq++,111,mid,cb),press(seq++,111,mid,cb));
    await waitFor(()=>calls.some(r=>r.callback_query_id===String(seq-1)),'confirmed');
    if(mode==='status') assert.equal(db.prepare('SELECT status FROM entries WHERE id=?').pluck().get(record.id),'archived');
    if(mode==='category'||mode==='plan') assert.equal(db.prepare('SELECT count(*) FROM categories WHERE owner_id=? AND name=?')
      .pluck().get('111',mode==='plan'?'Кемпинг':'Трекинг'),1);
    if(mode==='reminder') assert.equal(db.prepare("SELECT count(*) FROM reminders r JOIN entries e ON r.entry_id=e.id WHERE e.original_text=?").pluck().get(text),1);
    if(mode==='note') assert.equal(db.prepare("SELECT count(*) FROM entries WHERE title='Карта' AND kind='note' AND data_policy='local-only'").pluck().get(),1);
    assert.equal(privateDrafts.get('111'),undefined);
  }
  assert.equal(proposals,1);

});


test('reminder time planning preserves local dates and asks about missing or ambiguous times', async () => {
  const { formatReminder, planReminder, reminderRequest } = await import('../src/reminderTime.js');
  const zone = 'Europe/Moscow';
  const now = Date.parse('2026-11-17T14:03:27Z');
  const input = reminderRequest('через 3 часа напомни купить билеты на новый год')!;
  const relative = planReminder(input, now, zone);
  assert.equal(relative.question, undefined);
  assert.equal(relative.draft.title, 'купить билеты на новый год');
  assert.equal(relative.draft.dueAt, Date.parse('2026-11-17T17:03:27Z'));
  assert.equal(formatReminder(relative.draft.dueAt!, zone), '17.11.2026 в 20:03 (МСК)');
  assert.equal(planReminder('через час 10 минут проверить тесты', now, zone).draft.dueAt, now + 70 * 60_000);
  assert.equal(planReminder('завтра в 7 вечера купить билеты', now, zone).draft.time, '19:00');
  assert.match(planReminder('завтра в 7 купить билеты', now, zone).question!, /07:00 или 19:00/u);
  const timeFirst = planReminder('купить билеты в 19:00', now, zone);
  assert.match(timeFirst.question!, /В какой день/u);
  assert.equal(planReminder('завтра', now, zone, timeFirst.draft).draft.dueAt, Date.parse('2026-11-18T16:00Z'));
  assert.match(planReminder('сегодня в 16:00 купить билеты', now, zone).question!, /уже прошло/u);
  assert.match(planReminder('31.11 в 10:00 купить билеты', now, zone).question!, /Такой даты нет/u);
  const { proposeReschedule, isRescheduleRequest } = await import('../src/reminderContext.js');
  const original = { entryId: 'reference', title: 'Купить Тане на новый год наушники',
    originalText: 'Купить Тане на новый год наушники', dueAt: Date.parse('2026-11-29T11:00:00Z'),
    timeZone: zone, status: 'sent' as const, entryStatus: 'active', telegramMessageId: 123 };
  const at = Date.parse('2026-11-29T14:51:00Z');
  assert.ok(isRescheduleRequest('перенеси на послезавтра'));
  assert.equal(proposeReschedule('перенеси на послезавтра', at, original).dueAt, Date.parse('2026-12-01T11:00:00Z'));
  assert.equal(proposeReschedule('лучше в 19:30', at, { ...original, dueAt: Date.parse('2026-12-01T11:00:00Z') }).dueAt,
    Date.parse('2026-12-01T16:30:00Z'), 'correction keeps the newly proposed date');
  assert.ok(proposeReschedule('перенеси', at, original).question);

  assert.match(planReminder('купить билеты сегодня или завтра в 19:00', now, zone).question!, /один вариант/u);
  const dst = planReminder('25.10.2026 в 02:30 позвонить', Date.parse('2026-10-23T12:00Z'), 'Europe/Amsterdam');
  assert.match(dst.question!, /перевода часов/u);
  assert.equal(dst.draft.dueAt, undefined);
});
