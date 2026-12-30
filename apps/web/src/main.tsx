import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Lightbulb, Plus, Search, Archive, ArchiveRestore, Trash2, Download, FolderPlus, Pencil } from 'lucide-react';
import './style.css';

type Entry = {
  id: string; original_text: string; title: string; kind: string;
  project: string; category_id: string | null; status: string; tags: string[]; ai_state: string; classification_source: 'local' | 'gemini' | 'rules' | null; created_at: string;
  reminder_due_at?: number | null;
  reminder_time_zone?: string | null;
  reminder_status?: keyof typeof REMINDER_LABELS | null;
};

type Category = { id: string; name: string; entry_count: number };
type AgentEvent = { id: string; action: string; outcome: string; summary: string; created_at: string };

declare global {
  interface Window {
    Telegram?: { WebApp?: { initData: string; ready: () => void; expand: () => void } };
  }
}

const KINDS = ['note', 'idea', 'wish', 'task', 'event', 'purchase'] as const;
const KIND_LABELS: Record<string, string> = {
  note: 'Заметка', idea: 'Идея', wish: 'Желание', task: 'Задача', event: 'Событие', purchase: 'Покупка',
};
const STATUS_LABELS: Record<string, string> = {
  active: 'Активные', archived: 'Архив',
};
const REMINDER_LABELS = {
  pending: 'Напомню', sending: 'Отправляется', sent: 'Напоминание отправлено',
  failed: 'Не удалось отправить напоминание', cancelled: 'Напоминание отменено',
};
const STATUSES = ['active', 'archived'] as const;

async function api(path: string, options: RequestInit = {}) {
  const headers: Record<string, string> = {
    'x-telegram-init-data': window.Telegram?.WebApp?.initData || '',
  };
  // Content-Type only with a body: Fastify rejects an empty JSON body with 400
  // (this broke DELETE, which has no body).
  if (options.body != null) headers['Content-Type'] = 'application/json';
  const r = await fetch('/api' + path, { ...options, headers: { ...headers, ...(options.headers as Record<string, string>) } });
  if (!r.ok) {
    const messages: Record<number, string> = {
      401: 'Требуется вход через Telegram',
      403: 'У этого аккаунта нет доступа к Recall',
    };
    const e = new Error(messages[r.status] ?? `Ошибка API: ${r.status}`);
    (e as Error & { status?: number }).status = r.status;
    throw e;
  }
  return r.json();
}

