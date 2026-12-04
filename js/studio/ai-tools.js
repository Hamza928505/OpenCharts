/**
 * ai-tools.js — what the model in Ask AI can do, and nothing it can't.
 *
 * Three tools: look at the table, read more of its rows, and make a chart.
 * The rule the old AI work kept is kept here: **numbers never come from the
 * model.** It names a chart and a recipe of column names; the chart is built
 * from the reader's whole table by the code the Shape tab and the skill run
 * (`recipe.js`, `applyData`), so every value on it is one somebody can trace.
 *
 * Pure on purpose. Nothing here touches the page, the shelf or the network,
 * so `test/ai-tools.mjs` runs all of it under Node. The panel saves and opens
 * what `create_chart` makes through `ctx.keep`.
 *
 * Inputs are checked against their schema here, not trusted: a free model
 * sends whatever it sends, and a tolerant parser can hand over half an input.
 */
import { parseTable, applyData } from './dataio.js';
import { profileTable } from './profile.js';
import { rankCharts } from './DataMatch.js';
import { recommendCharts, summarise } from './recommend.js';
import { recommendAnalysisCharts, recipeOf } from './analysis-charts.js';
import { getChart, newSpec } from './registry.js';
import { checkRecipe, applyRecipe, colIndex, RecipeError } from './recipe.js';
import { facetByColumn } from './facet.js';
import { fitToData } from './fit.js';
import { tidyCaption } from './caption.js';
import { OPS, TESTS, AGGREGATES } from './transform.js';

/** How much of the table the model sees without asking, and per request. */
export const SAMPLE_ROWS = 40;
export const MAX_READ = 100;
const CELL = 40;          // characters of one cell
const SAMPLE_CHARS = 4000; // of the sample as a whole: a wide table gets fewer rows
const WIDE = 24;           // columns past which each is described by name, type and role only
const NOTES = 8;           // quality notes passed on; the rest are counted

const str = (description) => ({ type: 'string', description });

/**
 * A recipe step's keys, from transform.js's own lists. Every key is declared
 * because some providers (Gemini) refuse an object schema with no properties.
 */
const STEP_SCHEMA = {
  type: 'object',
  description: 'One step, with exactly one of: ' + OPS.map((o) => o.id).join(', ') + '.',
  properties: {
    filter: str('Keep rows where this column passes one test.'),
    ...Object.fromEntries(TESTS.map((t) => [t.id,
      t.id === 'between' ? { type: 'array', items: { type: 'number' }, description: '[low, high]' }
        : t.id === 'filled' ? { type: 'boolean', description: 'true: the cell is not blank' }
          : t.numeric ? { type: 'number' } : str(t.label)])),
    group: str('One row per value of this column.'),
    agg: { type: 'string', enum: AGGREGATES.map((a) => a.id) },
    values: { type: 'array', items: { type: 'string' }, description: 'Columns to fold; every number column if left out.' },
    bin: str('A number column to bucket into ranges.'),
    bins: { type: 'integer' },
    sort: str('Sort by this column.'),
    dir: { type: 'string', enum: ['asc', 'desc'] },
    limit: { type: 'integer', description: 'How many rows to keep.' },
    transpose: { type: 'boolean' },
    pivot: str('One column per value of this column.'),
    rows: str('Pivot: the column that becomes the rows.'),
    value: str('Pivot: the column holding the values.'),
    split: str('One row per value in this column\'s cells.'),
    sep: str('What sits between the values in a cell, such as ";".'),
  },
};

export const TOOLS = [
  {
    name: 'table_overview',
    description: 'Describe the reader\'s table: each column\'s type and role, problems found, the charts that can read it, '
      + 'suggested charts with their reasons and cautions, aggregated views with the recipe that draws each, '
      + `and the first rows (up to ${SAMPLE_ROWS}). Call it once before making a chart.`,
    schema: { type: 'object', properties: {} },
  },
  {
    name: 'read_rows',
    description: `Read more rows of the reader's table, up to ${MAX_READ} at a time, counting from 0.`,
    schema: {
      type: 'object',
      properties: { offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: MAX_READ } },
      required: ['offset'],
    },
  },
  {
    name: 'create_chart',
    description: 'Make a chart from the reader\'s table. Name the chart by its id and say how to get the table there with a '
      + 'recipe of column names; the app computes every value from the whole table. Returns what the chart holds, '
      + 'or an error naming what was wrong.',
    schema: {
      type: 'object',
      properties: {
        chart: str('A chart id from table_overview\'s readable list, such as "bar-vertical".'),
        title: str('The chart\'s title: what it shows, in the reader\'s words.'),
        subtitle: str('Optional: the unit, or how to read it.'),
        recipe: {
          type: 'object',
          description: 'How to turn the table into what the chart reads. Leave out to use the table as it is.',
          properties: {
            columns: { type: 'array', items: { type: 'string' }, description: 'The columns to keep, in order, after the steps.' },
            steps: { type: 'array', items: STEP_SCHEMA, description: 'Run in order; each names columns as they stand when it runs.' },
            roles: {
              type: 'object',
              description: 'For a distribution chart: which column names the groups and which holds the values.',
              properties: { group: { type: 'string' }, value: { type: 'string' } },
              required: ['group', 'value'],
            },
            facet: str('Split into one small panel per value of this column.'),
          },
        },
      },
      required: ['chart', 'title'],
    },
  },
];

