/**
 * icons.js — the few line icons the chat draws, as SVG built element by
 * element.
 *
 * The shapes are Lucide's (lucide-static 1.77.0, ISC, credited in `cdn.js`
 * and THIRD-PARTY-NOTICES.md), copied as data rather than fetched or parsed
 * from markup: twenty shapes do not need a library, and building them with
 * `createElementNS` means no string of ours is ever read as HTML.
 */
const SVG = 'http://www.w3.org/2000/svg';
const p = (d) => ['path', { d }];

const SHAPES = {
  'arrow-up': [p('m5 12 7-7 7 7'), p('M12 19V5')],
  square: [['rect', { width: 18, height: 18, x: 3, y: 3, rx: 2 }]],
  check: [p('M20 6 9 17l-5-5')],
  'chevron-down': [p('m6 9 6 6 6-6')],
  'file-text': [
    p('M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z'),
    p('M14 2v5a1 1 0 0 0 1 1h5'), p('M10 9H8'), p('M16 13H8'), p('M16 17H8'),
  ],
  globe: [['circle', { cx: 12, cy: 12, r: 10 }], p('M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20'), p('M2 12h20')],
  plug: [p('M12 22v-5'), p('M15 8V2'), p('M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1z'), p('M9 8V2')],
  terminal: [p('M12 19h8'), p('m4 17 6-6-6-6')],
  workflow: [['rect', { width: 8, height: 8, x: 3, y: 3, rx: 2 }], p('M7 11v4a2 2 0 0 0 2 2h4'), ['rect', { width: 8, height: 8, x: 13, y: 13, rx: 2 }]],
  wrench: [p('M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z')],
  'rotate-ccw': [p('M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8'), p('M3 3v5h5')],
};

/** An icon as an `<svg>`, hidden from assistive technology: the text beside it says what it means. */
export function icon(name, size = 14) {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
    'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: `oc-icon oc-icon-${name}`,
  })) svg.setAttribute(k, v);
  for (const [tag, attrs] of SHAPES[name] || SHAPES.wrench) {
    const n = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    svg.append(n);
  }
  return svg;
}

/** What kind of work a tool does, for its icon: the component's four, and the wrench for the rest. */
const KIND = {
  table_overview: 'file-text', read_rows: 'file-text', list_values: 'file-text', get_chart: 'file-text',
  list_my_charts: 'globe', fetch: 'globe',
  create_chart: 'terminal', update_chart: 'terminal', reshape_chart: 'terminal',
  open_chart: 'plug',
};
export const toolIcon = (tool) => KIND[tool] || 'wrench';
