/**
 * ai-timeline.js — the tool calls of one Ask AI request, as they happen.
 *
 * Every step is a real tool call the model made, shown when the call starts
 * and closed with its result: a Done or Error badge and the time it took.
 * Nothing here is invented to look busy, and nothing is timed that did not
 * run here.
 *
 * Laid out as a timeline: a rail down the left, an icon per call with the
 * tool's own name over what it did, a badge and a duration. While the request
 * runs the heading says "Tool activity"; once it is over the heading is the
 * summary, "3 tools · 2.4s", and a run that went well folds behind it. A run
 * that failed or was stopped stays open, because the reason is the point.
 *
 * The run and each step's detail are native `<details>`, so the keyboard and
 * screen readers open and close them with no code of ours. Text reaches the
 * page through `textContent` only: a step quotes column names and error
 * messages, and both come from somebody's file.
 *
 * The orb (Thinking Orbs, vendored in `lib/thinking-orbs/`) and the shimmer on
 * a running badge are the only things that move on their own, and only while
 * a request the reader sent is running; both hold still under reduced motion.
 */
import { icon, toolIcon } from './icons.js';

const ORB_URL = '../../lib/thinking-orbs/orb-core.js';
let orbLib = null;
const loadOrb = () => (orbLib ||= import(ORB_URL).catch(() => { orbLib = null; return null; }));

const SVG = 'http://www.w3.org/2000/svg';
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const BADGE = { 'is-running': 'Running', 'is-done': 'Done', 'is-error': 'Error' };
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * A run's timeline, appended to `parent`.
 *
 * `record` is the run as data, filled in as it happens, which is what a kept
 * chat stores and `replayRun` draws again. `still` draws no orb and no motion:
 * a run being redrawn from a kept chat is not happening.
 *
 * @returns {{ el: HTMLElement, record: object, state(name: string, status?: string): void,
 *   step(title: string, opts?: {tool?: string, ms?: number}): {done(title?: string, detail?: string[]): void, fail(message: string, title?: string): void},
 *   finish(ok: boolean, status: string): void, destroy(): void }}
 */
