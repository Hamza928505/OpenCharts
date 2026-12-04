/**
 * fit.js — take the example's dress off a chart that now holds somebody
 * else's numbers.
 *
 * `applyData` replaces the numbers and keeps the presentation, so a chart
 * opened on 3,260 commits kept an axis reading `$3500K`, and 150 iris flowers
 * sat under "Avg order value ($)" on a 0–100 axis that squashed them into a
 * corner. This clears prefixes, suffixes and unit names, gives the x and y
 * titles the reader's own column names, and sizes each bound slider to the
 * data. It began in the choose-chart skill; the AI panel needs the same thing,
 * so there is one copy and both call it.
 *
 * Controls are found by label, not key, the rule `facet.js` learned:
 * `opts.max` is an axis on one chart and a circle size on another.
 */
import { newSpec } from './registry.js';
import { toNumber } from './transform.js';

export const getPath = (o, path) => path.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
export const setPath = (o, path, value) => {
  const keys = path.split('.');
  const last = keys.pop();
  keys.reduce((a, k) => (a[k] ??= {}), o)[last] = value;
};
/** Round up to 1, 1.5, 2, 2.5 … of a power of ten, for an axis end. */
const niceUp = (v) => {
  if (!(v > 0)) return 0;
  const p = 10 ** Math.floor(Math.log10(v));
  return +(Math.ceil((v / p) * 2) / 2 * p).toPrecision(12);
};
/** 1, 2, 2.5 or 5 of a power of ten: a tick step that reads cleanly. */
const niceStep = (span) => {
  const p = 10 ** Math.floor(Math.log10(span));
  return [1, 2, 2.5, 5, 10].find((f) => f * p >= span) * p;
};
/**
 * Where an axis should run for data from lo to hi. Zero stays in, unless the
 * chart lets its minimum be set, which says a position rather than a length
 * is read off it: then data far from zero (penguin flippers of 172–231mm, the
 * years 1565–1821) gets an axis of its own instead of one two-thirds empty.
 */
const bounds = (lo, hi, positional) => {
  if (positional && (lo > 0 ? lo : -hi) > 2 * (hi - lo)) {
    const s = niceStep((hi - lo) / 5);
    return [Math.floor(lo / s) * s, Math.ceil(hi / s) * s].map((v) => +v.toPrecision(12));
  }
  return [lo >= 0 ? 0 : -niceUp(-lo), niceUp(hi)];
};

/**
 * Fit a chart's presentation to the data it now holds. Edits `h.spec` in place.
 *
 * @param {object} def the chart
 * @param {{spec: object, headers: string[], rows: string[][]}} h the spec, and
 *   the table it holds (`parseTable(def.toText(spec), true)`)
 * @param {{headers: string[], rows: string[][]}} table the reader's table it read
 * @param {{boundsOnly?: boolean}} [opts] only size the axis bounds: for a chart
 *   whose wording is the reader's own by now, as when Ask AI reshapes one
 * @returns {{changed: string[], kept: string[]}} what was reset, and the
 *   example's wording left in place because whether it still fits is a judgement
 */
export function fitToData(def, h, table, { boundsOnly = false } = {}) {
  const changed = [];
  const kept = [];
  const example = newSpec(def);
  const col = (name) => h.headers.indexOf(name);
  // Every column but a leading label or group is a measure.
  const measures = h.headers.map((_, c) => c).filter((c) => c > 0 || h.headers[0] === 'x');
  // An error bar reaches past its mean by the error, and the axis is a hard scale.
  const [mean, err] = [col('mean'), col('error')];
  const cells = (r, cols) => (mean >= 0 && err >= 0
    ? [toNumber(r[mean]) - Math.abs(toNumber(r[err])), toNumber(r[mean]) + Math.abs(toNumber(r[err]))]
    : cols.map((c) => toNumber(r[c])));
  const extent = (cols) => h.rows.flatMap((r) => cells(r, cols)).filter(Number.isFinite)
    .reduce(([lo, hi], v) => [Math.min(lo, v), Math.max(hi, v)], [Infinity, -Infinity]);
  // The reader's column a held one came from: the only one holding all its
  // numbers. Position is no guide — a chart may put the first column on x.
  const source = (i) => {
    const want = h.rows.map((r) => toNumber(r[i])).filter(Number.isFinite);
    const hits = want.length ? table.headers.filter((_, c) => {
      const have = new Set(table.rows.map((r) => toNumber(r[c])));
      // A blank the chart drew as 0 is still that column's.
      if (table.rows.some((r) => r[c] === '')) have.add(0);
      return want.every((v) => have.has(v));
    }) : [];
    return hits.length === 1 ? hits[0] : '';
  };
  const settable = (def.controls || []).some((c) => /^(axis|scale) minimum$/i.test(String(c.label || '')));
  for (const c of def.controls || []) {
    const label = String(c.label || '');
    const now = c.key ? getPath(h.spec, c.key) : undefined;
    let next;
    if (boundsOnly && c.type === 'text') continue;
    if (c.type === 'text' && /\b(prefix|suffix|unit name)$/i.test(label) && now) next = '';
    else if (c.type === 'text' && /^[xy] axis (title|label)$/i.test(label) && now) {
      const i = col(label[0].toLowerCase());
      next = i >= 0 ? source(i) : '';
    } else if (c.type === 'slider' && /^(axis|scale|x|y) (maximum|minimum)$/i.test(label)) {
      const axis = /^[xy] /i.test(label) ? col(label[0].toLowerCase()) : -1;
      const [lo, hi] = extent(axis >= 0 ? [axis] : measures);
      // One value, or none, says nothing about where an axis should run.
      if (!(hi > lo)) continue;
      const [min, max] = bounds(lo, hi, axis >= 0 || settable);
      next = /maximum/i.test(label) ? max : min;
      // A scatter's minimum and units have no control of their own. They sit
      // beside its maximum (opts.xMax, opts.xMin, opts.xPrefix), and an
      // example's yMin of 2 hides every point below it.
      for (const [part, value] of axis >= 0 ? [['Min', min], ...(boundsOnly ? [] : [['Prefix', ''], ['Suffix', '']])] : []) {
        const key = c.key.replace(/Max$/, part);
        const was = getPath(h.spec, key);
        if (key === c.key || was === undefined || was === value) continue;
        setPath(h.spec, key, value);
        changed.push(`${label.replace(/maximum$/i, part === 'Min' ? 'minimum' : part.toLowerCase())} ${JSON.stringify(was)} → ${JSON.stringify(value)}`);
      }
    } else if (c.type === 'text' && now && now === getPath(example, c.key)) {
      // Wording the reader did not rewrite. Which of it still fits is a judgement.
      kept.push(`${label} ${JSON.stringify(now)}`);
    }
    if (next !== undefined && next !== now) {
      setPath(h.spec, c.key, next);
      changed.push(`${label} ${JSON.stringify(now)} → ${JSON.stringify(next)}`);
    }
  }
  return { changed, kept };
}
