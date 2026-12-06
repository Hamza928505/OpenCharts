/**
 * ai-timeline.js — the steps of one Ask AI request, as they happen.
 *
 * Every step is a real tool call the model made, opened when the call starts
 * and closed with its result: ✓ and the time it took, or ! and the reason it
 * failed. Nothing here is invented to look busy.
 *
 * The run and each step are native `<details>`, so the keyboard and screen
 * readers open and close them with no code of ours. Text reaches the page
 * through `textContent` only: a step quotes column names and error messages,
 * and both come from somebody's file.
 *
 * The orb (Thinking Orbs, vendored in `lib/thinking-orbs/`) says what the
 * model is doing. It moves only while a request the reader sent is running,
 * holds still under reduced motion by itself, and is loaded on first use.
 */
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
const seconds = (ms) => (ms < 1000 ? `${Math.max(0.1, ms / 1000).toFixed(1)}s` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`);

/**
 * A run's timeline, appended to `parent`.
 *
 * `record` is the run as data, filled in as it happens, which is what a kept
 * chat stores and `replayRun` draws again. `still` draws no orb: a run being
 * redrawn from a kept chat is not happening.
 *
 * @returns {{ el: HTMLElement, record: object, state(name: string, status?: string): void,
 *   step(title: string, ms?: number): {done(title?: string, detail?: string[]): void, fail(message: string, title?: string): void},
 *   finish(ok: boolean, status: string): void, destroy(): void }}
 */
export function createTimeline(parent, { title = 'Working on your chart', still = false } = {}) {
  const record = { kind: 'run', title, ok: null, status: '', steps: [] };
  const run = el('details', 'ai-run');
  run.open = true;
  const head = el('summary', 'ai-run-head');
  const slot = el('span', 'ai-orb-slot');
  slot.setAttribute('aria-hidden', 'true');
  const name = el('span', 'ai-run-title', title);
  const status = el('span', 'ai-run-status');
  head.append(slot, name, status);
  const list = el('ol', 'ai-steps');
  run.append(head, list);
  parent.append(run);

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

  return {
    el: run,
    record,
    /** What the model is doing now, as an orb state and a few words. */
    state(stateName, text) {
      showOrb(stateName);
      if (text != null) status.textContent = text;
    },
    /** `ms` is how long a redrawn step took when it ran, rather than now. */
    step(stepTitle, ms) {
      const t0 = performance.now();
      const rec = { title: stepTitle, cls: 'is-pending', detail: [], ms: null };
      record.steps.push(rec);
      const li = el('li', 'ai-step is-pending');
      // A span, because it may move into a <summary>, which holds phrasing content only.
      const row = el('span', 'ai-step-row');
      const dot = el('span', 'ai-step-dot');
      dot.setAttribute('aria-hidden', 'true');
      const label = el('span', 'ai-step-title', stepTitle);
      const time = el('span', 'ai-step-time');
      row.append(dot, label, time);
      li.append(row);
      list.append(li);
      li.scrollIntoView?.({ block: 'nearest' });
      // A step with something to say becomes a disclosure; one without stays a row.
      const close = (cls, glyph, text, lines) => {
        li.className = `ai-step ${cls}`;
        dot.textContent = glyph;
        if (text) label.textContent = text;
        const took = ms ?? performance.now() - t0;
        time.textContent = seconds(took);
        const said = (lines || []).filter(Boolean);
        Object.assign(rec, { title: label.textContent, cls, detail: said, ms: Math.round(took) });
        if (!said.length) return;
        const d = el('details', 'ai-step-more');
        const s = el('summary');
        s.append(row);
        const body = el('div', 'ai-step-detail');
        said.forEach((line) => body.append(el('p', '', line)));
        d.append(s, body);
        // A failure is opened: the reason is the point of the step.
        d.open = cls === 'is-error';
        li.textContent = '';
        li.append(d);
      };
      return {
        done: (text, detail) => close('is-done', '✓', text, detail),
        fail: (message, text) => close('is-error', '!', text, [message]),
      };
    },
    finish(ok, text) {
      run.classList.toggle('is-failed', !ok);
      status.textContent = text;
      record.ok = ok;
      record.status = text;
      // Idle, and held still: nothing is happening any more.
      showOrb('idle', true);
    },
    destroy() {
      gone = true;
      if (orb) orb.destroy();
      orb = null;
      run.remove();
    },
  };
}

/** A run from a kept chat, drawn again as it ended: the same steps and times, no orb. */
export function replayRun(parent, item) {
  const tl = createTimeline(parent, { title: item.title, still: true });
  for (const s of item.steps || []) {
    const step = tl.step(s.title, s.ms);
    if (s.cls === 'is-done') step.done(s.title, s.detail);
    else if (s.cls === 'is-error') step.fail(s.detail[0] || '', s.title);
  }
  if (item.ok != null) tl.finish(item.ok, item.status);
  return tl;
}
