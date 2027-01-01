import { cloudDialog } from './cloudDialog.js';
import { isDeepStrictEqual } from 'node:util';
import { Bot, Context, InlineKeyboard } from 'grammy';
import type { Database } from 'better-sqlite3';
import type { Routing } from './llmProvider.js';
import { eligibleContext, eligibleProjects, pinPolicy } from './dataPolicy.js';
import { directSave, planConversation } from './conversation.js';
import { getExistingProjects, projectAllowlist } from './classifier.js';
import { deliverPreview, getDecision, TelegramDraft, telegramDrafts } from './telegramDrafts.js';
import type { Entry } from './db.js';
import { isTelegramUserAllowed } from './auth.js';
import { defaultReminderTimeZone, formatReminder, planReminder, reminderRequest } from './reminderTime.js';
import { reminders } from './reminders.js';
import { findCategory } from './categories.js';
import { AGENT_CONFIRM_TTL_MS, agentCandidates, findEntries, logConversation, reminderCandidates } from './agent.js';
import { findReferencedEntries, findSearchReference, isRescheduleRequest, proposeReschedule, resolveReminderReference, saveSearchReference } from './reminderContext.js';

export interface TelegramBotLog {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (obj: unknown, msg?: string) => void;
}

export interface TelegramBotOptions {
  token: string;
  db: Database;
  log: TelegramBotLog;
  /** If set, a "Open Mini App" inline button links to this origin. */
  webOrigin?: string;
  /** Override the Telegram API root URL (tests only; defaults to https://api.telegram.org). */
  apiBaseURL?: string;
  routing?: Routing;
}