/**
 * Check an input against a tool's schema: types, required keys, enums, bounds,
 * and no keys the schema does not name. Returns '' or what is wrong. A number
 * passes where a string is asked for, since a recipe reads every value as text.
 */
export function validateInput(schema, value, at = 'input') {
  const type = schema.type;
  if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return `${at} should be an object.`;
    const props = schema.properties || {};
    const extra = Object.keys(value).filter((k) => !(k in props));
    if (extra.length) return `${at} has no ${extra.map((k) => `"${k}"`).join(', ')}. It takes: ${Object.keys(props).join(', ') || 'nothing'}.`;
    for (const k of schema.required || []) if (value[k] == null) return `${at} needs "${k}".`;
    for (const [k, v] of Object.entries(value)) {
      const why = v == null ? '' : validateInput(props[k], v, `${at}.${k}`);
      if (why) return why;
    }
    return '';
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return `${at} should be a list.`;
    for (let i = 0; i < value.length; i++) {
      const why = validateInput(schema.items, value[i], `${at}[${i}]`);
      if (why) return why;
    }
    return '';
  }
  if (type === 'string' && !(typeof value === 'string' || Number.isFinite(value))) return `${at} should be text.`;
  if ((type === 'number' || type === 'integer') && !Number.isFinite(value)) return `${at} should be a number.`;
  if (type === 'integer' && !Number.isInteger(value)) return `${at} should be a whole number.`;
  if (type === 'boolean' && typeof value !== 'boolean') return `${at} should be true or false.`;
  if (schema.enum && !schema.enum.includes(value)) return `${at} is one of ${schema.enum.join(', ')}.`;
  if (schema.minimum != null && value < schema.minimum) return `${at} is at least ${schema.minimum}.`;
  if (schema.maximum != null && value > schema.maximum) return `${at} is at most ${schema.maximum}.`;
  return '';
}

const cell = (v) => { const s = String(v ?? ''); return s.length > CELL ? `${s.slice(0, CELL - 1)}…` : s; };

/** Rows from `offset`, cells cut short, stopping before `chars` is spent. */
function slice(table, offset, limit, chars) {
  const out = [];
  let spent = 0;
  for (const row of table.rows.slice(offset, offset + limit)) {
    const r = row.map(cell);
    spent += r.join(',').length + 1;
    if (out.length && spent > chars) break;
    out.push(r);
  }
  return out;
}

const round = (v) => (Number.isFinite(v) ? +v.toPrecision(4) : undefined);

/** The table, described for the model: small enough for a free plan's limit. */
export function tableOverview(ctx) {
  const t = ctx.table;
  const prof = profileTable(t);
  const rank = rankCharts(t);
  const readable = new Map([...rank.fits, ...rank.partial].map((e) => [e.def.id, e]));
  const picked = recommendCharts(prof, new Set(readable.keys()), 6, { intent: ctx.question || '' });
  const byCategory = {};
  for (const e of readable.values()) (byCategory[e.def.category] ||= []).push(e.def.id);
  const sample = slice(t, 0, SAMPLE_ROWS, SAMPLE_CHARS);
  // A wide export (a World Bank file is 71 columns) would spend a free
  // plan's minute on its column details alone, so past WIDE they are names.
  const wide = t.headers.length > WIDE;
  return {
    source: ctx.source || 'the table',
    rows: t.rows.length,
    summary: summarise(prof),
    columns: prof.columns.map((c) => ({
      name: c.name,
      type: c.type,
      role: c.role,
      ...(wide ? {} : {
        distinct: c.distinct,
        ...(c.type === 'number' ? { min: round(c.min), max: round(c.max), mean: round(c.mean) } : { examples: (c.sample || []).slice(0, 3).map(cell) }),
        ...(c.missing ? { blank: c.missing } : {}),
        ...(c.unit ? { unit: c.unit } : {}),
      }),
    })),
    notes: [...prof.quality.slice(0, NOTES).map((q) => q.text),
      ...(prof.quality.length > NOTES ? [`${prof.quality.length - NOTES} more notes like these.`] : [])],
    suggestions: picked.suggestions.map((s) => {
      const e = readable.get(s.id);
      return {
        chart: s.id, title: s.def.title, why: s.why, watch: s.caution || '',
        ...(e && e.using ? { reads: e.using.map((i) => t.headers[i]) } : {}),
      };
    }),
    views: recommendAnalysisCharts(t, prof).map((p) => ({ title: p.title, recipe: recipeOf(p, t.headers) }))
      .filter((v) => v.recipe).slice(0, 6),
    readable: byCategory,
    sample, // rows, in the order of `columns`
    ...(sample.length < t.rows.length ? { more: `${t.rows.length - sample.length} more rows: read_rows from ${sample.length}.` } : {}),
  };
}

