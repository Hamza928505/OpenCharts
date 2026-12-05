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
 */
import { chat, AiError, providerById } from './ai-providers.js';
import { currentConfig } from './ai.js';
import { TOOLS, runTool } from './ai-tools.js';
import { systemPrompt } from './ai-prompt.js';
import { createTimeline } from './ai-timeline.js';
import { parseTable, looksLikeTable } from './dataio.js';
import { readDataFile, readDataUrl, ACCEPTED } from './fileimport.js';
import { facetSource } from './facet.js';
import { getChart } from './registry.js';
import { saveChart, getSaved, listSaved, newChartId } from './shelf.js';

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
    this.body = col.querySelector('#ai-col-body');
    this.start = col.querySelector('.ai-start');
    this.log = el('div', 'ai-log');
    this.log.setAttribute('role', 'log');
    this.log.setAttribute('aria-label', 'Conversation');
    this.body.append(this.log);
    this.messages = [];
    this.runs = [];
    this.table = null;
    this.told = '';
    this.ctrl = null;
    this._buildCompose();
  }

  /* ── the box at the bottom ─────────────────────────────────────────────── */

  _buildCompose() {
    const form = el('form', 'ai-compose');
    this.attached = el('div', 'ai-attached');
    this.attached.hidden = true;
    const input = this.input = el('textarea', 'input ai-input');
    input.id = 'ai-input';
    input.rows = 3;
    input.placeholder = 'Describe the chart you want. Attach a file, paste a table, or give a link to one.';
    input.setAttribute('aria-label', 'Message to the AI');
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
    const send = this.sendBtn = button('btn btn-sm btn-primary ai-send', 'Send', 'submit');
    send.id = 'ai-send';
    bar.append(attach, file, fresh, el('span', 'ai-compose-gap'), send);
    form.append(this.attached, input, bar);
    this.col.append(form);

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
    file.addEventListener('change', () => { this.attachFile(file.files && file.files[0]); file.value = ''; });
    fresh.addEventListener('click', () => this.reset());
    ['dragenter', 'dragover'].forEach((t) => this.col.addEventListener(t, (e) => {
      if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
      e.preventDefault();
      this.col.classList.add('is-drop');
    }));
    ['dragleave', 'drop'].forEach((t) => this.col.addEventListener(t, () => this.col.classList.remove('is-drop')));
    this.col.addEventListener('drop', (e) => {
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f) return;
      e.preventDefault();
      this.attachFile(f);
    });
  }

  focus() { this.input.focus({ preventScroll: true }); }

  /* ── the table ─────────────────────────────────────────────────────────── */

  async attachFile(f) {
    if (!f) return;
    const res = await readDataFile(f);
    if (!res.ok) { this.say('error', `${f.name}: ${res.message}`); return; }
    const t = parseTable(res.text);
    if (!t.rows.length) { this.say('error', `${f.name} opened, but no rows came out of it.`); return; }
    this.setTable(t, f.name, res);
  }

  /** Hold a table for the next message, and show it above the box. */
  setTable(t, source, file = null) {
    this.table = { headers: t.headers, rows: t.rows };
    this.source = source;
    const box = this.attached;
    box.textContent = '';
    box.hidden = false;
    const name = el('span', 'ai-attached-name', source);
    const size = el('span', 'ai-attached-size', `${plural(t.rows.length, 'row')} × ${plural(t.headers.length, 'column')}`);
    box.append(name, size);
    if (file && file.sheets && file.sheets.length > 1) {
      const pick = el('select', 'select ai-attached-sheet');
      pick.setAttribute('aria-label', 'Sheet');
      file.sheets.forEach((s) => pick.append(new Option(s, s, false, s === file.sheet)));
      pick.addEventListener('change', async () => {
        const r = await file.pick(pick.value);
        if (!r.ok) { this.say('error', r.message); return; }
        this.setTable(parseTable(r.text), source, { ...file, sheet: r.sheet });
      });
      box.append(pick);
    }
    const drop = button('ai-attached-x', '✕');
    drop.setAttribute('aria-label', `Remove ${source}`);
    drop.addEventListener('click', () => { this.table = null; box.hidden = true; box.textContent = ''; });
    box.append(drop);
  }

  /** The table the model works on: the attached one, or the open chart's data. */
  tableNow() {
    if (this.table) return { table: this.table, source: this.source };
    const { def, spec } = this.app.current();
    if (!def || !def.data || typeof def.toText !== 'function') return null;
    const whole = facetSource(spec) || parseTable(def.toText(spec), true);
    if (!whole.rows.length) return null;
    return { table: { headers: whole.headers, rows: whole.rows }, source: `the data in the open chart (${def.title})` };
  }

  /* ── the log ───────────────────────────────────────────────────────────── */

  say(who, text) {
    if (this.start) this.start.hidden = true;
    // `ai-msg-note`, not `ai-note`: that one is the settings dialog's.
    const m = el('div', `ai-msg ai-msg-${who}`, text);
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
    const c = el('div', 'ai-card');
    const name = el('span', 'ai-card-name', made.spec.caption?.title || made.def.title);
    const kind = el('span', 'ai-card-kind', made.def.title);
    c.append(name, kind);
    if (made.entry) c.append(el('span', 'ai-card-id', made.entry.id));
    const open = button('btn btn-sm', 'Open');
    open.addEventListener('click', () => {
      // The kept version, which may have been edited since it was made.
      const entry = made.entry ? getSaved(made.entry.id) : null;
      if (made.entry && !entry) { this.say('error', 'That chart is no longer in My charts.'); return; }
      this.app.openMade(entry || { chart: made.def.id, spec: made.spec });
    });
    c.append(open);
    this.log.append(c);
    c.scrollIntoView?.({ block: 'end' });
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

  reset() {
    if (this.ctrl) this.ctrl.abort();
    this.messages = [];
    this.told = '';
    this.runs.forEach((r) => r.destroy());
    this.runs = [];
    this.log.textContent = '';
    if (this.start) this.start.hidden = false;
    this.focus();
  }

  _busy(on) {
    this.sendBtn.textContent = on ? 'Stop' : 'Send';
    this.sendBtn.classList.toggle('is-stop', on);
    this.col.classList.toggle('is-busy', on);
  }

  /* ── a request ─────────────────────────────────────────────────────────── */

  async send() {
    if (this.ctrl) { this.ctrl.abort(); return; }
    const text = this.input.value.trim();
    if (!text) return;
    let cfg = currentConfig();
    const ready = (c) => { const p = providerById(c.provider); return !!p && !p.unavailable && (p.keyless || !!c.key); };
    if (!ready(cfg)) {
      await this.app.openSettings();
      cfg = currentConfig();
      if (!ready(cfg)) return;
    }
    this.input.value = '';
    this.say('user', text);
    await this.run(text, cfg);
  }

  async run(text, cfg) {
    const tl = createTimeline(this.log);
    this.runs.push(tl);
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
      // The model hears about a table once, and again only when it changes.
      const told = src ? `${src.source}|${src.table.rows.length}|${src.table.headers.join(',')}` : '';
      const content = src && told !== this.told
        ? `[Table: ${src.source}, ${plural(src.table.rows.length, 'row')}, columns ${src.table.headers.join(', ')}.]\n\n${text}`
        : text;
      this.told = told;
      this.messages.push({ role: 'user', content });
      const system = systemPrompt({ source: src && src.source, rows: src && src.table.rows.length, chart: def && def.id, id });
      const ctx = {
        get table() { return src ? src.table : null; },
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
          if (!this.table) src = this.tableNow();
          return {
            ok: true, id: entry.id, name: entry.name, chart: entry.chart,
            table: src ? `${src.source}, ${plural(src.table.rows.length, 'row')}, columns ${src.table.headers.join(', ')}` : 'none',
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
          const step = tl.step(d.doing);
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
    }
  }

  /** Read a link from the reader's own message into the attached table. */
  async _readLink(link, tl) {
    let host = link;
    try { host = new URL(link).host; } catch { /* readDataUrl says why */ }
    const step = tl.step(`Loading ${host}`);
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