// Single-instance bot. SQLite tracks text updates and the current draft revision,
// so a redelivery or an old button cannot confirm a draft twice.
export function startTelegramBot({ token, db, log, webOrigin, apiBaseURL, routing }: TelegramBotOptions): Bot {
  const bot = apiBaseURL
    ? new Bot(token, { client: { apiRoot: apiBaseURL } })
    : new Bot(token);
  // `web_app` (not plain `url`): only a Web App button makes Telegram inject
  // initData into the opened app, which the API requires for auth.
  const miniAppButton = webOrigin
    ? { reply_markup: { inline_keyboard: [[{ text: '📂 Открыть приложение', web_app: { url: webOrigin } }]] } }
    : undefined;
  bot.use(async (ctx, next) => {
    if (ctx.chat?.type !== 'private' || !ctx.from || ctx.chat.id !== ctx.from.id || !isTelegramUserAllowed(String(ctx.from.id))) return;
    await next();
  });
  const drafts = telegramDrafts(db, routing?.policy === 'local-only');
  const scheduled = reminders(db);
  let reminderTimeZone = process.env.REMINDER_TIME_ZONE || defaultReminderTimeZone;
  try {
    new Intl.DateTimeFormat('ru', { timeZone: reminderTimeZone });
  } catch {
    log.warn('Invalid REMINDER_TIME_ZONE, using Europe/Moscow');
    reminderTimeZone = defaultReminderTimeZone;
  }
  bot.command('start', (ctx) =>
    ctx.reply('Пришли мысль. Я предложу, как её записать, или задам вопрос. Можно поправить меня сообщением или нажать «✓ Сохранить».', miniAppButton));
  bot.command('help', (ctx) =>
    ctx.reply('Уточняй мысль обычным текстом. Чтобы сохранить, нажми «✓ Сохранить» или ответь «да». «Пока не сохраняй» отменяет черновик. Готовые записи доступны в приложении. Для напоминания напиши «Напомни завтра в 19:30 купить билеты». Список — /reminders. Беседа с историей — /chat.', miniAppButton));

  const dialog=cloudDialog(db,routing);
  const chatHelp='По команде /chat_on новые обычные сообщения и до двух последних пар вопрос–ответ передаются в Gemini. До 4096 символов, можно в несколько строк. Не отправляй секреты и личные данные. Старую историю не передаю. Для записи скажи «запиши …», для напоминания — «напомни …». /chat_new — начать заново. /chat_off — отозвать согласие на историю. Обычный режим обработки записей не изменится.';
  // grammY validates the command entity, including an optional @current_bot.
  for (const command of ['chat','chat_on','chat_new','chat_off']) bot.command(command,async ctx=>{
    const m=ctx.message!;
    const owner=String(ctx.from!.id);
    if (owner!==process.env.AI_CLOUD_OWNER_ID || m.forward_origin || m.via_bot || m.reply_to_message || m.external_reply || m.quote) return;
    if (ctx.match && command!=='chat_off') return;
    const result=db.transaction(()=>{
      if (!drafts.claim(ctx.update.update_id)) return;
      if ((command==='chat_on'||command==='chat_new') && drafts.get(owner))
        return 'Сначала заверши текущий черновик или напиши «отмена».';
      return dialog.change(owner,command,m.message_id);
    }).immediate();
    if (result) await ctx.reply(command==='chat' ? result+'\n'+chatHelp : result);
  });

  function reminderList(owner: string) {
    const list = scheduled.active(owner);
    const keyboard = new InlineKeyboard();
    const lines = list.slice(0, 10).map((item, index) => {
      const order = index + 1;
      if (item.status !== 'sending') keyboard.text(`Отменить №${order}`, `rem:${item.entry_id}:c`).row();
      const state = item.status === 'failed' ? ' · не доставлено'
        : item.status === 'sending' ? ' · отправляется'
          : item.attempts > 0 ? ' · ожидает повторной отправки' : '';
      return `${order}. ${item.title} — ${formatReminder(item.due_at, item.time_zone)}${state}`;
    });
    if (list.length > 10) lines.push('Показаны ближайшие 10 напоминаний.');
    return { text: lines.join('\n') || 'Активных напоминаний нет.', reply_markup: keyboard };
  }

  bot.command('reminders', async (ctx) => {
    const { text, reply_markup } = reminderList(String(ctx.from!.id));
    await ctx.reply(text, { reply_markup });
  });

  async function clearKeyboard(ctx: Context, messageId: number | null | undefined) {
    if (messageId == null || !ctx.chat) return;
    try { await ctx.api.editMessageReplyMarkup(ctx.chat.id, messageId, { reply_markup: { inline_keyboard: [] } }); }
    catch { log.warn('Could not clear Telegram draft keyboard'); }
  }

  async function clearDraftKeyboard(ctx: Context, draft?: TelegramDraft) {
    const decision = draft && getDecision(draft);
    if (draft?.state.reminder || ['draft', 'create_category', 'update_entry', 'plan'].includes(decision?.action ?? '') || (decision?.action === 'clarify' && decision.choices.length)) {
      await clearKeyboard(ctx, draft?.messageId);
    }
  }

  async function showSaved(ctx: Context, draft: TelegramDraft, entry: Entry) {
    const project = entry.project === 'Inbox' ? 'без категории' : `в «${entry.project}»`;
    const text = `✓ Сохранено ${project}\n${entry.title}`;
    if (draft.messageId != null && ctx.chat) {
      try {
        await ctx.api.editMessageText(ctx.chat.id, draft.messageId, text, { reply_markup: { inline_keyboard: [] } });
        return;
      } catch {
        await clearKeyboard(ctx, draft.messageId);
      }
    }
    await ctx.reply(text);
  }

  async function showAgentResult(ctx: Context, draft: TelegramDraft, result: NonNullable<ReturnType<typeof drafts.confirmAction>>) {
    const display = (item: typeof result): string => item.action === 'batch'
      ? item.steps.map((step) => display(step)).join('\n')
      : item.action === 'expired' ? 'План устарел, ничего не изменено. Повтори запрос.'
      : item.action === 'cancelled_reminder' ? '✓ Напоминание отменено.'
      : item.action === 'rescheduled_reminder' ? `✓ Перенесено: ${item.title}\n${formatReminder(item.dueAt, item.timeZone)}`
      : item.action === 'renamed_category' ? `✓ Категория переименована в «${item.name}».`
      : item.action === 'deleted_category' ? `✓ Категория «${item.name}» удалена, записи сохранены.`
      : item.action === 'created_category' ? `✓ Категория «${item.name}» создана.`
      : item.action === 'updated' ? `✓ Изменено: ${item.title}\nСтатус: ${statusLabels[item.status] ?? item.status}\nКатегория: ${item.category ?? 'Без категории'}`
      : item.action === 'stale' ? 'План устарел: данные записи или напоминания изменились. Ничего не изменено.'
      : item.action === 'missing' ? 'Запись не найдена. Ничего не изменено.'
      : 'Действие не выполнено: некорректные параметры.';
    const label = display(result);
    if (draft.messageId != null && ctx.chat) {
      try {
        await ctx.api.editMessageText(ctx.chat.id, draft.messageId, label, { reply_markup: { inline_keyboard: [] } });
        return;
      } catch { await clearKeyboard(ctx, draft.messageId); }
    }
    await ctx.reply(label);
  }

  async function showReminderResult(
    ctx: Context,
    draft: TelegramDraft,
    result: NonNullable<ReturnType<typeof drafts.confirmReminder>>,
  ) {
    const text = 'stale' in result
      ? 'Карточка или напоминание изменились. Ничего не создано. Повтори запрос.'
      : result.expired
        ? 'Это время уже прошло. На когда перенести напоминание?'
        : `✓ ${result.linked ? 'Напоминание привязано к существующей записи' : 'Напомню'} ${formatReminder(result.dueAt, result.timeZone)}
${result.title}`;
    if (draft.messageId != null && ctx.chat) {
      try {
        await ctx.api.editMessageText(ctx.chat.id, draft.messageId, text, { reply_markup: { inline_keyboard: [] } });
        return;
      } catch {
        await clearKeyboard(ctx, draft.messageId);
      }
    }
    await ctx.reply(text);
  }

  async function showReminderDraft(ctx: Context, owner: string, draft: TelegramDraft, previous?: TelegramDraft) {
    await clearDraftKeyboard(ctx, previous);
    const {text,keyboard}=reminderCard(draft);
    const message = await ctx.reply(text, { reply_markup: keyboard });
    if (!drafts.attach(owner, draft.revision, message.message_id)) {
      await clearKeyboard(ctx, message.message_id);
    }
  }

  function beginReminder(owner: string, text: string, previous: TelegramDraft | undefined, input: string, now: number) {
    const draft = drafts.begin(owner, text, previous, now);
    const existing = previous?.state.reminder?.draft;
    draft.state.source = previous?.state.source;
    draft.state.targetEntry = previous?.state.targetEntry;
    draft.state.reminder = planReminder(input, now, existing?.timeZone ?? reminderTimeZone, existing,
      { scheduleOnly: Boolean(previous?.state.targetEntry) });
    drafts.update(owner, draft.revision, draft.state);
    return draft;
  }

  async function respond(ctx: Context, owner: string, draft: TelegramDraft, previous: TelegramDraft | undefined, saveDirectly: boolean) {
    await clearDraftKeyboard(ctx, previous);
    const pinned = pinPolicy(db, owner, routing, { revision: draft.revision });
    if (draft.state.replyContext !== undefined) pinned.policy = 'local-only';
    const stored = drafts.get(owner);
    if (stored?.revision !== draft.revision || JSON.stringify(stored.state) !== JSON.stringify(draft.state)) return;
    const projects = [...new Set([...(pinned.permitted?.() ? eligibleProjects(db, owner) : getExistingProjects(db, owner)), ...projectAllowlist])];
    const requestedManagement = !/^найди\s/iu.test(draft.state.turns.at(-1)?.text ?? "") && /(?:категори|создай|отмет|помет|перенес|перемест|покажи|найди|ищи|список|заверш|архивир|готово|измен[иь]|отмени|напоминан)/iu.test(draft.state.turns.at(-1)?.text ?? '') || draft.state.turns.some((turn) => turn.decision?.action === 'update_entry');
    const candidates = requestedManagement || draft.state.replyContext ? agentCandidates(db, owner) : [];
    // Replying to an older entry must work even if it is no longer among
    // the latest 40 shown to Gemini.
    const search = findSearchReference(db, owner, ctx.chat!.id, draft.state.replyTelegramMessageId);
    if (draft.state.replyContext) {
      const direct = resolveReminderReference(db, owner, ctx.chat!.id,
        draft.state.replyTelegramMessageId, draft.state.replyContext);
      const references = search ? (search.id === null ? [] : [search])
        : findReferencedEntries(db, owner, draft.state.replyContext);
      if (direct.kind !== 'match' && references.length > 1 && requestedManagement && !draft.state.targetReminderVersions) {
        drafts.remove(owner, draft.revision);
        await ctx.reply('Нашёл несколько записей с таким названием. Уточни, какую именно изменить.');
        return;
      }
      const linkedId = direct.kind === 'match' ? direct.reminder.entryId : references[0]?.id;
      if (linkedId && !candidates.some((c) => c.id === linkedId)) {
        const linked = db.prepare(`SELECT id, title, status, NULLIF(project, 'Inbox') AS category, updated_at
          FROM entries WHERE id = ? AND owner_id = ?`).get(linkedId, owner) as (typeof candidates)[number] | undefined;
        if (linked) candidates.unshift(linked);
      }
    }
    const upcoming = requestedManagement ? reminderCandidates(db, owner) : [];
    if (!eligibleContext(db, owner, candidates, upcoming)) {
      pinned.policy = 'local-only';
      db.prepare("UPDATE telegram_drafts SET data_policy='local-only' WHERE owner_id=? AND revision=?").run(owner, draft.revision);
    }
    // Contextual reminder reschedules were parsed and owner-checked before
    // reaching the LLM. Never allow the LLM to override their target/time.
    const state = draft.state.targetReminderVersions && draft.state.source === 'rules'
      ? draft.state
      : await planConversation(draft.state, projects, reminderTimeZone, candidates, upcoming, pinned);
    if (state.source === 'gemini' && !pinned.permitted?.()) return;
    const planned = state.turns.at(-1)?.decision;
    if (planned?.action === 'update_entry') {
      const target = candidates.find((c) => c.id === planned.entryId);
      if (!target || (search && target.id !== search.id) || (!planned.status && planned.category === undefined)) {
        state.turns[state.turns.length - 1].decision = { action: 'reply', text: 'Не смог однозначно выбрать запись. Уточни название или найди её в приложении.' };
      } else {
        state.targetVersion = target.updated_at;
      }
    }
    if (planned?.action === 'plan') {
      const versions: Record<string, string> = {};
      let invalid = false;
      for (const step of planned.steps) {
        if (search && 'entryId' in step && step.entryId !== search.id) invalid = true;
        if (step.tool === 'update_entry') {
          const target = candidates.find((c) => c.id === step.entryId);
          if (!target || (!step.status && step.category === undefined)) invalid = true;
          else versions[target.id] = target.updated_at;
        } else if (step.tool === 'reschedule_reminder') {
          if (!state.targetReminderVersions?.[step.entryId]) invalid = true;
        } else if (step.tool === 'cancel_reminder') {
          if (!upcoming.some((item) => item.entryId === step.entryId)) invalid = true;
        }
      }
      if (invalid) {
        state.turns[state.turns.length - 1].decision = { action: 'reply', text: 'Не могу однозначно определить все записи или напоминания для действия. Уточни запрос.' };
      } else state.targetVersions = versions;
    }
    if (planned?.action === 'plan' || planned?.action === 'update_entry' || planned?.action === 'create_category') {
      state.expiresAt = Date.now() + AGENT_CONFIRM_TTL_MS;
    }
    const decision = state.turns.at(-1)?.decision;
    // The model can classify a contextual command as a reminder even when its
    // wording does not match reminderRequest(). Bind it to the referenced
    // saved entry before presenting any confirmation button.
    if (state.reminder && !state.targetEntry && draft.state.replyContext) {
      const context = draft.state.replyContext;
      const ref = resolveReminderReference(db, owner, ctx.chat!.id,
        draft.state.replyTelegramMessageId, context);
      const matches = search ? (search.id === null ? [] : [search])
        : ref.kind === 'match'
          ? db.prepare(`SELECT id, title, updated_at, status FROM entries WHERE owner_id = ? AND id = ?`)
            .all(owner, ref.reminder.entryId) as { id: string; title: string; updated_at: string; status: string }[]
          : findReferencedEntries(db, owner, context);
      if (matches.length !== 1) {
        drafts.remove(owner, draft.revision);
        await ctx.reply(matches.length ? 'Нашёл несколько похожих записей. Уточни конкретную карточку.'
          : 'Не нашёл исходную запись. Уточни её название — новую карточку не создаю.');
        return;
      }
      if (matches[0].status !== 'active') {
        drafts.remove(owner, draft.revision);
        await ctx.reply('Задача уже завершена или архивирована. Напоминание не создано.');
        return;
      }
      const attached = db.prepare(`SELECT due_at AS dueAt, status FROM reminders WHERE owner_id = ? AND entry_id = ?`)
        .get(owner, matches[0].id) as { dueAt: number; status: string } | undefined;
      if (attached?.status === 'sending') {
        drafts.remove(owner, draft.revision);
        await ctx.reply('Напоминание уже отправляется. Повтори запрос после доставки.');
        return;
      }
      state.replyContext = context;
      state.targetEntry = { id: matches[0].id, updatedAt: matches[0].updated_at, reminder: attached };
      state.reminder.draft.title = matches[0].title;
    }
    // Without Telegram reply context, reuse an existing entry only if the
    // normalized reminder title matches one and only one unfinished entry.
    // Similar but non-identical names must never be merged by a guess.
    if (state.reminder && !state.targetEntry && !draft.state.replyContext) {
      const matches = findReferencedEntries(db, owner, state.reminder.draft.title)
        .filter((entry) => entry.status === 'active');
      if (matches.length > 1) {
        drafts.remove(owner, draft.revision);
        await ctx.reply('Есть несколько задач с таким названием. Уточни конкретную запись, чтобы не создать дубль.');
        return;
      }
      if (matches.length === 1) {
        const reminder = db.prepare(`SELECT due_at AS dueAt, status FROM reminders WHERE owner_id = ? AND entry_id = ?`)
          .get(owner, matches[0].id) as { dueAt: number; status: string } | undefined;
        if (reminder?.status === 'sending') {
          drafts.remove(owner, draft.revision);
          await ctx.reply('У этой задачи напоминание уже отправляется. Повтори запрос после доставки.');
          return;
        }
        state.targetEntry = { id: matches[0].id, updatedAt: matches[0].updated_at, reminder };
        state.reminder.draft.title = matches[0].title;
      }
    }
    if (!state.reminder && /(?:напоминан|напомни)/iu.test(draft.state.turns.at(-1)?.text ?? '')
      && /(?:для\s+(?:этой|этого|той|того)\s+(?:записи|задачи)|к\s+(?:этой|той)\s+(?:записи|задаче))/iu.test(draft.state.turns.at(-1)?.text ?? '')) {
      drafts.remove(owner, draft.revision);
      await ctx.reply('Не смог привязать напоминание к существующей записи. Уточни карточку — новую не создаю.');
      return;
    }
    if (!decision || !drafts.update(owner, draft.revision, state)) return;
    if (state.reminder) {
      await showReminderDraft(ctx, owner, { ...draft, state });
      return;
    }
    if (decision.action === 'draft' && saveDirectly) {
      const saved = drafts.confirm(owner, draft.revision, { allowNewCategory: false });
      if (saved) {
        await showSaved(ctx, draft, saved);
        return;
      }
    }

    let keyboard = new InlineKeyboard();
    let text: string;
    let searchEntryId: string | null | undefined;
    if (decision.action === 'draft' || decision.action === 'create_category' || decision.action === 'update_entry' || decision.action === 'plan') {
      const card=writeCard(db,owner,draft,decision,candidates,upcoming,reminderTimeZone);
      if(!card) return;
      text=card.text;
      keyboard=card.keyboard;
    } else if (decision.action === 'find_entries') {
      const found = findEntries(db, owner, decision.query);
      searchEntryId = found.length === 1 ? found[0].id : null;
      text = found.length ? `Найдено записей: ${found.length}\n${found.map((entry) => `• ${entry.title} — ${entry.category ?? 'Без категории'} (${statusLabels[entry.status] ?? entry.status})`).join('\n')}` : 'Совпадений нет. Попробуй другое название.';
      if (found.length === 1) {
        state.contextOnly = true;
        state.replyContext = `${found[0].title} — ${found[0].category ?? 'Без категории'}`;
        drafts.update(owner, draft.revision, state);
      } else {
        drafts.remove(owner, draft.revision);
        for (const [index, entry] of found.entries()) {
          keyboard.text(`Выбрать ${index + 1}. ${entry.title.slice(0, 40)}`, `search-entry:${entry.id}`).row();
        }
      }
    } else if (decision.action === 'clarify') {
      text = decision.question;
      for (const [i, choice] of decision.choices.entries()) keyboard.text(choice, `draft:${draft.revision}:${i}`).row();
    } else if (decision.action === 'reply') {
      text = decision.text;
    } else {
      return;
    }
    const hasKeyboard = keyboard.inline_keyboard.some((row) => row.length);
    const message = await ctx.reply(text, hasKeyboard ? { reply_markup: keyboard } : undefined);
    if (searchEntryId !== undefined) {
      saveSearchReference(db, owner, ctx.chat!.id, message.message_id, searchEntryId);
    }
    logConversation(db, owner, 'assistant', text);
    if (searchEntryId !== null && !drafts.attach(owner, draft.revision, message.message_id) && hasKeyboard) {
      await clearKeyboard(ctx, message.message_id);
    }
  }

  const takeText = db.transaction((updateId: number, owner: string, text: string, chatId: number, now: number,
    replyingTo?: number, replyContext?: string, forwarded = false, directId?:number) => {
    if (!drafts.claim(updateId)) return { action: 'ignore' } as const;
    if (directId!==undefined && dialog.stale(owner,directId)) return { action:'ignore' } as const;
    const previous = drafts.get(owner);
    if (!previous && directId!==undefined && !forwarded && !directSave(text) && reminderRequest(text)===undefined
      && !/^(?:да,?\s+(?:запиши|сохрани)|подтверждаю|сохрани|запиши|отмена|отмени|(?:пока )?не (?:сохраняй|записывай|напоминай))[.!]*$/iu.test(text)
      && !/^(?:найди|покажи|создай|измени|отметь|пометь|перенеси|перемести|отмени|удали|переименуй|архивируй|заверши|ищи)\s/iu.test(text)) {
      const chat=dialog.start(owner,directId,text);
      if (chat) return chat;
    }
    logConversation(db, owner, 'user', text, replyContext);
    // An ordinary forwarded message is a reference, not a new note. Keep it
    // only as dialogue context; the next user message contains the command.
    if (forwarded) {
      const draft = drafts.begin(owner, text, undefined, now);
      draft.state.turns = [];
      draft.state.originalText = '';
      draft.state.replyContext = text.slice(0, 600);
      draft.state.contextOnly = true;
      drafts.update(owner, draft.revision, draft.state);
      return { action: 'forward-context', previous } as const;
    }
    const previousDecision = previous && getDecision(previous);
    const priorReschedule = previousDecision?.action === 'plan'
      ? previousDecision.steps.find((step) => step.tool === 'reschedule_reminder') : undefined;
    const referenceText = replyContext ?? ((previous?.state.contextOnly || priorReschedule)
      ? previous?.state.replyContext : undefined);
    const referenceId = replyingTo ?? (priorReschedule ? previous?.state.replyTelegramMessageId
      : previous?.state.contextOnly && referenceText ? previous.messageId ?? undefined : undefined);
    const search = findSearchReference(db, owner, chatId, referenceId);
    const simpleControl = /^(?:да|подтверждаю|сохрани|запиши|нет|отмена|отмени)$/iu.test(text.trim());
    const reminderForEntry = /(?:напоминан|напомни|напоминай)/iu.test(text)
      && Boolean(referenceText || /(?:для|к)\s+(?:этой|этого|той|того)\s+(?:записи|задачи|задаче)/iu.test(text));
    if (search?.id === null && !simpleControl && (reminderForEntry || isRescheduleRequest(text))) {
      return { action: 'context-error', message: 'В этом сообщении нет одной доступной записи. Выбери конкретную карточку под результатами или уточни поиск.' } as const;
    }
    if (reminderForEntry && !isRescheduleRequest(text) && !simpleControl) {
      if (!referenceText) return { action: 'context-error', message: 'Не знаю, к какой записи привязать напоминание. Найди её в боте и ответь на результат или перешли запись.' } as const;
      const linkedReminder = resolveReminderReference(db, owner, chatId, referenceId, referenceText);
      const matches = search ? (search.id === null ? [] : [search])
        : linkedReminder.kind === 'match'
          ? db.prepare(`SELECT id, title, updated_at, status FROM entries WHERE owner_id = ? AND id = ?`)
            .all(owner, linkedReminder.reminder.entryId) as { id: string; title: string; updated_at: string; status: string }[]
          : findReferencedEntries(db, owner, referenceText);
      if (matches.length !== 1) return { action: 'context-error', message: matches.length
        ? 'Нашёл несколько записей. Ответь на сообщение с одной конкретной записью.'
        : 'Не нашёл исходную запись. Уточни её название — новую карточку не создаю.' } as const;
      const target = matches[0];
      if (target.status !== 'active')
        return { action: 'context-error', message: 'Задача уже завершена или архивирована. Напоминание не создано.' } as const;
      const current = db.prepare(`SELECT due_at AS dueAt, status FROM reminders WHERE owner_id = ? AND entry_id = ?`)
        .get(owner, target.id) as { dueAt: number; status: string } | undefined;
      if (current?.status === 'sending') return { action: 'context-error', message: 'Напоминание уже отправляется. Повтори запрос после доставки.' } as const;
      const draft = drafts.begin(owner, text, undefined, now);
      draft.state.source = 'rules';
      draft.state.replyContext = referenceText;
      draft.state.replyTelegramMessageId = referenceId;
      draft.state.targetEntry = { id: target.id, updatedAt: target.updated_at, reminder: current };
      const parsed = text.replace(/^.*?(?:напоминан(?:ие|ия|ию|ий|ия)?|напомни|напоминай)\s*/iu, '').trim()
        .replace(/(?:^|\s)на\s+(\d{1,2})\s*$/iu, (found, hour: string) => {
          const value = Number(hour);
          return value <= 23 ? ` в ${String(value).padStart(2, '0')}:00` : found;
        });
      draft.state.reminder = planReminder(parsed || text, now, reminderTimeZone,
        { title: target.title, timeZone: reminderTimeZone }, { scheduleOnly: true });
      drafts.update(owner, draft.revision, draft.state);
      return { action: 'reminder', previous, draft } as const;
    }
    if (referenceText && !simpleControl && (isRescheduleRequest(text) || Boolean(priorReschedule))) {
      const reference = resolveReminderReference(db, owner, chatId, referenceId, referenceText);
      if (reference.kind !== 'match') {
        return { action: 'context-error', message: reference.kind === 'ambiguous'
          ? 'Нашёл несколько похожих напоминаний. Уточни, какое нужно перенести.'
          : 'Не нашёл это напоминание среди твоих записей. Уточни его название.' } as const;
      }
      const target = reference.reminder;
      if (!['pending', 'sent', 'failed'].includes(target.status) || target.entryStatus !== 'active') {
        return { action: 'context-error', message: 'Это напоминание уже закрыто или отправляется. Ничего не изменено.' } as const;
      }
      const proposalBase = priorReschedule?.tool === 'reschedule_reminder' && priorReschedule.entryId === target.entryId
        ? { ...target, dueAt: priorReschedule.dueAt } : target;
      const planned = proposeReschedule(text, now, proposalBase);
      if (planned.dueAt === undefined) return { action: 'context-error', message: planned.question! } as const;
      const draft = drafts.begin(owner, text, undefined, now);
      draft.state.source = 'rules';
      draft.state.replyContext = referenceText;
      draft.state.replyTelegramMessageId = referenceId;
      draft.state.turns[0].decision = {
        action: 'plan', steps: [{ tool: 'reschedule_reminder', entryId: target.entryId, dueAt: planned.dueAt }],
      };
      draft.state.targetReminderVersions = { [target.entryId]: { dueAt: target.dueAt, status: target.status } };
      draft.state.expiresAt = Date.now() + AGENT_CONFIRM_TTL_MS;
      drafts.update(owner, draft.revision, draft.state);
      return { action: 'plan', previous, draft } as const;
    }
    if (previous?.state.contextOnly && replyingTo == null) {
      if (/^(?:отмена|отмени|нет|(?:пока )?не (?:сохраняй|записывай|напоминай))$/iu.test(text.trim())) {
        drafts.remove(owner, previous.revision);
        return { action: 'cancel', previous } as const;
      }
      if (/^(?:да|подтверждаю|сохрани|запиши)$/iu.test(text.trim())) {
        return { action: 'context-error', message: 'Напиши, что нужно сделать с пересланным сообщением.' } as const;
      }
      const draft = drafts.begin(owner, text, undefined, now);
      draft.state.replyContext = referenceText;
      draft.state.replyTelegramMessageId = referenceId;
      drafts.update(owner, draft.revision, draft.state);
      return { action: 'plan', previous, draft } as const;
    }
    if (replyingTo != null && replyingTo !== previous?.messageId) {
      // An old message is context for a NEW plan, never a way to confirm
      // an old callback/revision or accidentally confirm the current draft.
      if (/^(?:да|подтверждаю|сохрани|запиши)$/iu.test(text)) return { action: 'stale' } as const;
      const draft = drafts.begin(owner, text, undefined, now);
      draft.state.replyContext = referenceText?.slice(0, 600);
      draft.state.replyTelegramMessageId = replyingTo;
      drafts.update(owner, draft.revision, draft.state);
      return { action: 'plan', previous, draft } as const;
    }
    const control = text.toLowerCase().replace(/[.!]+$/u, '').trim();
    const decision = previous && getDecision(previous);
    if (/^(?:да(?:,?\s+(?:запиши|сохрани))?|подтверждаю|сохрани|запиши)$/u.test(control)) {
      if (!previous) return { action: 'empty' } as const;
      if (previous.state.reminder) {
        const result = drafts.confirmReminder(owner, previous.revision, chatId);
        if (result) return { action: 'reminder-result', previous, result } as const;
        return { action: 'reminder-question', question: previous.state.reminder.question } as const;
      }
      if (decision?.action === 'create_category' || decision?.action === 'update_entry' || decision?.action === 'plan') {
        const result = drafts.confirmAction(owner, previous.revision);
        return result ? { action: 'agent-result', previous, result } as const : { action: 'empty' } as const;
      }
      if (decision?.action === 'draft') {
        const saved = drafts.confirm(owner, previous.revision);
        return saved ? { action: 'saved', previous, saved } as const : { action: 'empty' } as const;
      }
    }
    if (/^(?:отмена|отмени|(?:пока )?не (?:сохраняй|записывай|напоминай))$/u.test(control)
      || (control === 'нет' && (!previous || ['draft', 'create_category', 'update_entry', 'plan'].includes(decision?.action ?? '') || previous.state.reminder))) {
      if (previous) drafts.remove(owner, previous.revision);
      return { action: 'cancel', previous } as const;
    }
    if (!referenceText && /(?:напоминан|напомни)/iu.test(text)
      && /(?:для|к)\s+(?:(?:этой|этого|той|того)\s+)?(?:записи|задачи|задаче)/iu.test(text)) {
      return { action: 'context-error', message: 'Не знаю, к какой записи привязать напоминание. Найди карточку и ответь на сообщение с ней.' } as const;
    }
    const request = directSave(text) ? undefined : reminderRequest(text);
    if (request !== undefined) {
      const parsed = planReminder(request, now, reminderTimeZone);
      const matches = parsed.draft.title
        ? findReferencedEntries(db, owner, parsed.draft.title).filter((entry) => entry.status === 'active')
        : [];
      if (matches.length > 1) {
        return { action: 'context-error', message: 'Нашёл несколько существующих записей с таким названием. Уточни нужную, чтобы не создать дубль.' } as const;
      }
      const existing = matches.length === 1
        ? db.prepare(`SELECT due_at AS dueAt, status FROM reminders WHERE owner_id = ? AND entry_id = ?`)
          .get(owner, matches[0].id) as { dueAt: number; status: string } | undefined
        : undefined;
      if (existing?.status === 'sending') return { action: 'context-error', message: 'Напоминание уже отправляется. Повтори запрос после доставки.' } as const;
      const draft = beginReminder(owner, text, undefined, request, now);
      if (matches.length === 1) {
        draft.state.targetEntry = { id: matches[0].id, updatedAt: matches[0].updated_at, reminder: existing };
        draft.state.reminder = planReminder(request, now, reminderTimeZone,
          { title: matches[0].title, timeZone: reminderTimeZone }, { scheduleOnly: true });
        drafts.update(owner, draft.revision, draft.state);
      }
      return { action: 'reminder', previous, draft } as const;
    }
    if (previous?.state.reminder && !directSave(text)) {
      return { action: 'reminder', previous, draft: beginReminder(owner, text, previous, text, now) } as const;
    }
    return { action: 'plan', previous, draft: drafts.begin(owner, text, previous?.state.reminder ? undefined : previous, now) } as const;
  });

  bot.on('message:text', async (ctx) => {
    const owner = String(ctx.from.id);
    const chatting = dialog.enabled(owner);
    const raw = chatting ? ctx.message.text.replace(/\r\n/g,'\n') : ctx.message.text;
    const text = raw.trim();
    if (chatting && /[\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(raw))
      return void ctx.reply('Убери управляющие символы. Переносы строк разрешены.');
    if (!text || text.startsWith('/')) return;
    if (text.length > 4096) return void ctx.reply('Сообщение длиннее 4096 символов. Разбей его на части.');
    const replied = ctx.message.reply_to_message;
    const relevantReply = replied && (replied.from?.id === ctx.me.id || replied.from?.id === ctx.from.id);
    // Do not let untrusted references fall through to a fresh cloud draft.
    if (chatting && (ctx.message.external_reply || ctx.message.via_bot ||
        (replied && (!relevantReply || !('text' in replied) || !replied.text)) || (ctx.message.quote && !relevantReply)))
      return void ctx.reply('Для беседы напиши сообщение без цитаты или ссылки на другой чат.');
    const result = takeText(ctx.update.update_id, owner, text, ctx.chat.id, ctx.message.date * 1000,
      relevantReply ? replied.message_id : undefined,
      relevantReply && 'text' in replied ? replied.text : undefined,
      'forward_origin' in ctx.message && Boolean(ctx.message.forward_origin),
      replied || ctx.message.external_reply || ctx.message.quote || ctx.message.via_bot ? undefined : ctx.message.message_id);
    switch (result.action) {
      case 'ignore': return;
      case 'dialog': {
        const answer=await planConversation({originalText:text,turns:[{text}]},[],reminderTimeZone,[],[],
          {permitted:result.permitted},result.history);
        if (!result.permitted()) return;
        const decision=answer.turns[0].decision;
        if (answer.source!=='gemini' || decision?.action!=='reply') {
          await ctx.reply('Не удалось получить ответ Gemini. Ничего не выполнено.');
          return;
        }
        const ack=await ctx.reply(decision.text,{link_preview_options:{is_disabled:true}});
        if (ack.chat.type==='private' && ack.chat.id===ctx.from.id && ack.text===decision.text &&
            Number.isSafeInteger(ack.message_id) && ack.message_id>ctx.message.message_id)
          result.acknowledge(decision.text);
        return;
      }
      case 'forward-context':
        await clearDraftKeyboard(ctx, result.previous);
        await ctx.reply('Получил пересланное сообщение. Что сделать с этой записью или напоминанием?');
        return;
      case 'context-error': await ctx.reply(result.message); return;
      case 'stale': await ctx.reply('Это сообщение уже не связано с активным черновиком.'); return;
      case 'empty': await ctx.reply('Сейчас нет черновика, готового к сохранению.'); return;
      case 'cancel':
        await clearDraftKeyboard(ctx, result.previous);
        await ctx.reply(result.previous ? 'Хорошо, не сохраняю.' : 'Активного черновика нет.');
        return;
      case 'saved': await showSaved(ctx, result.previous, result.saved); return;
      case 'agent-result': await showAgentResult(ctx, result.previous, result.result); return;
      case 'reminder': await showReminderDraft(ctx, owner, result.draft, result.previous); return;
      case 'reminder-result': await showReminderResult(ctx, result.previous, result.result); return;
      case 'reminder-question':
        await ctx.reply(result.question ?? 'Укажи дату и время напоминания.');
        return;
      case 'plan': await respond(ctx, owner, result.draft, result.previous, directSave(text));
    }
  });

  const takeButton = db.transaction((owner: string, revision: string, messageId: number | undefined, button: string) => {
    const previous = drafts.get(owner);
    if (previous?.revision !== revision || previous.messageId !== messageId) return;
    if (button === 'c') {
      drafts.remove(owner, revision);
      return { action: 'cancel', previous } as const;
    }
    if (button === 's' && (getDecision(previous)?.action === 'create_category' || getDecision(previous)?.action === 'update_entry' || getDecision(previous)?.action === 'plan')) {
      const result = drafts.confirmAction(owner, revision);
      if (result) return { action: 'agent-result', previous, result } as const;
    } else if (button === 's') {
      const saved = drafts.confirm(owner, revision);
      if (saved) return { action: 'saved', previous, saved } as const;
    } else {
      const decision = getDecision(previous);
      const choice = decision?.action === 'clarify' ? decision.choices[Number(button)] : undefined;
      if (choice) return { action: 'plan', previous, draft: drafts.begin(owner, choice, previous) } as const;
    }
  });

  bot.callbackQuery(/^search-entry:([0-9a-f-]{36})$/u, async (ctx) => {
    const owner = String(ctx.from.id);
    const chatId = ctx.chat!.id;
    const source = findSearchReference(db, owner, chatId, ctx.callbackQuery.message?.message_id);
    const entry = source?.id === null
      ? db.prepare('SELECT id, title FROM entries WHERE id = ? AND owner_id = ?')
        .get(ctx.match[1], owner) as { id: string; title: string } | undefined
      : undefined;
    if (!entry) {
      await ctx.answerCallbackQuery({ text: 'Запись больше недоступна.' });
      return;
    }
    await ctx.answerCallbackQuery();
    const message = await ctx.reply(`Выбрана запись «${entry.title}». Ответь на это сообщение, чтобы поставить напоминание.`);
    saveSearchReference(db, owner, chatId, message.message_id, entry.id);
  });

  bot.callbackQuery(/^draft:([0-9a-f-]{36}):(s|c|[0-2])$/u, async (ctx) => {
    const [, revision, button] = ctx.match;
    const owner = String(ctx.from.id);
    const result = takeButton(owner, revision, ctx.callbackQuery.message?.message_id, button);
    try {
      await ctx.answerCallbackQuery(result ? undefined : { text: 'Черновик уже изменился.' });
    } catch {
      log.warn('Could not acknowledge Telegram draft button');
    }
    if (result?.action === 'cancel') { await clearDraftKeyboard(ctx, result.previous); await ctx.reply('Хорошо, отменено.'); }
    if (result?.action === 'saved') await showSaved(ctx, result.previous, result.saved);
    if (result?.action === 'agent-result') await showAgentResult(ctx, result.previous, result.result);
    if (result?.action === 'plan') await respond(ctx, owner, result.draft, result.previous, false);
  });
  const takeReminderButton = db.transaction((owner: string, revision: string, messageId: number | undefined, button: string, chatId: number) => {
    const previous = drafts.get(owner);
    if (previous?.revision !== revision || previous.messageId !== messageId || !previous.state.reminder) return;
    if (button === 'c') {
      drafts.remove(owner, revision);
      return { action: 'cancel', previous } as const;
    }
    if (button === 's') {
      const result = drafts.confirmReminder(owner, revision, chatId);
      if (result) return { action: 'confirm', previous, result } as const;
      return;
    }
    if (!previous.state.reminder.question?.startsWith('В какой день') || previous.state.reminder.draft.date) return;
    const choice = button === 't' ? 'сегодня' : 'завтра';
    return { action: 'plan', previous, draft: beginReminder(owner, choice, previous, choice, Date.now()) } as const;
  });

  bot.callbackQuery(/^remdraft:([0-9a-f-]{36}):(s|c|t|m)$/u, async (ctx) => {
    if (!ctx.chat) return;
    const [, revision, button] = ctx.match;
    const owner = String(ctx.from.id);
    const result = takeReminderButton(owner, revision, ctx.callbackQuery.message?.message_id, button, ctx.chat.id);
    await ctx.answerCallbackQuery(result ? undefined : { text: 'Черновик уже изменился.' })
      .catch(() => log.warn('Could not acknowledge reminder draft button'));
    if (result?.action === 'confirm') await showReminderResult(ctx, result.previous, result.result);
    if (result?.action === 'plan') await showReminderDraft(ctx, owner, result.draft, result.previous);
    if (result?.action === 'cancel') {
      await clearDraftKeyboard(ctx, result.previous);
      await ctx.reply('Хорошо, не ставлю напоминание.');
    }
  });

  bot.callbackQuery(/^rem:([0-9a-f-]{36}):(c|d|z)$/u, async (ctx) => {
    const [, id, button] = ctx.match;
    const owner = String(ctx.from.id);
    const messageId = ctx.callbackQuery.message?.message_id;
    if (messageId == null) return;
    let text: string | undefined;
    if (button === 'c' && scheduled.cancel(id, owner)) text = 'Напоминание отменено.';
    if (button === 'd' && scheduled.archive(id, owner, messageId)) text = 'Запись в архиве.';
    if (button === 'z') {
      const snoozed = scheduled.snooze(id, owner, messageId);
      if (snoozed) text = `Напомню ${formatReminder(snoozed.dueAt, snoozed.timeZone)}.`;
    }
    await ctx.answerCallbackQuery({ text: text ?? 'Напоминание уже изменилось.' })
      .catch(() => log.warn('Could not acknowledge reminder button'));
    if (!text) return;
    if (button === 'c') {
      const list = reminderList(owner);
      await ctx.editMessageText(list.text, { reply_markup: list.reply_markup })
        .catch(() => log.warn('Could not refresh Telegram reminder list'));
    } else {
      await clearKeyboard(ctx, messageId);
    }
  });

  // Never surface internal stack traces to the user.
  bot.catch((err) => {
    log.error({ err: (err as Error).message }, 'Telegram update error');
    const ctx = (err as { ctx?: { reply?: (t: string) => Promise<unknown> } }).ctx;
    return ctx?.reply?.('Не получилось обработать сообщение, попробуй ещё раз.').catch(() => undefined);
  });
  bot.start({ allowed_updates: ['message', 'callback_query'], onStart: () => log.info('Telegram polling started') })
    .catch((err) => log.error({ err }, 'Telegram bot failed'));
  return bot;
}

const statusLabels: Record<string, string> = { active: 'Активные', archived: 'Архив' };
const kindLabels = {
  note: 'Заметка', idea: 'Идея', wish: 'Желание', task: 'Задача', event: 'Событие', purchase: 'Покупка',
};

function reminderCard(draft:TelegramDraft) {
  const reminder = draft.state.reminder!;
  const keyboard = new InlineKeyboard();
  const callback = `remdraft:${draft.revision}`;
  if (reminder.question?.startsWith('В какой день') && !reminder.draft.date) {
    keyboard.text('Сегодня', `${callback}:t`).text('Завтра', `${callback}:m`).row();
  } else if (!reminder.question) {
    keyboard.text('✓ Подтвердить', `${callback}:s`);
  }
  keyboard.text('Отмена', `${callback}:c`);
  const text = reminder.question
    ?? `${draft.state.targetEntry ? 'Поставить напоминание для существующей записи' : 'Напомнить'} ${formatReminder(reminder.draft.dueAt!, reminder.draft.timeZone)}?
${reminder.draft.title}`;
  return {text,keyboard};
}

function writeCard(db:Database,owner:string,draft:TelegramDraft,decision:NonNullable<ReturnType<typeof getDecision>>,
  candidates:ReturnType<typeof agentCandidates>,upcoming:ReturnType<typeof reminderCandidates>,reminderTimeZone:string) {
  const keyboard=new InlineKeyboard();
  let text:string;
  if (decision.action === 'draft') {
    const { title, kind, project } = decision.classification;
    const existing = project && findCategory(db, owner, project)?.name;
    const entryText = `${kindLabels[kind]}: ${title}`;
    if (project && project.trim().toLowerCase() !== 'inbox' && !existing) {
      text = `Создать категорию «${project}» и сохранить запись?\n${entryText}`;
      keyboard.text('✓ Создать и сохранить', `draft:${draft.revision}:s`);
    } else {
      const question = existing && existing !== 'Inbox' ? `Записать в «${existing}»?` : 'Записать?';
      text = `${question}\n${entryText}`;
      keyboard.text('✓ Сохранить', `draft:${draft.revision}:s`);
    }
  } else if (decision.action === 'create_category') {
    text = `Создать пустую категорию «${decision.name}»?`;
    keyboard.text('✓ Создать категорию', `draft:${draft.revision}:s`);
  } else if (decision.action === 'update_entry') {
    const target = candidates.find((c) => c.id === decision.entryId);
    if (!target) return;
    const changes = [
      decision.status !== undefined ? `Статус: ${statusLabels[target.status] ?? target.status} → ${statusLabels[decision.status]}` : undefined,
      decision.category !== undefined ? `Категория: ${target.category ?? 'Без категории'} → ${decision.category ?? 'Без категории'}${decision.category && !findCategory(db, owner, decision.category) ? ' (создать новую)' : ''}` : undefined,
    ].filter(Boolean).join('\n');
    text = `Изменить запись «${target.title}»?\n${changes}`;
    keyboard.text('✓ Применить', `draft:${draft.revision}:s`);
  } else if (decision.action === 'plan') {
    const steps = decision.steps.map((step, index) => {
      if (step.tool === 'create_category') return `${index + 1}. Создать категорию «${step.name}»`;
      if (step.tool === 'rename_category') return `${index + 1}. Переименовать категорию «${step.from}» → «${step.to}»`;
      if (step.tool === 'delete_category') return `${index + 1}. Удалить категорию «${step.name}» (записи сохранятся)`;
      if (step.tool === 'reschedule_reminder') {
        const item = db.prepare(`SELECT e.title, r.time_zone AS timeZone FROM reminders r
          JOIN entries e ON e.id = r.entry_id AND e.owner_id = r.owner_id
          WHERE r.entry_id = ? AND r.owner_id = ?`).get(step.entryId, owner) as { title: string; timeZone: string } | undefined;
        return `${index + 1}. Перенести напоминание «${item?.title ?? 'неизвестно'}» на ${formatReminder(step.dueAt, item?.timeZone ?? reminderTimeZone)}`;
      }
      if (step.tool === 'cancel_reminder') {
        const item = upcoming.find((r) => r.entryId === step.entryId);
        return `${index + 1}. Отменить напоминание «${item?.title ?? 'неизвестно'}»`;
      }
      const target = candidates.find((c) => c.id === step.entryId);
      const changes = [step.status ? `статус → ${statusLabels[step.status]}` : undefined,
        step.category !== undefined ? `категория → ${step.category ?? 'Без категории'}` : undefined].filter(Boolean).join(', ');
      return `${index + 1}. «${target?.title ?? 'неизвестно'}»: ${changes}`;
    });
    text = `Применить план из ${steps.length} действий?\n${steps.join('\n')}\nИзменения выполняются вместе: при ошибке — откат.`;
    keyboard.text('✓ Применить план', `draft:${draft.revision}:s`);
  } else return;
  keyboard.text('Отмена', `draft:${draft.revision}:c`);
  return {text,keyboard};
}

// Explicit isolated adapter. Never registered by startTelegramBot.
export function deliverLocalCard(db:Database,api:Pick<Bot['api'],'sendMessage'|'editMessageReplyMarkup'>,
  owner:string,revision:string) {
  const chat=Number(owner);
  if(!Number.isSafeInteger(chat)||chat<=0||String(chat)!==owner) return Promise.resolve('refused' as const);
  function render(state:TelegramDraft['state']){
    const draft={revision,state,messageId:null};
    const decision=getDecision(draft);
    if(!decision) return;
    if(decision.action==='reminder') {
      if(!state.reminder?.draft.dueAt || state.reminder.question) return;
      return reminderCard(draft);
    }
    const ids=decision.action==='update_entry'?[decision.entryId]:decision.action==='plan'
      ?decision.steps.flatMap(step=>step.tool==='update_entry'?[step.entryId]:[]):[];
    if(decision.action==='plan' && decision.steps.some(step=>!['create_category','update_entry'].includes(step.tool))) return;
    const candidates:ReturnType<typeof agentCandidates>=[];
    for(const id of ids){
      const row=db.prepare(`SELECT id,title,status,updated_at,NULL AS category FROM entries
        WHERE owner_id=? AND id=? AND updated_at=?`).get(owner,id,state.targetVersions?.[id]) as typeof candidates[number]|undefined;
      if(!row) return;
      candidates.push(row);
    }
    return writeCard(db,owner,draft,decision,candidates,[],defaultReminderTimeZone);
  }
  let shown:string;
  return deliverPreview(db,owner,revision,async ({state,nonce})=>{
    const card=render(state);
    if(!card) return;
    shown=card.text;
    const message=await api.sendMessage(chat,shown,{link_preview_options:{is_disabled:true}});
    if(message.chat.type!=='private'||message.chat.id!==chat||message.text!==shown) return;
    return {owner,revision,nonce,chatType:'private',messageId:message.message_id};
  },async ({messageId},state)=>{
    const card=render(state);
    if(!card||card.text!==shown) return false;
    const result=await api.editMessageReplyMarkup(chat,messageId,{reply_markup:card.keyboard});
    return result!==true && result.chat.type==='private' && result.chat.id===chat &&
      result.message_id===messageId && result.text===shown &&
      isDeepStrictEqual(result.reply_markup?.inline_keyboard,card.keyboard.inline_keyboard);
  });
}
