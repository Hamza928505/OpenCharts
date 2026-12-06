/**
 * AiPanel.js — the conversation in the AI column.
 *
 * The reader gives it a table — a file, a paste, or a link in their message —
 * and says what they want. The model looks at the table and makes charts
 * through the tools in `ai-tools.js`; every chart is kept as a draft with an
 * ID, and the first one a request makes opens in the studio. It changes a
 * chart by ID the same way: each change is one undo step, with an Undo
 * button in the conversation, because Ctrl+Z in the message box undoes text.
 *
 * Three things it holds to:
 *
 * - **A link is read by the app, never by the model.** Only a link the reader
 *   wrote in their own message is fetched, once, through `readDataUrl`, which
 *   is the Data editor's own reader with its refusals. The model has no fetch
 *   tool, so an address in a cell or in a reply cannot cause a request.
 * - **No table, the open chart's.** Without an attachment the model works on
 *   the data the open chart already holds, and is told which.
 * - **Loaded with the column.** `StudioApp` imports this the first time the
 *   column opens, so a reader who never asks pays nothing for it.
 *
 * Every chat is kept in this browser (`chats.js`) with its table, at the end
 * of each request, so History can reopen it and the conversation carries on.
 * What is drawn is also recorded as data (`items`), which is what reopening
 * draws again.
 */
import { chat, AiError, providerById } from './ai-providers.js';
import { currentConfig } from './ai.js';
import { TOOLS, runTool, suggestFor } from './ai-tools.js';
import { handOff } from './DataMatch.js';
import { systemPrompt } from './ai-prompt.js';
import { createTimeline, replayRun } from './ai-timeline.js';
import { parseTable, looksLikeTable } from './dataio.js';
import { readDataFile, readDataUrl, ACCEPTED } from './fileimport.js';
import { facetSource } from './facet.js';
import { getChart } from './registry.js';
import { saveChart, getSaved, listSaved, newChartId, whenSaved } from './shelf.js';
import { newChatId, saveChat, getChat, listChats, removeChat } from './chats.js';
import { ask } from './confirm.js';
import { icon } from './icons.js';