export function createTimeline(parent, { title = 'Tool activity', still = false } = {}) {
  const record = { kind: 'run', title, ok: null, status: '', steps: [], ms: null };
  const started = performance.now();
  const run = el('details', `ai-run${still ? ' is-still' : ''}`);
  run.open = true;
  const head = el('summary', 'ai-run-head');
  const slot = el('span', 'ai-orb-slot');
  slot.setAttribute('aria-hidden', 'true');
  const name = el('span', 'ai-run-title', 'Tool activity');
  const count = el('span', 'ai-run-count', 'Preparing…');
  const status = el('span', 'ai-run-status');
  const chevron = el('span', 'ai-run-chevron');
  chevron.append(icon('chevron-down', 12));
  head.append(slot, icon('workflow', 14), name, count, status, chevron);
  const list = el('ol', 'ai-steps');
  list.setAttribute('aria-label', 'Tool calls');
  run.append(head, list);
  // Outside the run, so it is heard while the run is folded.
  const live = el('div', 'ai-sr');
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  parent.append(run, live);

  let orb = null;
  let orbState = '';
  let gone = false;

  /** Mount the orb in a state. It has no setter, so a new state is a new orb. */
  const showOrb = async (state, paused = false) => {
    if (still || (state === orbState && !paused)) return;
    orbState = state;
    run.dataset.state = state;
    const lib = await loadOrb();
    if (gone || orbState !== state || !lib) return;
    if (orb) orb.destroy();
    slot.textContent = '';
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'ai-orb');
    slot.append(svg);
    orb = lib.mountOrb(svg, { state, size: 20 });
    if (paused) orb.pause();
  };
  const counted = () => { count.textContent = plural(record.steps.length, 'call'); };

  return {
    el: run,
    record,
    /** What the model is doing now, as an orb state and a few words. */
    state(stateName, text) {
      showOrb(stateName);
      if (text != null) status.textContent = text;
    },
    /**
     * A call starting. `tool` names it (its icon, its label, and whether it is
     * a retry of one that failed); `ms` is how long a redrawn step took when it
     * ran, rather than now.
     */
    step(stepTitle, { tool = '', ms } = {}) {
      const t0 = performance.now();
      const retry = !!tool && record.steps.some((s) => s.tool === tool && s.cls === 'is-error');
      const rec = { title: stepTitle, tool, cls: 'is-running', detail: [], ms: null };
      record.steps.push(rec);
      counted();
      const li = el('li', 'ai-step is-running');
      if (tool) li.dataset.tool = tool;
      const mark = el('span', 'ai-step-icon');
      mark.append(icon(toolIcon(tool), 14));
      const card = el('div', 'ai-step-card');
      // A span, because it may move into a <summary>, which holds phrasing content only.
      const row = el('span', 'ai-step-row');
      const text = el('span', 'ai-step-text');
      const label = el('span', 'ai-step-tool', tool || 'step');
      if (retry) {
        const again = el('span', 'ai-step-retry');
        again.append(icon('rotate-ccw', 10), document.createTextNode('Retry'));
        label.append(again);
      }
      const titleEl = el('span', 'ai-step-title', stepTitle);
      // The title and, once there is a detail, its chevron, on one line.
      const line = el('span', 'ai-step-line');
      line.append(titleEl);
      text.append(label, line);
      const meta = el('span', 'ai-step-meta');
      const badge = el('span', 'ai-step-badge');
      const word = el('span', 'ai-step-word', BADGE['is-running']);
      badge.append(word);
      const time = el('span', 'ai-step-time', '—');
      meta.append(badge, time);
      row.append(text, meta);
      card.append(row);
      li.append(mark, card);
      list.append(li);
      li.scrollIntoView?.({ block: 'nearest' });
      live.textContent = `${stepTitle}: running.`;
      // A step with something to say becomes a disclosure; one without stays a row.
      const close = (cls, said0, newTitle) => {
        li.className = `ai-step ${cls}`;
        if (newTitle) titleEl.textContent = newTitle;
        word.textContent = BADGE[cls];
        if (cls === 'is-done') badge.prepend(icon('check', 10));
        const took = ms ?? performance.now() - t0;
        time.textContent = `${Math.round(took)}ms`;
        const said = (said0 || []).filter(Boolean);
        Object.assign(rec, { title: titleEl.textContent, cls, detail: said, ms: Math.round(took) });
        live.textContent = `${titleEl.textContent}: ${BADGE[cls].toLowerCase()}.`;
        if (!said.length) return;
        const d = el('details', 'ai-step-more');
        const s = el('summary');
        const more = el('span', 'ai-step-chevron');
        more.append(icon('chevron-down', 12));
        line.append(more);
        s.append(row);
        const body = el('div', 'ai-step-detail');
        said.forEach((line) => body.append(el('p', '', line)));
        d.append(s, body);
        // A failure is opened: the reason is the point of the step.
        d.open = cls === 'is-error';
        card.textContent = '';
        card.append(d);
      };
      return {
        done: (newTitle, detail) => close('is-done', detail, newTitle),
        fail: (message, newTitle) => close('is-error', [message], newTitle),
      };
    },
    /** `ms` is how long a redrawn run took when it ran. */
    finish(ok, text, ms) {
      run.classList.toggle('is-failed', !ok);
      run.classList.add('is-over');
      status.textContent = text;
      record.ok = ok;
      record.status = text;
      // The heading becomes the summary: how many calls, and how long the
      // request took from asking to the answer. The tools themselves run here
      // in milliseconds; the wait is the model's, and that is the time a
      // reader felt.
      const n = record.steps.length;
      record.ms = Math.round(ms ?? performance.now() - started);
      name.textContent = `${n ? plural(n, 'tool') : 'No tools'} · ${(record.ms / 1000).toFixed(1)}s`;
      head.title = 'Tool calls, and the time from asking to the answer';
      count.textContent = '';
      // A run that went well folds behind its summary; one with a failed call stays open.
      if (ok && n && !record.steps.some((s) => s.cls === 'is-error')) run.open = false;
      live.textContent = text;
      // Idle, and held still: nothing is happening any more.
      showOrb('idle', true);
    },
    destroy() {
      gone = true;
      if (orb) orb.destroy();
      orb = null;
      run.remove();
      live.remove();
    },
  };
}

/** A run from a kept chat, drawn again as it ended: the same steps and times, no orb, no motion. */
export function replayRun(parent, item) {
  const tl = createTimeline(parent, { still: true });
  for (const s of item.steps || []) {
    const step = tl.step(s.title, { tool: s.tool, ms: s.ms });
    if (s.cls === 'is-done') step.done(s.title, s.detail);
    else if (s.cls === 'is-error') step.fail(s.detail[0] || '', s.title);
  }
  if (item.ok != null) tl.finish(item.ok, item.status, item.ms ?? (item.steps || []).reduce((t, s) => t + (s.ms || 0), 0));
  return tl;
}