function Card({ x, categories, onChanged, onDelete }: { x: Entry; categories: Category[]; onChanged: () => void; onDelete: (id: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(x.title);
  const [tags, setTags] = useState((x.tags || []).join(', '));
  useEffect(() => { setTitle(x.title); setTags((x.tags || []).join(', ')); }, [x.id, x.title, x.project, x.tags]);
  async function send(patch: Record<string, unknown>) {
    try { await api('/entries/' + x.id, { method: 'PATCH', body: JSON.stringify(patch) }); onChanged(); }
    catch (e) { alert(String(e)); }
  }
  const saveTitle = () => { const v = title.trim(); if (v && v !== x.title) void send({ title: v }); else setTitle(x.title); };
  const saveTags = () => {
    const arr = tags.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 8);
    const next = JSON.stringify(arr);
    if (next !== JSON.stringify(x.tags || [])) void send({ tags: arr } as Record<string, unknown>);
  };
  const reminderDate = x.reminder_due_at && x.reminder_time_zone
    ? new Intl.DateTimeFormat('ru-RU', {
      timeZone: x.reminder_time_zone, dateStyle: 'short', timeStyle: 'short',
    }).format(x.reminder_due_at) + ' (' + (x.reminder_time_zone === 'Europe/Moscow' ? 'МСК' : x.reminder_time_zone) + ')'
    : null;
  const labels = { local: 'Разобрано локально', gemini: 'Разобрано Gemini', rules: 'Разобрано по правилам' };
  return (
    <article className="entry">
      <div className="entryhead">
        <span className="tag" title="Категория">{x.category_id ? `📁 ${x.project}` : "Без категории"}</span>
        <span className={'badge ' + (x.ai_state === 'done' ? 'ok' : x.ai_state === 'failed' ? 'err' : 'wait')}>
          {x.ai_state === 'done' ? (x.classification_source ? labels[x.classification_source] : 'Разобрано') : x.ai_state === 'failed' ? 'Не разобрано' : 'Ожидает разбор'}
        </span>
        <span className="date">{new Date(x.created_at).toLocaleDateString('ru-RU')}</span>
      </div>
      <h3>{x.title}</h3>
      {x.reminder_status && reminderDate && (
        <p>🔔 {REMINDER_LABELS[x.reminder_status]} · {reminderDate}</p>
      )}
      <p>{x.original_text}</p>
      {(x.tags || []).length > 0 && (
        <div className="entrytags">{x.tags.map((t) => <span key={t} className="mini">{t}</span>)}</div>
      )}
      <div className="entryfoot">
        <span className="mini">{KIND_LABELS[x.kind] ?? x.kind}</span>
        <span className="mini">{STATUS_LABELS[x.status] ?? x.status}</span>
        <button type="button" aria-expanded={editing} aria-controls={`entry-edit-${x.id}`} onClick={() => setEditing(!editing)}>
          {editing ? 'Закрыть' : 'Редактировать'}
        </button>
        {x.status === 'archived'
          ? <button title="Вернуть в активные" onClick={() => void send({ status: 'active' })}><ArchiveRestore size={16} /></button>
          : <button title="В архив" onClick={() => void send({ status: 'archived' })}><Archive size={16} /></button>}
        <button title="Удалить" className="danger" onClick={() => { if (confirm('Удалить запись?')) onDelete(x.id); }}>
          <Trash2 size={16} />
        </button>
      </div>
      <div id={`entry-edit-${x.id}`} hidden={!editing}>
        {editing && <div className="entryedit">
          <select value={x.kind} onChange={(e) => void send({ kind: e.target.value })} aria-label="Тип">
            {KINDS.map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
          </select>
          <select value={x.status} onChange={(e) => void send({ status: e.target.value })} aria-label="Статус">
            {STATUSES.map((k) => <option key={k} value={k}>{STATUS_LABELS[k]}</option>)}
          </select>
          <input value={title} onChange={(e) => setTitle(e.target.value)} onBlur={saveTitle} placeholder="Заголовок" maxLength={180} aria-label="Заголовок" />
          <label className="category-picker">Категория
            <select value={x.category_id || ''} onChange={(e) => void send({ category_id: e.target.value || null })} aria-label="Категория">
              <option value="">Без категории</option>
              {categories.map((c) => <option value={c.id} key={c.id}>{c.name}</option>)}
            </select>
          </label>
          <input value={tags} onChange={(e) => setTags(e.target.value)} onBlur={saveTags} placeholder="Теги через запятую" aria-label="Теги" />
        </div>}
      </div>
    </article>
  );
}

function App() {
  const [items, setItems] = useState<Entry[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [agentEvents, setAgentEvents] = useState<AgentEvent[]>([]);
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [categoryName, setCategoryName] = useState('');
  const [addingCategory, setAddingCategory] = useState(false);
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [listMode, setListMode] = useState<'active' | 'archived'>('active');
  const [error, setError] = useState('');
  const [authError, setAuthError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  async function refresh() {
    try {
      const [entries, groups, activity] = await Promise.all([api('/entries'), api('/categories'), api('/agent/activity')]);
      setItems(entries);
      setCategories(groups);
      setAgentEvents(activity);
      setError(''); setAuthError(false);
    }
    catch (e) {
      if ((e as Error & { status?: number }).status === 401) setAuthError(true);
      else setError(String(e));
    }
    finally { setLoading(false); }
  }
  useEffect(() => {
    window.Telegram?.WebApp?.ready();
    window.Telegram?.WebApp?.expand();
    void refresh();
  }, []);
  async function add() {
    if (!text.trim() || busy) return;
    setBusy(true);
    try { await api('/entries', { method: 'POST', body: JSON.stringify({ text }) }); setText(''); await refresh(); }
    catch (e) { if ((e as Error & { status?: number }).status === 401) setAuthError(true); else setError(String(e)); }
    finally { setBusy(false); }
  }
  async function createCategory() {
    const name = categoryName.trim();
    if (!name) return;
    try {
      const created = await api('/categories', { method: 'POST', body: JSON.stringify({ name }) });
      await refresh(); setCategoryName(''); setAddingCategory(false); setCategoryFilter(created.id);
    } catch (e) { setError(String(e)); }
  }
  async function rename(id: string, current: string) {
    const name = prompt('Новое название категории', current)?.trim();
    if (!name || name === current) return;
    try { await api('/categories/' + id, { method: 'PATCH', body: JSON.stringify({ name }) }); await refresh(); }
    catch (e) { setError(String(e)); }
  }
  async function removeCategory(category: Category) {
    if (!confirm(`Удалить категорию «${category.name}»? ${category.entry_count} записей останутся, но будут без категории.`)) return;
    try {
      await api('/categories/' + category.id, { method: 'DELETE' });
      if (categoryFilter === category.id) setCategoryFilter('all');
      await refresh();
    } catch (e) { setError(String(e)); }
  }
  async function remove(id: string) {
    try { await api('/entries/' + id, { method: 'DELETE' }); await refresh(); }
    catch (e) { setError(String(e)); }
  }
  async function exportJson() {
    try {
      const data = await api('/entries/export');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `ideaflow-export-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) { setError(String(e)); }
  }

  const categoryItems = items.filter((item) => (item.status === 'archived') === (listMode === 'archived'));
  const categoryCounts = new Map<string | null, number>();
  for (const item of categoryItems) {
    categoryCounts.set(item.category_id, (categoryCounts.get(item.category_id) ?? 0) + 1);
  }
  const filtered = categoryItems.filter((x) =>
    (filter === 'all' || x.kind === filter) &&
    (categoryFilter === 'all' || (categoryFilter === 'uncategorized' ? !x.category_id : x.category_id === categoryFilter)) &&
    `${x.title} ${x.original_text} ${x.project} ${(x.tags || []).join(' ')}`.toLowerCase().includes(query.toLowerCase()));

  return (
    <div className="shell">
      <header>
        <div className="brand"><span className="logo"><Lightbulb size={22} /></span><span>IdeaFlow<small>твоя вторая память</small></span></div>
        <div className="headright">
          <button className="ghost" onClick={() => void exportJson()} title="Скачать все записи в JSON"><Download size={15} /> Экспорт</button>
          <span className="version">MVP · 0.2</span>
        </div>
      </header>
      <main>
        {authError && (
          <div className="error authbanner">
            Данные недоступны: нужно авторизоваться через Telegram.
            Закройте приложение и откройте его заново через меню бота или кнопку в ответе на /start.
          </div>
        )}
        <section className="hero">
          <p className="eyebrow">ЛИЧНОЕ ПРОСТРАНСТВО</p>
          <h1>Все мысли.<br /><em>В одном месте.</em></h1>
          <p>Сохраняй идеи, желания и планы — ничего не потеряется.</p>
        </section>
        <section className="compose">
          <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Что пришло в голову?" maxLength={10000} />
          <div className="composebar"><span>Сохраняется в активные записи</span>
            <button disabled={busy || !text.trim()} onClick={() => void add()}><Plus size={17} /> Сохранить</button>
          </div>
        </section>
        <div className="stats">
          <div><b>{items.length}</b><span>Всего записей</span></div>
          <div><b>{items.filter((x) => x.status === 'active').length}</b><span>Активные</span></div>
          <div><b>{items.filter((x) => x.status === 'archived').length}</b><span>Архив</span></div>
        </div>
        <section className="entries">
          <div className="sectiontitle">
            <h2>Мои записи</h2>
            <div className="search"><Search size={16} /><input placeholder="Поиск" value={query} onChange={(e) => setQuery(e.target.value)} /></div>
          </div>
          <section className="category-area" aria-label="Категории">
            <div className="category-heading">
              <h3>Категории <small>({categories.length})</small></h3>
              <button type="button" onClick={() => setAddingCategory(!addingCategory)}><FolderPlus size={16} /> Новая категория</button>
            </div>
            {addingCategory && <form className="category-create" onSubmit={(e) => { e.preventDefault(); void createCategory(); }}>
              <input autoFocus maxLength={100} placeholder="Название категории, например Аниме" value={categoryName} onChange={(e) => setCategoryName(e.target.value)} />
              <button type="submit" disabled={!categoryName.trim()}>Создать</button>
              <button type="button" onClick={() => setAddingCategory(false)}>Отмена</button>
            </form>}
            <div className="filters category-filters">
              <button className={categoryFilter === 'all' ? 'selected' : ''} onClick={() => setCategoryFilter('all')}>Все категории</button>
              <button className={categoryFilter === 'uncategorized' ? 'selected' : ''} onClick={() => setCategoryFilter('uncategorized')}>Без категории ({categoryCounts.get(null) ?? 0})</button>
              {categories.map((c) => <span className="category-pill" key={c.id}>
                <button className={categoryFilter === c.id ? 'selected' : ''} onClick={() => setCategoryFilter(c.id)}>📁 {c.name} ({categoryCounts.get(c.id) ?? 0})</button>
                <button aria-label={`Переименовать «${c.name}»`} title="Переименовать" onClick={() => void rename(c.id, c.name)}><Pencil size={13}/></button>
                <button aria-label={`Удалить «${c.name}»`} title="Удалить категорию" onClick={() => void removeCategory(c)}><Trash2 size={13}/></button>
              </span>)}
            </div>
          </section>
          <details className="agent-activity">
            <summary>История действий агента ({agentEvents.length})</summary>
            {agentEvents.length === 0 ? <p>Пока нет подтверждённых действий агента.</p> :
              <div className="activity-list">{agentEvents.map((event) => <div key={event.id}>
                <span>{new Date(event.created_at).toLocaleString('ru-RU')}</span>
                <strong>{event.action === 'plan' ? 'План' : event.action === 'create_category' ? 'Создать категорию' : 'Изменить запись'}</strong>
                <span>{event.outcome === 'batch' ? '✓ Выполнено' : event.outcome === 'expired' ? 'Истекло' : `Не выполнено: ${event.outcome}`}</span>
              </div>)}</div>}
          </details>
          <div className="filter-caption">Тип записи</div>
          <div className="filters">{['all', ...KINDS].map((k) => (
            <button className={filter === k ? 'selected' : ''} key={k} onClick={() => setFilter(k)}>{k === 'all' ? 'Все' : KIND_LABELS[k]}</button>
          ))}</div>
          <div className="filter-caption">Статус</div>
          <div className="filters">
            <button className={listMode === 'active' ? 'selected' : ''} aria-pressed={listMode === 'active'} onClick={() => setListMode('active')}>Активные</button>
            <button className={listMode === 'archived' ? 'selected' : ''} aria-pressed={listMode === 'archived'} onClick={() => setListMode('archived')}>Архив</button>
          </div>
          {error && <div className="error">{error}</div>}
          {loading ? <div className="empty">Загрузка…</div>
            : filtered.length === 0 ? <div className="empty">Пока ничего нет. Добавь первую мысль ✨</div>
            : <div className="cards">{filtered.map((x) => <Card key={x.id} x={x} categories={categories} onChanged={refresh} onDelete={(id) => void remove(id)} />)}</div>}
        </section>
      </main>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