export function readRows(ctx, { offset, limit = SAMPLE_ROWS }) {
  const rows = slice(ctx.table, offset, Math.min(limit, MAX_READ), SAMPLE_CHARS * 2);
  return { offset, rows, total: ctx.table.rows.length };
}

/** The table without one column: what a chart split by that column reads. */
const without = (t, c) => ({ headers: t.headers.filter((_, i) => i !== c), rows: t.rows.map((r) => r.filter((_, i) => i !== c)) });
/** That column put back on the front, for the facet to split by. */
const withSplit = (read, whole, c) => ({
  headers: [whole.headers[c], ...read.headers],
  rows: read.rows.map((r, i) => [whole.rows[i][c], ...r]),
});

/**
 * The chart a recipe makes from the table, built the way the skill builds it.
 * Throws `RecipeError` saying what was wrong, in words the model can act on.
 */
export function buildChart(table, { chart, title, subtitle, recipe = {} }) {
  const def = getChart(chart);
  if (!def) throw new RecipeError(`There is no chart "${chart}". Use an id from table_overview's readable list.`);
  if (!def.data) throw new RecipeError(`"${chart}" takes no table. Choose a chart from table_overview's readable list.`);
  checkRecipe(recipe);
  if (recipe.chart || recipe.skip != null || recipe.header != null || recipe.swap != null) {
    throw new RecipeError('The recipe here takes columns, steps, roles and facet; the chart goes in "chart".');
  }
  const made = applyRecipe(table, recipe, def.id);
  const whole = made.table;
  if (!whole.rows.length) throw new RecipeError(`The steps left no rows. ${made.steps.join(' ')}`);
  const by = recipe.facet == null ? -1 : colIndex(whole.headers, recipe.facet, 'facet');
  const body = by < 0 ? whole : without(whole, by);
  const rank = rankCharts(body);
  const entry = [...rank.fits, ...rank.partial].find((e) => e.def.id === def.id);
  if (!entry) {
    const miss = rank.misses.find((e) => e.def.id === def.id);
    throw new RecipeError(`"${def.id}" cannot read that table (columns ${body.headers.join(', ')}): `
      + `${(miss && miss.message) || 'the shape does not match'}`);
  }
  const read = entry.table || body;
  const spec = newSpec(def);
  const res = by < 0 ? applyData(def, spec, read) : facetByColumn(def, spec, withSplit(read, whole, by), 0);
  if (!res.ok) throw new RecipeError(`"${def.id}" could not read it: ${res.message}`);
  const h = typeof def.toText === 'function' ? { spec, ...parseTable(def.toText(spec), true) } : null;
  const adjusted = h ? fitToData(def, h, read).changed : [];
  spec.caption = { ...(spec.caption || {}), title: String(title || ''), subtitle: String(subtitle || '') };
  tidyCaption(spec);
  return {
    def, spec,
    steps: made.steps,
    message: res.message || '',
    reads: entry.using ? entry.using.map((i) => body.headers[i]) : body.headers,
    holds: h ? {
      columns: h.headers,
      rows: h.rows.length,
      labels: new Set(h.rows.map((r) => r[0])).size,
      first: h.rows.slice(0, 3).map((r) => r.map(cell)),
    } : null,
    adjusted,
  };
}

/**
 * Run one tool call. Returns `{ content, isError }` for the model, plus the
 * chart for the panel when one was made. Never throws: a broken call is
 * something to tell the model, so it can try again.
 *
 * @param {{name: string, input: object|null, invalid?: string}} call
 * @param {{table: object, source?: string, question?: string, keep?: (made) => ({id?: string}|null)}} ctx
 */
export function runTool(call, ctx) {
  const tool = TOOLS.find((t) => t.name === call.name);
  const fail = (text) => ({ content: text, isError: true });
  if (!tool) return fail(`There is no tool "${call.name}". The tools are: ${TOOLS.map((t) => t.name).join(', ')}.`);
  if (call.input == null) return fail(`The input for ${call.name} was not valid JSON. Send it again as one JSON object.`);
  const why = validateInput(tool.schema, call.input);
  if (why) return fail(why);
  if (!ctx.table) return fail('There is no table yet. Ask the reader to attach a file, paste a table or give a link to one.');
  try {
    if (call.name === 'table_overview') return { content: JSON.stringify(tableOverview(ctx)), isError: false };
    if (call.name === 'read_rows') return { content: JSON.stringify(readRows(ctx, call.input)), isError: false };
    const made = buildChart(ctx.table, call.input);
    const kept = ctx.keep ? ctx.keep(made) : null;
    return {
      isError: false,
      made,
      content: JSON.stringify({
        ok: true,
        ...(kept && kept.id ? { id: kept.id } : {}),
        chart: made.def.id,
        steps: made.steps,
        reads: made.reads,
        holds: made.holds,
        ...(made.message ? { note: made.message } : {}),
        ...(made.adjusted.length ? { adjusted: made.adjusted } : {}),
      }),
    };
  } catch (e) {
    if (e instanceof RecipeError) return fail(e.message);
    return fail(`That did not work: ${e && e.message ? e.message : e}`);
  }
}
