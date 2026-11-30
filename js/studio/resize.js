/**
 * resize.js — a column is as wide as the reader wants it.
 *
 * The controls column was a fixed 300px, which is 262px once the padding is
 * off it, and it carries the data preview, the series editor and the palette.
 * Everything fit and nothing was comfortable. The AI column has the same
 * problem from the other side: a conversation wants room, and the chart beside
 * it wants more.
 *
 * Fixing either by picking a bigger number would be the wrong shape of answer:
 * the studio's whole layout argument is that chrome is spent *before* the
 * subject of the page gets any, and a wider default spends more of it on every
 * reader whether or not they wanted it. So the width is a choice, made by
 * dragging the column's own edge and remembered per browser — the same bargain
 * the rail's collapsed spine already makes.
 *
 * Three rules:
 *
 * - **The handle is the edge, not a widget beside it.** A 7px strip sitting on
 *   the border, so the thing you grab is the thing that moves.
 * - **It writes one custom property.** `--controls-w` and `--ai-w` already drive
 *   the layout, so nothing else had to learn about this.
 * - **Only where there are columns to divide.** At 1024px and below the studio
 *   stacks and the AI column is a drawer, so no handle is offered — dragging a
 *   divider that divides nothing is a control that lies.
 */

/** Below this the studio stacks, so there is no divider to drag. */
const COLUMNS = 1025;

/** The controls column, left of the chart. Its grip is on its right edge. */
export const CONTROLS_GRIP = {
  key: 'opencharts.controls-w', prop: '--controls-w',
  min: 260, max: 560, initial: 300, side: 'right',
  className: 'controls-grip', label: 'Resize the controls column',
};

/** The AI column, right of the chart. Its grip is on its left edge. */
export const AI_GRIP = {
  key: 'opencharts.ai-w', prop: '--ai-w',
  min: 300, max: 560, initial: 360, side: 'left',
  className: 'ai-grip', label: 'Resize the AI column',
};

/**
 * Put a grip on a column's edge.
 *
 * @param {HTMLElement} column the column being resized
 * @param {typeof CONTROLS_GRIP} o
 */
export function attachGrip(column, { key, prop, min, max, initial, side, className, label }) {
  // The grip is a sibling of the column, never a child of it. `buildControls`
  // empties `.controls` on every chart load and every data edit, so a handle
  // inside it is thrown away the first time anything changes — the same trap
  // the hover readout fell into, for the same reason.
  const host = column && column.parentElement;
  if (!host || host.querySelector(`:scope > .${className}`)) return;

  const clamp = (n) => Math.max(min, Math.min(max, Math.round(n)));
  // Dragging a left-hand edge leftwards makes the column wider.
  const dir = side === 'left' ? -1 : 1;

  let saved = null;
  try {
    const n = Number(localStorage.getItem(key));
    if (Number.isFinite(n) && n >= min && n <= max) saved = n;
  } catch { /* private window */ }
  if (saved) document.documentElement.style.setProperty(prop, `${saved}px`);

  const grip = document.createElement('div');
  grip.className = className;
  grip.setAttribute('role', 'separator');
  grip.setAttribute('aria-orientation', 'vertical');
  grip.setAttribute('aria-label', label);
  grip.setAttribute('aria-valuemin', String(min));
  grip.setAttribute('aria-valuemax', String(max));
  grip.setAttribute('aria-valuenow', String(saved || initial));
  grip.tabIndex = 0;
  grip.title = 'Drag to resize · double-click to reset';
  host.appendChild(grip);

  const widthNow = () => column.getBoundingClientRect().width;

  const set = (px) => {
    const w = clamp(px);
    document.documentElement.style.setProperty(prop, `${w}px`);
    try { localStorage.setItem(key, String(w)); } catch { /* private window */ }
    grip.setAttribute('aria-valuenow', String(w));
    return w;
  };

  grip.addEventListener('pointerdown', (e) => {
    if (window.innerWidth < COLUMNS) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = widthNow();
    // Set on the document, not the grip: the pointer outruns a 7px strip, and
    // a drag that stops the moment the cursor leaves it is a drag nobody can
    // finish. Removed by the same function that added them.
    const move = (ev) => set(startW + dir * (ev.clientX - startX));
    const up = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.body.classList.remove('is-resizing');
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.body.classList.add('is-resizing');
  });

  // Back to the width it shipped with, for anyone who has dragged themselves
  // somewhere they did not mean to be.
  grip.addEventListener('dblclick', () => set(initial));

  // The same handle from the keyboard, because a mouse-only control is one
  // some readers do not have. The arrow moves the edge the way it points.
  grip.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 40 : 12;
    if (e.key === 'ArrowLeft') { e.preventDefault(); set(widthNow() - dir * step); }
    if (e.key === 'ArrowRight') { e.preventDefault(); set(widthNow() + dir * step); }
    if (e.key === 'Home') { e.preventDefault(); set(initial); }
  });
}