/** Model replies per request. A model that has not finished by then is going round in circles. */
export const MAX_TURNS = 8;
const LINK = /\bhttps?:\/\/[^\s<>"'`]+/i;
const ORB_OF = {
  table_overview: 'searching', read_rows: 'searching', list_values: 'searching', list_my_charts: 'searching', get_chart: 'searching',
  create_chart: 'working', open_chart: 'working', update_chart: 'working', reshape_chart: 'working',
};

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const button = (cls, text, type = 'button') => { const b = el('button', cls, text); b.type = type; return b; };
const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
const titleOf = (id) => (getChart(id) || {}).title || id;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const parsed = (text) => { try { return JSON.parse(text); } catch { return {}; } };

/** Tables one chat holds: several files at once, each its own table. */
const MAX_TABLES = 5;
const tableWords = (t) => `${t.name}, ${plural(t.table.rows.length, 'row')}, columns ${t.table.headers.join(', ')}`;
/** What the model is told about the tables, ahead of the reader's message. */
const tablesLine = (list) => (list.length === 1
  ? `[Table: ${tableWords(list[0])}.]`
  : `[Tables: ${list.map(tableWords).join('; ')}.]`);

/** What a step is called while it runs, when it is done, and the lines under it. */
function describe(call, result) {
  const i = call.input || {};
  const out = result && !result.isError ? parsed(result.content) : {};
  switch (call.name) {
    case 'table_overview':
      return {
        doing: 'Looking at the table',
        failed: 'Could not look at the table',
        done: 'Looked at the table',
        detail: out.suggestions ? [
          `${plural(out.rows, 'row')}, ${plural((out.columns || []).length, 'column')}.`,
          out.suggestions.length ? `Suggested: ${out.suggestions.map((s) => s.title).join(', ')}.` : 'No chart is suggested for it.',
        ] : [],
      };
    case 'read_rows': {
      const from = (i.offset || 0) + 1;
      return {
        doing: `Reading rows from ${from}`,
        failed: 'Could not read those rows',
        done: out.rows ? `Read rows ${from}–${from + out.rows.length - 1}` : 'Read rows',
        detail: [],
      };
    }
    case 'list_values':
      return {
        doing: `Listing the values of ${i.column}`,
        failed: `Could not list the values of ${i.column}`,
        done: out.values ? `Listed ${plural(out.values.length, 'value')} of ${out.column}${out.distinct > out.values.length ? ` (${out.distinct} in all)` : ''}` : 'Listed the values',
        detail: [],
      };
    case 'create_chart': {
      const h = out.holds;
      return {
        doing: `Making a ${titleOf(i.chart)}`,
        failed: `Could not make a ${titleOf(i.chart)}`,
        done: `Made a ${titleOf(i.chart)}${out.id ? ` · ${out.id}` : ''}`,
        detail: [
          ...(out.steps || []),
          out.reads ? `Reads ${out.reads.join(', ')}.` : '',
          h ? `Holds ${h.columns.join(', ')}: ${plural(h.rows, 'row')}.` : '',
          out.note || '',
          ...(out.adjusted || []).map((a) => `Changed ${a}.`),
        ],
      };
    }
    case 'list_my_charts':
      return { doing: 'Looking in My charts', failed: 'Could not look in My charts', done: `Found ${plural((out.charts || []).length, 'kept chart')}`, detail: [] };
    case 'open_chart':
      return { doing: `Opening ${i.id}`, failed: `Could not open ${i.id}`, done: `Opened ${out.name || i.id} · ${i.id}`, detail: [] };
    case 'get_chart':
      return { doing: 'Reading the chart', failed: 'Could not read the chart', done: `Read the ${out.type || 'chart'}${out.id ? ` · ${out.id}` : ''}`, detail: [] };
    case 'update_chart': {
      const n = (out.changed || []).length;
      return { doing: 'Changing the chart', failed: 'Could not change the chart', done: n ? `Made ${plural(n, 'change')}` : 'Nothing to change', detail: [...(out.changed || []), out.note || ''] };
    }
    case 'reshape_chart': {
      const h = out.holds;
      return {
        doing: 'Reshaping the chart’s data',
        failed: 'Could not reshape the data',
        done: 'Reshaped the data',
        detail: [
          ...(out.steps || []),
          h ? `Holds ${h.columns.join(', ')}: ${plural(h.rows, 'row')}.` : '',
          out.note || '',
          ...(out.adjusted || []).map((a) => `Changed ${a}.`),
        ],
      };
    }
    default: return { doing: `Calling ${call.name}`, failed: `No tool called ${call.name}`, done: call.name, detail: [] };
  }
}

export class AiPanel {
  /**
   * @param {HTMLElement} col the AI column
   * @param {{current(): {id: string, def: object, spec: object}, openMade(entry: object): void,
   *   applyEdit(spec: object): string, undoEdit(token: string): boolean, openSettings(): Promise<void>}} app
   */
  constructor(col, app) {
    this.app = app;
    this.col = col;
    // By class, not id: the workspace page holds a second panel beside the editor's markup.
    this.body = col.querySelector('.ai-col-body');
    this.start = col.querySelector('.ai-start');
    // The empty state opens on the kinds of work a request is made of.
    if (this.start && !this.start.querySelector('.ai-start-icons')) {
      const row = el('div', 'ai-start-icons');
      row.setAttribute('aria-hidden', 'true');
      ['file-text', 'globe', 'terminal', 'plug'].forEach((n, i) => {
        if (i) row.append(el('span', 'ai-start-link'));
        const box = el('span', 'ai-start-icon');
        box.append(icon(n, 16));
        row.append(box);
      });
      this.start.prepend(row);
    }
    /** Called with the panel when a request has ended and the chat is kept. */
    this.onRunEnd = null;
    this.log = el('div', 'ai-log');
    this.log.setAttribute('role', 'log');
    this.log.setAttribute('aria-label', 'Conversation');
    this.history = el('div', 'ai-history');
    this.history.hidden = true;
    this.body.append(this.log, this.history);
    this.messages = [];
    this.items = [];
    this.chatId = null;
    this.runs = [];
    this.tables = [];
    this.told = '';
    this.ctrl = null;
    this.historyBtn = col.querySelector('.ai-history-btn');
    this.historyBtn?.addEventListener('click', () => this.toggleHistory());
    this._buildCompose();
    this._paintChips();
  }

  /** Whether a request can be sent: a provider that this page can reach, and its key. */
  _ready() {
    const c = currentConfig();
    const p = providerById(c.provider);
    return !!p && !p.unavailable && (p.keyless || !!c.key);
  }

  /** What the panel says before there is a conversation in it. */
  paintStart() {
    if (!this.start) return;
    const cfg = currentConfig();
    const p = providerById(cfg.provider);
    const ready = this._ready();
    const open = !!this.app.current().def;
    const set = (cls, text) => { const n = this.start.querySelector(cls); if (n) n.textContent = text; };
    set('.ai-start-title', ready ? `Using ${p.name}` : 'Add your key to start');
    set('.ai-start-text', ready
      ? `${cfg.model ? `Model: ${cfg.model}. ` : ''}Attach a file, paste a table or give a link to one, and say what you want to see.${open ? ' Without one it works on the open chart\'s data.' : ''}`
      : `Ask AI runs on your own key, sent from this browser to the provider you choose. Several have free plans.${open ? '' : ' Without one, attach a table and pick a suggested chart.'}`);
    set('.ai-add-key', ready ? 'Change provider or key' : 'Add a key');
    this._paintChips();
  }

  /**
   * Suggestions under the attached table, worked out here from the table: the
   * same ones the model's overview starts from. With a key a chip asks for
   * that chart; without one it opens the chart on the table, as the matcher
   * does. With no table, a few questions to start from. Gone once the chat
   * has begun.
   */
  _paintChips() {
    const box = this.chips;
    if (!box) return;
    box.textContent = '';
    box.hidden = this.items.length > 0;
    if (box.hidden) return;
    if (!this.table) {
      for (const q of ['Which chart fits my data?', 'Show how it changes over time', 'Compare the totals by category']) {
        const b = button('ai-chip ai-chip-ask', q);
        b.addEventListener('click', () => { this.input.value = q; this.focus(); });
        box.append(b);
      }
      return;
    }
    let picks = [];
    try { picks = suggestFor(this.table, '', 4).suggestions; } catch { picks = []; }
    for (const s of picks) {
      const cols = s.reads || this.table.headers.slice(0, 3);
      const b = button('ai-chip');
      b.append(el('strong', '', s.title), el('span', '', cols.join(', ')));
      b.title = s.why || '';
      b.addEventListener('click', () => this._suggest(s, cols));
      box.append(b);
    }
  }

  _suggest(s, cols) {
    if (this._ready()) {
      this.input.value = `Make a ${s.title} of ${cols.join(', ')}.`;
      this.send();
      return;
    }
    // No key, nothing to ask: the chart opens on the table, the way a gallery tile hands one over.
    if (!handOff(s.table || this.table, null, this.table)) {
      this.say('error', 'This browser could not store the table to open the chart. Try a smaller file.');
      return;
    }
    location.href = `studio.html?chart=${encodeURIComponent(s.chart)}`;
  }

  /* ── the box at the bottom ─────────────────────────────────────────────── */

  _buildCompose() {
    const form = el('form', 'ai-compose');
    this.attached = el('div', 'ai-attached-list');
    this.attached.hidden = true;
    const input = this.input = el('textarea', 'ai-input');
    input.id = 'ai-input';
    input.rows = 1;
    input.placeholder = 'Describe the chart you want. Attach a file, paste a table, or give a link to one.';
    input.setAttribute('aria-label', 'Message to the AI');
    // One round button: an arrow to send, a square to stop. Its words stay in
    // the button, hidden, so it is named for a screen reader and the suite.
    const send = this.sendBtn = button('ai-send', null, 'submit');
    send.id = 'ai-send';
    const go = el('span', 'ai-send-go');
    go.append(icon('arrow-up', 16));
    const stop = el('span', 'ai-send-stop');
    stop.append(icon('square', 12));
    this.sendLabel = el('span', 'ai-sr', 'Send');
    send.append(go, stop, this.sendLabel);
    const box = el('div', 'ai-compose-box');
    box.append(input, send);
    const bar = el('div', 'ai-compose-bar');
    const attach = button('btn btn-sm btn-ghost', 'Attach');
    attach.id = 'ai-attach';
    const file = this.file = el('input');
    file.type = 'file';
    file.accept = ACCEPTED;
    file.hidden = true;
    file.id = 'ai-file';
    const fresh = button('btn btn-sm btn-ghost', 'New chat');
    fresh.id = 'ai-new';
    bar.append(attach, file, fresh, el('span', 'ai-compose-gap'), el('span', 'ai-compose-hint', 'Enter to send · Shift+Enter for a new line'));
    this.chips = el('div', 'ai-chips');
    this.chips.setAttribute('aria-label', 'Suggestions');
    form.append(this.attached, this.chips, box, bar);
    this.col.append(form);

    // The box grows with what is typed, up to a few lines, then scrolls.
    input.addEventListener('input', () => this._grow());
    form.addEventListener('submit', (e) => { e.preventDefault(); this.send(); });
    input.addEventListener('keydown', (e) => {
      // Enter while a request runs does nothing: stopping it is the button's job, not a keystroke's.
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!this.ctrl) this.send(); }
    });
    // A table pasted into the box is a table, not a message.
    input.addEventListener('paste', (e) => {
      const text = e.clipboardData && e.clipboardData.getData('text');
      if (!text || text.trim().split('\n').length < 3 || !looksLikeTable(text).ok) return;
      const t = parseTable(text);
      if (!t.rows.length) return;
      e.preventDefault();
      this.setTable(t, 'the pasted table');
    });
    attach.addEventListener('click', () => file.click());
    file.multiple = true;
    file.addEventListener('change', async () => {
      const files = [...(file.files || [])];
      file.value = '';
      for (const f of files) await this.attachFile(f);
    });
    fresh.addEventListener('click', () => this.reset());
    ['dragenter', 'dragover'].forEach((t) => this.col.addEventListener(t, (e) => {
      if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
      e.preventDefault();
      this.col.classList.add('is-drop');
    }));
    ['dragleave', 'drop'].forEach((t) => this.col.addEventListener(t, () => this.col.classList.remove('is-drop')));
    this.col.addEventListener('drop', (e) => {
      const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
      if (!files.length) return;
      e.preventDefault();
      (async () => { for (const f of files) await this.attachFile(f); })();
    });
  }

  focus() { this.input.focus({ preventScroll: true }); }

  _grow() {
    const box = this.input;
    box.style.height = 'auto';
    box.style.height = `${Math.max(44, Math.min(132, box.scrollHeight))}px`;
  }

  /* ── the table ─────────────────────────────────────────────────────────── */

  async attachFile(f) {
    if (!f) return;
    const res = await readDataFile(f);
    if (!res.ok) { this.say('error', `${f.name}: ${res.message}`); return; }
    const t = parseTable(res.text);
    if (!t.rows.length) { this.say('error', `${f.name} opened, but no rows came out of it.`); return; }
    this.setTable(t, f.name, res);
  }

  /** The table last attached: the one the suggestion chips are about. */
  get table() {
    const t = this.tables[this.tables.length - 1];
    return t ? t.table : null;
  }

  /**
   * Hold a table for the next message, and show it above the box. A table of
   * the same name is replaced (another sheet, a second paste); past
   * `MAX_TABLES` a new one is refused, saying so.
   */
  setTable(t, name, file = null) {
    const table = { headers: t.headers, rows: t.rows };
    const at = this.tables.findIndex((x) => x.name === name);
    if (at >= 0) this.tables[at] = { name, table, file };
    else if (this.tables.length >= MAX_TABLES) {
      this.say('error', `A chat holds up to ${MAX_TABLES} tables. Remove one to add ${name}.`);
      return false;
    } else this.tables.push({ name, table, file });
    this._paintAttached();
    this._paintChips();
    return true;
  }

  /** One row per table: its name, its size, a sheet picker for a workbook, and ✕. */
  _paintAttached() {
    const box = this.attached;
    box.textContent = '';
    box.hidden = !this.tables.length;
    for (const { name, table, file } of this.tables) {
      const row = el('div', 'ai-attached');
      row.append(
        el('span', 'ai-attached-name', name),
        el('span', 'ai-attached-size', `${plural(table.rows.length, 'row')} × ${plural(table.headers.length, 'column')}`),
      );
      if (file && file.sheets && file.sheets.length > 1) {
        const pick = el('select', 'select ai-attached-sheet');
        pick.setAttribute('aria-label', `Sheet of ${name}`);
        file.sheets.forEach((s) => pick.append(new Option(s, s, false, s === file.sheet)));
        pick.addEventListener('change', async () => {
          const r = await file.pick(pick.value);
          if (!r.ok) { this.say('error', r.message); return; }
          this.setTable(parseTable(r.text), name, { ...file, sheet: r.sheet });
        });
        row.append(pick);
      }
      const drop = button('ai-attached-x', '✕');
      drop.setAttribute('aria-label', `Remove ${name}`);
      drop.addEventListener('click', () => this.removeTable(name));
      row.append(drop);
      box.append(row);
    }
  }

  removeTable(name) {
    this.tables = this.tables.filter((t) => t.name !== name);
    this._paintAttached();
    this._paintChips();
    this.onDropTable?.(name);
  }

  _dropTables() {
    this.tables = [];
    this._paintAttached();
    this._paintChips();
  }

  /**
   * The tables the model works on, `{ tables: [{ name, table }], source }`:
   * the attached ones, or the open chart's data.
   */
  tableNow() {
    if (this.tables.length) {
      const tables = this.tables.map(({ name, table }) => ({ name, table }));
      return { tables, source: tables.length === 1 ? tables[0].name : `${tables.length} tables` };
    }
    const { def, spec } = this.app.current();
    if (!def || !def.data || typeof def.toText !== 'function') return null;
    const whole = facetSource(spec) || parseTable(def.toText(spec), true);
    if (!whole.rows.length) return null;
    const source = `the data in the open chart (${def.title})`;
    return { tables: [{ name: source, table: { headers: whole.headers, rows: whole.rows } }], source };
  }

  /* ── the log ───────────────────────────────────────────────────────────── */

  say(who, text) { return this._draw({ kind: who, text }, true); }

  /** Draw one thing in the log, and record it unless it is being redrawn from a kept chat. */
  _draw(item, record) {
    if (record) this.items.push(item);
    if (this.start) this.start.hidden = true;
    if (item.kind === 'card') return this._drawCard(item);
    if (item.kind === 'run') {
      const tl = replayRun(this.log, item);
      this.runs.push(tl);
      return tl.el;
    }
    // `ai-msg-note`, not `ai-note`: that one is the settings dialog's.
    const m = el('div', `ai-msg ai-msg-${item.kind}`, item.text);
    this.log.append(m);
    m.scrollIntoView?.({ block: 'end' });
    return m;
  }

  sayError(e) {
    const m = this.say('error', e && e.message ? e.message : String(e));
    if (e instanceof AiError && ['key', 'setup', 'tools'].includes(e.kind)) {
      const b = button('btn btn-sm', 'Open AI settings');
      b.addEventListener('click', () => this.app.openSettings());
      m.append(el('br'), b);
    }
  }

  /** A chart the model made: its name, type and ID, and the way back to it. */
  card(made) {
    this._draw({
      kind: 'card',
      chart: made.def.id,
      name: made.spec.caption?.title || made.def.title,
      id: made.entry ? made.entry.id : null,
      // A chart that could not be kept has no ID to come back to, so it carries itself.
      ...(made.entry ? {} : { spec: made.spec }),
    }, true);
  }

  _drawCard(item) {
    const c = el('div', 'ai-card');
    c.append(el('span', 'ai-card-name', item.name), el('span', 'ai-card-kind', titleOf(item.chart)));
    if (item.id) c.append(el('span', 'ai-card-id', item.id));
    const open = button('btn btn-sm', 'Open');
    open.addEventListener('click', () => {
      // The kept version, which may have been edited since it was made.
      const entry = item.id ? getSaved(item.id) : null;
      if (item.id && !entry) { this.say('error', 'That chart is no longer in My charts.'); return; }
      this.app.openMade(entry || { chart: item.chart, spec: item.spec });
    });
    c.append(open);
    this.log.append(c);
    c.scrollIntoView?.({ block: 'end' });
    return c;
  }

  /** Keep what `create_chart` made as a draft, so it has an ID from the start. */
  keep(made) {
    const res = saveChart({
      id: newChartId(),
      name: made.spec.caption?.title || made.def.title,
      chart: made.def.id,
      spec: made.spec,
      draft: true,
    });
    if (!res.ok) return null;
    made.entry = res.entry;
    return { id: res.entry.id };
  }

  /** An edit the model made: said, with the way back to before it. */
  edited({ id, undo }) {
    const { def, spec } = this.app.current();
    const m = this.say('note', `Changed ${spec.caption?.title || def.title} · ${id}. `);
    if (undo == null) return;
    const b = button('btn btn-sm', 'Undo');
    b.addEventListener('click', () => {
      b.disabled = true;
      // Only while this edit is still the last thing that happened to the chart.
      if (!this.app.undoEdit(undo)) this.say('note', 'The chart has changed since, so this was not undone. Undo in the code bar steps back one change at a time.');
    });
    m.append(b);
  }

  /** A new chat. The attached table stays: the next question is often about the same file. */
  reset() {
    this._clear();
    this.focus();
  }

  _clear() {
    if (this.ctrl) this.ctrl.abort();
    this.messages = [];
    this.items = [];
    this.chatId = null;
    this.told = '';
    this.runs.forEach((r) => r.destroy());
    this.runs = [];
    this.log.textContent = '';
    this._showHistory(false);
    if (this.start) this.start.hidden = false;
    this._paintChips();
  }

  /* ── kept chats ────────────────────────────────────────────────────────── */

  /** Keep this chat as it now stands. Called at the end of every request. */
  async _save() {
    const first = this.items.find((i) => i.kind === 'user');
    if (!this.chatId || !first) return;
    const res = await saveChat({
      id: this.chatId,
      title: first.text,
      messages: this.messages,
      items: this.items,
      told: this.told,
      tables: this.tables.map((t) => ({ name: t.name, headers: t.table.headers, rows: t.table.rows })),
    });
    if (!res.ok && !this.unkept) {
      this.unkept = true;
      this.say('note', 'This browser is not keeping chats (a private window, or blocked site data), so this one goes when the page closes.');
    }
  }

  /** Reopen a kept chat where it stopped: its log, its table, and the turns the model saw. */
  async openChat(id) {
    const c = await getChat(id);
    if (!c) return false;
    this._clear();
    this.chatId = c.id;
    // Without the provider's own copy of each turn: a thinking block is tied to
    // the model and the conversation that made it, and this chat may now go to
    // another. The adapters rebuild a turn from its text and tool calls.
    this.messages = c.messages.map((m) => (m.role === 'assistant'
      ? { role: 'assistant', text: m.text, toolCalls: m.toolCalls || [] } : m));
    this.told = c.told || '';
    this._dropTables();
    for (const t of c.tables) this.setTable({ headers: t.headers, rows: t.rows }, t.name);
    for (const item of c.items) this._draw(item, false);
    this.items = c.items;
    this._paintChips();
    return true;
  }

  toggleHistory() { this._showHistory(this.history.hidden); }

  /** The kept chats, in place of the conversation until one is chosen. */
  async _showHistory(on) {
    this.history.hidden = !on;
    this.log.hidden = on;
    this.historyBtn?.setAttribute('aria-pressed', String(on));
    if (this.start) this.start.hidden = on || this.items.length > 0;
    if (!on) return;
    const chats = await listChats();
    this.history.textContent = '';
    this.history.append(el('p', 'ai-history-title', 'Your chats'));
    if (!chats.length) {
      this.history.append(el('p', 'ai-start-text', 'No chats kept yet. Each one is kept in this browser when it gets an answer.'));
      return;
    }
    const list = el('ul', 'ai-history-list');
    for (const c of chats) {
      const li = el('li', 'ai-history-item');
      if (c.id === this.chatId) li.setAttribute('aria-current', 'true');
      const open = button('ai-history-open');
      open.append(
        el('span', 'ai-history-name', c.title),
        el('span', 'ai-history-meta', [whenSaved(c.updatedAt), ...c.tables, c.charts ? `${plural(c.charts, 'chart')}` : ''].filter(Boolean).join(' · ')),
      );
      open.addEventListener('click', async () => {
        if (!(await this.openChat(c.id))) this.say('error', 'That chat is no longer on this browser.');
      });
      const del = button('btn btn-sm btn-ghost ai-history-del', 'Delete');
      del.setAttribute('aria-label', `Delete ${c.title}`);
      del.addEventListener('click', async () => {
        const yes = await ask({ title: `Delete “${c.title}”?`, text: 'The chat and its table are kept only in this browser. The charts it made stay in My charts.', tone: 'warn', confirm: 'Delete it', cancel: 'Keep it' });
        if (!yes) return;
        await removeChat(c.id);
        // The chat on screen is gone too, or the next message would keep it again under a new ID.
        if (c.id === this.chatId) this._clear();
        this._showHistory(true);
      });
      li.append(open, del);
      list.append(li);
    }
    this.history.append(list);
  }

  _busy(on) {
    this.sendLabel.textContent = on ? 'Stop' : 'Send';
    this.sendBtn.classList.toggle('is-stop', on);
    this.col.classList.toggle('is-busy', on);
  }

  /* ── a request ─────────────────────────────────────────────────────────── */

  async send() {
    if (this.ctrl) { this.ctrl.abort(); return; }
    const text = this.input.value.trim();
    if (!text) return;
    if (!this._ready()) {
      await this.app.openSettings();
      if (!this._ready()) return;
    }
    const cfg = currentConfig();
    this.input.value = '';
    this._grow();
    this._showHistory(false);
    this.chatId ||= newChatId();
    this.say('user', text);
    this._paintChips();
    await this.run(text, cfg);
  }

  async run(text, cfg) {
    const tl = createTimeline(this.log);
    this.runs.push(tl);
    this.items.push(tl.record);
    const chatId = this.chatId;
    const ctrl = this.ctrl = new AbortController();
    this._busy(true);
    const before = this.messages.length;
    let made = 0;
    let changed = 0;
    let retry = false;
    try {
      const link = (text.match(LINK) || [])[0];
      if (link && !(await this._readLink(link.replace(/[.,;:!?)\]]+$/, ''), tl))) return;
      let src = this.tableNow();
      const { id, def } = this.app.current();
      // The model hears about the tables once, and again only when they change.
      const told = src ? src.tables.map((t) => `${t.name}|${t.table.rows.length}|${t.table.headers.join(',')}`).join(';') : '';
      const content = src && told !== this.told ? `${tablesLine(src.tables)}\n\n${text}` : text;
      this.told = told;
      this.messages.push({ role: 'user', content });
      const system = systemPrompt({
        source: src && src.source,
        rows: src && src.tables.length === 1 ? src.tables[0].table.rows.length : null,
        tables: src ? src.tables.map((t) => t.name) : [],
        chart: def && def.id,
        id,
      });
      const ctx = {
        get tables() { return src ? src.tables : []; },
        get table() { return src && src.tables.length === 1 ? src.tables[0].table : null; },
        get source() { return src && src.source; },
        question: text,
        keep: (m) => this.keep(m),
        chart: () => { const c = this.app.current(); return c.def ? c : null; },
        charts: () => listSaved(),
        open: (want) => {
          const entry = getSaved(String(want).trim());
          if (!entry) return { ok: false, message: `No chart has the ID "${want}" on this browser. list_my_charts lists them.` };
          if (!getChart(entry.chart)) return { ok: false, message: `"${entry.id}" is a "${entry.chart}", which this library does not have.` };
          this.app.openMade(entry);
          // Without an attachment the table is the open chart's, and that just changed.
          if (!this.tables.length) src = this.tableNow();
          return {
            ok: true, id: entry.id, name: entry.name, chart: entry.chart,
            table: src ? src.tables.map(tableWords).join('; ') : 'none',
          };
        },
        apply: (spec) => this.app.applyEdit(spec),
      };
      for (let turn = 0; ; turn++) {
        if (turn >= MAX_TURNS) {
          tl.finish(false, 'Stopped');
          this.say('error', `Stopped after ${MAX_TURNS} rounds without an answer. Try asking for one thing at a time.`);
          return;
        }
        tl.state(retry ? 'retrying' : 'reasoning', retry ? 'Trying again' : 'Thinking');
        // No maxTokens: each adapter's own default, so Claude's thinking has room.
        const reply = await chat(cfg, { system, messages: this.messages, tools: TOOLS }, {
          signal: ctrl.signal,
          onWait: (s) => tl.state('waiting', `${providerById(cfg.provider).name} asks to wait ${s}s`),
        });
        this.messages.push({ role: 'assistant', text: reply.text, toolCalls: reply.toolCalls, raw: reply.raw });
        if (reply.text && reply.text.trim()) this.say('bot', reply.text.trim());
        if (reply.stop === 'refusal') {
          tl.finish(false, 'Declined');
          this.say('error', 'The model declined to answer that.');
          return;
        }
        if (!reply.toolCalls.length) {
          if (reply.stop === 'length') this.say('error', 'The reply was cut off at its length limit.');
          tl.finish(true, made ? `Made ${plural(made, 'chart')}` : changed ? 'Changed the chart' : 'Done');
          return;
        }
        const results = [];
        retry = false;
        for (const call of reply.toolCalls) {
          // A call cut off by the length limit is not one to run.
          if (reply.stop === 'length') {
            results.push({ id: call.id, content: 'The reply was cut off before this call was complete. Send it again, shorter.', isError: true });
            continue;
          }
          const d = describe(call, null);
          const step = tl.step(d.doing, { tool: call.name });
          tl.state(ORB_OF[call.name] || 'working', d.doing);
          await tick(); // let the step paint before the work, which is synchronous
          const r = runTool(call, ctx);
          results.push({ id: call.id, content: r.content, isError: r.isError });
          if (r.isError) {
            retry = true;
            step.fail(r.content, d.failed);
            continue;
          }
          const done = describe(call, r);
          step.done(done.done, done.detail);
          if (r.edited) { changed++; this.edited(r.edited); }
          if (r.made) {
            made++;
            this.card(r.made);
            // The first chart of a request opens; the rest wait on their cards.
            if (made === 1) this.app.openMade(r.made.entry || { chart: r.made.def.id, spec: r.made.spec });
          }
        }
        this.messages.push({ role: 'tool', results });
      }
    } catch (e) {
      // A request that never got an answer leaves no half-turn behind.
      if (this.messages.length === before + 1) this.messages.pop();
      if (ctrl.signal.aborted) { tl.finish(false, 'Stopped'); this.say('note', 'Stopped.'); } else { tl.finish(false, 'Failed'); this.sayError(e); }
    } finally {
      if (this.ctrl === ctrl) this.ctrl = null;
      this._busy(!!this.ctrl);
      // Kept whatever the outcome, unless the reader has moved to another chat meanwhile.
      if (this.chatId === chatId) {
        await this._save();
        this.onRunEnd?.(this);
      }
    }
  }

  /** Read a link from the reader's own message into the attached table. */
  async _readLink(link, tl) {
    let host = link;
    try { host = new URL(link).host; } catch { /* readDataUrl says why */ }
    const step = tl.step(`Loading ${host}`, { tool: 'fetch' });
    tl.state('searching', 'Loading the link');
    const res = await readDataUrl(link);
    const t = res.ok ? parseTable(res.text) : null;
    if (!res.ok || !t.rows.length) {
      step.fail(res.ok ? 'It opened, but no rows came out of it.' : res.message, `Could not load ${host}`);
      tl.finish(false, 'Stopped');
      return false;
    }
    const file = decodeURIComponent(new URL(link).pathname.split('/').pop() || '') || 'the table';
    this.setTable(t, `${file} from ${host}`);
    step.done(`Loaded ${file} from ${host}`, [`${plural(t.rows.length, 'row')}, columns ${t.headers.join(', ')}.`]);
    return true;
  }
}
