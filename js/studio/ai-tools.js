/**
 * ai-tools.js — what the model in Ask AI can do, and nothing it can't.
 *
 * Making a chart: look at the table, read more of its rows, make a chart.
 * Changing one: list the kept charts, open one by ID, read its settings,
 * change them, or rebuild its data with a new recipe.
 *
 * The rule the old AI work kept is kept here: **numbers never come from the
 * model.** It names a chart and a recipe of column names; the chart is built
 * from the reader's whole table by the code the Shape tab and the skill run
 * (`recipe.js`, `applyData`), so every value on it is one somebody can trace.
 * An edit is held to the chart's own controls: a key the chart has no control
 * for, a value outside its options or range, or a data key is refused, and a
 * refused edit changes nothing.
 *
 * Pure on purpose. Nothing here touches the page, the shelf or the network,
 * so `test/ai-tools.mjs` runs all of it under Node. The panel does the rest
 * through `ctx`: `keep` saves what `create_chart` made, `chart` is the open
 * chart, `charts` the shelf, `open` opens one, and `apply` puts an edit on
 * screen as one undo step.
 *
 * Inputs are checked against their schema here, not trusted: a free model
 * sends whatever it sends, and a tolerant parser can hand over half an input.
 */
import { parseTable, applyData, expectedFormat, stackTables } from './dataio.js';
import { profileTable } from './profile.js';
import { rankCharts } from './DataMatch.js';
import { recommendCharts, summarise } from './recommend.js';
import { recommendAnalysisCharts, recipeOf } from './analysis-charts.js';
import { getChart, newSpec } from './registry.js';
import { checkRecipe, applyRecipe, colIndex, RecipeError } from './recipe.js';
import { facetByColumn } from './facet.js';
import { fitToData } from './fit.js';
import { tidyCaption, CAPTION_FIELDS } from './caption.js';
import { OPS, TESTS, AGGREGATES, numericColumns, toNumber, MAX_CATEGORIZED } from './transform.js';
import { paletteOf } from './cvd.js';
import { getPath, setPath } from './fit.js';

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
    merge: str("One spelling for this column's values that differ only in capitals or spaces."),
    categorize: str('A column of words whose values to sort into categories.'),
    into: str("Categorize: the name of the new column holding each row's category."),
    groups: {
      type: 'array',
      description: 'Categorize: each category and every value in it, spelled as list_values gave them.',
      items: {
        type: 'object',
        properties: { name: str('A category: a short word or phrase.'), values: { type: 'array', items: { type: 'string' } } },
        required: ['name', 'values'],
      },
    },
  },
};

/** How to get from the table to what a chart reads: create_chart's and reshape_chart's. */
const RECIPE_SCHEMA = {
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
};

/** The controls update_chart may set: a chart's settings, never its data. */
const SETTINGS = new Set(['seg', 'select', 'slider', 'toggle', 'text', 'color']);
const MAX_TEXT = 200;
const HEX = /^#(?:[0-9a-f]{3}){1,2}$/i;
/** `#ABC` as `#aabbcc`: a colour input shows only the long form. */
const hex = (v) => {
  const s = String(v).toLowerCase();
  return s.length === 4 ? `#${[...s.slice(1)].map((c) => c + c).join('')}` : s;
};

/** The table a call works on, where the reader attached several. */
const TABLE_ARG = str('Which table, by name, when there are several; "all" stacks the ones that share columns, with a File column first.');

export const TOOLS = [
  {
    name: 'table_overview',
    description: 'Describe the reader\'s table: each column\'s type and role, problems found, the charts that can read it, '
      + 'suggested charts with their reasons and cautions, aggregated views with the recipe that draws each, '
      + `and the first rows (up to ${SAMPLE_ROWS}). Call it once before making a chart.`,
    schema: { type: 'object', properties: { table: TABLE_ARG } },
  },
  {
    name: 'read_rows',
    description: `Read more rows of the reader's table, up to ${MAX_READ} at a time, counting from 0.`,
    schema: {
      type: 'object',
      properties: { offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: MAX_READ }, table: TABLE_ARG },
      required: ['offset'],
    },
  },
  {
    name: 'list_values',
    description: `Every different value in one column with how many rows hold it, the most first, ${MAX_CATEGORIZED} at a time. `
      + 'Call it before a categorize step, which needs every value in a group.',
    schema: {
      type: 'object',
      properties: { column: str('The column, named as the table spells it.'), offset: { type: 'integer', minimum: 0 }, table: TABLE_ARG },
      required: ['column'],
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
        recipe: RECIPE_SCHEMA,
        table: TABLE_ARG,
      },
      required: ['chart', 'title'],
    },
  },
  {
    name: 'list_my_charts',
    description: 'List the charts kept on this browser (My charts), newest first: ID, name, chart type, and whether it is a draft.',
    schema: { type: 'object', properties: {} },
  },
  {
    name: 'open_chart',
    description: 'Open a kept chart in the studio by its ID. get_chart, update_chart and reshape_chart work on the open chart.',
    schema: { type: 'object', properties: { id: str('The chart\'s ID, as list_my_charts or the reader gives it.') }, required: ['id'] },
  },
  {
    name: 'get_chart',
    description: 'Describe the open chart: its ID, type and caption, the settings update_chart can change (key, value, '
      + 'and its options or range), its colours, and the data it holds.',
    schema: { type: 'object', properties: {} },
  },
  {
    name: 'update_chart',
    description: 'Change the open chart\'s settings, caption or colours, with keys and values from get_chart. All or nothing: '
      + 'one wrong key or value changes nothing and says why. The reader can undo it in one step.',
    schema: {
      type: 'object',
      properties: {
        set: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              key: str('A key from get_chart\'s settings.'),
              value: str('One of its options, a number in its range, true or false, text, or a colour such as "#c0392b".'),
            },
            required: ['key', 'value'],
          },
        },
        caption: {
          type: 'object',
          description: 'Fields to write; an empty string clears one.',
          properties: Object.fromEntries(CAPTION_FIELDS.map((f) => [f.key, str(f.label)])),
        },
        colors: {
          type: 'array',
          items: {
            type: 'object',
            description: 'Which colour, by its name or index in get_chart\'s colours, and the new one.',
            properties: { name: str('Its name.'), index: { type: 'integer', minimum: 0 }, color: str('Such as "#c0392b".') },
            required: ['color'],
          },
        },
      },
    },
  },
  {
    name: 'reshape_chart',
    description: 'Rebuild the open chart\'s data from the reader\'s table with a new recipe, keeping its type, look, caption and ID: '
      + '"top 5 only", "by month instead", "only 2024". Returns what it now holds.',
    schema: { type: 'object', properties: { recipe: RECIPE_SCHEMA, table: TABLE_ARG }, required: ['recipe'] },
  },
];

/**
 * Check an input against a tool's schema: types, required keys, enums, bounds,
 * and no keys the schema does not name. Returns '' or what is wrong. A number
 * or true/false passes where a string is asked for: a recipe reads every value
 * as text, and an edit's value is read by the control it sets.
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
  if (type === 'string' && !(typeof value === 'string' || Number.isFinite(value) || typeof value === 'boolean')) return `${at} should be text.`;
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

/**
 * Which charts to suggest for a table, with the reason and the columns each
 * reads. One answer for the model's overview and the chips the reader sees,
 * so the two cannot disagree. `table` is the projection a chart reads (or
 * absent where it reads the whole table): the page hands it over, the model
 * never sees it.
 */
export function suggestFor(t, question = '', limit = 6) {
  const prof = profileTable(t);
  const rank = rankCharts(t);
  const readable = new Map([...rank.fits, ...rank.partial].map((e) => [e.def.id, e]));
  const picked = recommendCharts(prof, new Set(readable.keys()), limit, { intent: question });
  const suggestions = picked.suggestions.map((s) => {
    const e = readable.get(s.id);
    return {
      chart: s.id, title: s.def.title, why: s.why, watch: s.caution || '',
      ...(e && e.using ? { reads: e.using.map((i) => t.headers[i]) } : {}),
      ...(e && e.table ? { table: e.table } : {}),
    };
  });
  return { prof, readable, suggestions };
}

/** The table, described for the model: small enough for a free plan's limit. */
export function tableOverview(ctx) {
  const t = ctx.table;
  const { prof, readable, suggestions } = suggestFor(t, ctx.question || '');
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
    suggestions: suggestions.map(({ table, ...s }) => s),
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

/**
 * A column's values and how many rows hold each, the most first, as written:
 * a categorize step matches them, so they are never cut short the way a cell
 * in a sample is.
 */
export function listValues(ctx, { column, offset = 0 }) {
  const c = colIndex(ctx.table.headers, column);
  const counts = new Map();
  for (const r of ctx.table.rows) {
    const v = String(r[c] ?? '').trim();
    if (v) counts.set(v, (counts.get(v) || 0) + 1);
  }
  const all = [...counts].sort((a, b) => b[1] - a[1]);
  const values = all.slice(offset, offset + MAX_CATEGORIZED).map(([value, rows]) => ({ value, rows }));
  const next = offset + values.length;
  return {
    column: ctx.table.headers[c],
    distinct: all.length,
    offset,
    values,
    ...(next < all.length ? { more: `${all.length - next} more: list_values from ${next}.` } : {}),
  };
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
 *
 * With `base`, the recipe rebuilds that spec's data instead: its look and
 * caption stay, and only the axis bounds are refitted to the new numbers.
 */
export function buildChart(table, { chart, title, subtitle, recipe = {} }, base = null) {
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
  // A blank or a word in a column of numbers would be drawn as 0, and nobody here
  // can fix the cell. So the chart is matched with those cells blank, and a row
  // holding one in a column the chart reads is left out, which the steps say.
  const numeric = new Set(numericColumns(body));
  const unread = (r, c) => numeric.has(c) && !Number.isFinite(toNumber(r[c]));
  const probe = { ...body, rows: body.rows.map((r) => r.map((v, c) => (unread(r, c) ? '' : v))) };
  const rank = rankCharts(probe);
  const entry = [...rank.fits, ...rank.partial].find((e) => e.def.id === def.id);
  if (!entry) {
    const miss = rank.misses.find((e) => e.def.id === def.id);
    throw new RecipeError(`"${def.id}" cannot read that table (columns ${body.headers.join(', ')}): `
      + `${(miss && miss.message) || 'the shape does not match'}`);
  }
  let read = entry.table || probe;
  let split = whole;
  const steps = [...made.steps];
  const cols = entry.counted ? [] : entry.using || body.headers.map((_, c) => c);
  const keep = body.rows.map((r) => !cols.some((c) => unread(r, c)));
  if (keep.includes(false) && read.rows.length === keep.length) {
    const bad = cols.filter((c) => body.rows.some((r) => unread(r, c)));
    const names = bad.map((c) => `"${body.headers[c]}"`).join(' or ');
    if (!keep.includes(true)) throw new RecipeError(`Every row has a blank or a word in ${names}, so there is no number to draw.`);
    const seen = [...new Set(body.rows.flatMap((r) => bad.filter((c) => unread(r, c))
      .map((c) => (String(r[c] ?? '').trim() ? JSON.stringify(String(r[c]).trim()) : 'blank'))))];
    read = { ...read, rows: read.rows.filter((_, i) => keep[i]) };
    split = { ...whole, rows: whole.rows.filter((_, i) => keep[i]) };
    steps.push(`Left out ${keep.filter((k) => !k).length} of ${keep.length} rows where ${names} is not a number `
      + `(${seen.slice(0, 3).join(', ')}${seen.length > 3 ? ', …' : ''}), rather than draw them as 0.`);
  }
  const spec = base ? JSON.parse(JSON.stringify(base)) : newSpec(def);
  // A split is part of the data a recipe decides; one the new recipe does not ask for goes.
  if (base) delete spec.facet;
  const res = by < 0 ? applyData(def, spec, read) : facetByColumn(def, spec, withSplit(read, split, by), 0);
  if (!res.ok) throw new RecipeError(`"${def.id}" could not read it: ${res.message}`);
  const h = typeof def.toText === 'function' ? { spec, ...parseTable(def.toText(spec), true) } : null;
  const adjusted = h ? fitToData(def, h, read, { boundsOnly: !!base }).changed : [];
  // One value everywhere draws marks of one size, which compare nothing. A tree
  // still shows what holds what, so it is left alone.
  const held = h ? h.rows.flatMap((r) => r.slice(1)).map(toNumber).filter(Number.isFinite) : [];
  if (h && h.rows.length > 1 && held.length > 1 && held.every((v) => v === held[0])
    && expectedFormat(def).shape !== 'tree') {
    steps.push(`Every value on the chart is ${held[0]}, so every mark is the same size and it compares nothing. `
      + 'Count or total by a column whose values repeat.');
  }
  if (!base) {
    spec.caption = { ...(spec.caption || {}), title: String(title || ''), subtitle: String(subtitle || '') };
    tidyCaption(spec);
  }
  return {
    def, spec,
    steps,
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

/* ── changing a chart ─────────────────────────────────────────────────── */

const settingsOf = (def) => (def.controls || []).filter((c) => c.key && SETTINGS.has(c.type));
const clone = (o) => JSON.parse(JSON.stringify(o));
/** A value as the reader sees it in the sidebar: an option by its label. */
const shown = (c, v) => {
  const o = c && c.options && c.options.find((x) => x.value === v);
  return o ? o.label : JSON.stringify(v ?? '');
};

/** The value a control will take, or a RecipeError saying what it takes. */
function settingValue(c, value) {
  const name = `${c.label} ("${c.key}")`;
  if (c.type === 'seg' || c.type === 'select') {
    const o = c.options.find((x) => x.value === value || String(x.value) === String(value));
    if (!o) throw new RecipeError(`${name} is one of: ${c.options.map((x) => JSON.stringify(x.value)).join(', ')}.`);
    return o.value;
  }
  if (c.type === 'slider') {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (!Number.isFinite(n) || n < c.min || n > c.max) throw new RecipeError(`${name} is a number from ${c.min} to ${c.max}.`);
    return n;
  }
  if (c.type === 'toggle') {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    throw new RecipeError(`${name} is true or false.`);
  }
  if (c.type === 'color') {
    if (!HEX.test(String(value))) throw new RecipeError(`${name} is a colour such as "#c0392b".`);
    return hex(value);
  }
  const text = String(value);
  if (text.length > MAX_TEXT) throw new RecipeError(`${name} is at most ${MAX_TEXT} characters.`);
  return text;
}

/** Why a key the chart has a control for is not one update_chart sets. */
function notASetting(c) {
  if (c.type === 'caption') return `"${c.key}" is the caption: write it with "caption".`;
  if (c.type === 'colors') return `"${c.key}" holds the colours: change them with "colors".`;
  if (['labels', 'series', 'values'].includes(c.type)) return `"${c.key}" is the chart's data, which comes from the table: use reshape_chart.`;
  return `"${c.key}" (${c.label}) cannot be changed from here; the reader can change it in the studio.`;
}

/** The open chart, described for the model: what get_chart returns. */
export function describeChart({ id, def, spec }) {
  const pal = paletteOf(def, spec);
  const held = def.data && typeof def.toText === 'function' ? parseTable(def.toText(spec), true) : null;
  return {
    id,
    chart: def.id,
    type: def.title,
    caption: spec.caption || {},
    settings: settingsOf(def).map((c) => ({
      key: c.key,
      label: c.label,
      value: getPath(spec, c.key) ?? null,
      ...(c.options ? { options: c.options.map((o) => o.value) } : {}),
      ...(c.type === 'slider' ? { min: c.min, max: c.max } : {}),
    })),
    ...(pal ? { colors: pal.colors.map((color, index) => ({ index, ...(pal.names[index] ? { name: pal.names[index] } : {}), color })) } : {}),
    ...(held ? { holds: { columns: held.headers, rows: held.rows.length, first: held.rows.slice(0, 3).map((r) => r.map(cell)) } } : {}),
  };
}

/**
 * An edit to the open chart, checked against its own controls. Returns the
 * edited copy and what changed, in the sidebar's words; throws RecipeError
 * at the first thing wrong, having changed nothing.
 */
export function editChart({ def, spec }, { set = [], caption, colors = [] }) {
  const next = clone(spec);
  const changes = [];
  const settings = new Map(settingsOf(def).map((c) => [c.key, c]));
  const controls = new Map((def.controls || []).filter((c) => c.key).map((c) => [c.key, c]));
  for (const { key, value } of set) {
    const c = settings.get(key);
    if (!c) throw new RecipeError(controls.has(key) ? notASetting(controls.get(key)) : `This chart has no setting "${key}". get_chart lists them.`);
    const v = settingValue(c, value);
    const was = getPath(next, key);
    if (JSON.stringify(was) === JSON.stringify(v)) continue;
    setPath(next, key, v);
    changes.push(`${c.label}: ${shown(c, was)} → ${shown(c, v)}`);
  }
  if (caption) {
    const was = next.caption || {};
    next.caption = { ...was, ...Object.fromEntries(Object.entries(caption).map(([k, v]) => [k, String(v)])) };
    tidyCaption(next);
    const now = next.caption || {};
    for (const f of CAPTION_FIELDS) {
      if ((was[f.key] || '') !== (now[f.key] || '')) changes.push(`${f.label}: ${JSON.stringify(was[f.key] || '')} → ${JSON.stringify(now[f.key] || '')}`);
    }
  }
  if (colors.length) {
    const pal = paletteOf(def, next);
    if (!pal) throw new RecipeError('This chart has no colours to change.');
    for (const { name, index, color } of colors) {
      if (name == null && index == null) throw new RecipeError('Say which colour by its "name" or "index" from get_chart.');
      const i = name != null ? pal.names.findIndex((n) => n.toLowerCase() === String(name).toLowerCase()) : index;
      if (!(i >= 0 && i < pal.colors.length)) {
        throw new RecipeError(`There is no colour ${name != null ? `named "${name}"` : `at index ${index}`}. `
          + `The colours are: ${pal.colors.map((_, j) => pal.names[j] || j).join(', ')}.`);
      }
      if (!HEX.test(color)) throw new RecipeError(`"${color}" is not a colour; write one such as "#c0392b".`);
      const was = pal.colors[i];
      if (hex(was) === hex(color)) continue;
      pal.set(i, hex(color));
      changes.push(`Colour of ${pal.names[i] || `#${i + 1}`}: ${was} → ${hex(color)}`);
    }
  }
  return { spec: next, changes };
}

/**
 * The table a call works on. `ctx.tables` is every table the reader attached,
 * `[{ name, table }]`; a context with one `table` is the same with one entry.
 * One table needs no name. Several do, or the call fails naming them; `"all"`
 * stacks them by heading with a `File` column first, which is how files that
 * share columns (January, February) become one table.
 *
 * @returns {{name: string, table: object}|{error: string, several?: object[]}}
 */
export function pickTable(ctx, name) {
  const list = ctx.tables && ctx.tables.length ? ctx.tables
    : ctx.table ? [{ name: ctx.source || 'the table', table: ctx.table }] : [];
  if (!list.length) return { error: 'There is no table yet. Ask the reader to attach a file, paste a table or give a link to one.' };
  const names = list.map((t) => `"${t.name}"`).join(', ');
  if (name == null || String(name).trim() === '') {
    if (list.length === 1) return list[0];
    return { error: `There are ${list.length} tables: ${names}. Name one in "table", or "all" to stack the ones that share columns.`, several: list };
  }
  const want = String(name).trim().toLowerCase();
  if (want === 'all') {
    if (list.length === 1) return list[0];
    const table = stackTables(list.map((t) => ({ name: t.name, headers: t.table.headers, rows: t.table.rows })), 'File');
    return { name: `all ${list.length} tables, stacked`, table };
  }
  return list.find((t) => t.name.toLowerCase() === want) || { error: `There is no table "${name}". The tables are ${names}.` };
}

/** Several tables at a glance, for an overview asked for without naming one. */
function tablesAtAGlance(list) {
  const shared = list[0].table.headers.filter((h) => list.every((t) => t.table.headers.includes(h)));
  return {
    tables: list.map((t) => ({ name: t.name, rows: t.table.rows.length, columns: t.table.headers })),
    shared,
    note: 'Call table_overview with "table" for one of them, or "all" to stack the ones that share columns.',
  };
}

/**
 * Run one tool call. Returns `{ content, isError }` for the model, plus the
 * chart for the panel when one was made, and `edited` when one was changed.
 * Never throws: a broken call is something to tell the model, so it can try again.
 *
 * @param {{name: string, input: object|null, invalid?: string}} call
 * @param {{table?: object, source?: string, question?: string,
 *   keep?: (made) => ({id?: string}|null),
 *   chart?: () => ({id: string, def: object, spec: object}|null),
 *   charts?: () => object[],
 *   open?: (id: string) => ({ok: boolean, message?: string}),
 *   apply?: (spec: object) => unknown}} ctx
 */
export function runTool(call, ctx) {
  const tool = TOOLS.find((t) => t.name === call.name);
  const fail = (text) => ({ content: text, isError: true });
  const ok = (out, extra = {}) => ({ content: JSON.stringify(out), isError: false, ...extra });
  if (!tool) return fail(`There is no tool "${call.name}". The tools are: ${TOOLS.map((t) => t.name).join(', ')}.`);
  if (call.input == null) return fail(`The input for ${call.name} was not valid JSON. Send it again as one JSON object.`);
  const why = validateInput(tool.schema, call.input);
  if (why) return fail(why);
  const tabled = ['table_overview', 'read_rows', 'list_values', 'create_chart', 'reshape_chart'].includes(call.name);
  if (tabled) {
    const pick = pickTable(ctx, call.input.table);
    if (pick.several && call.name === 'table_overview') return ok(tablesAtAGlance(pick.several));
    if (pick.error) return fail(pick.error);
    ctx = { ...ctx, table: pick.table, source: pick.name };
    const { table, ...rest } = call.input;
    call = { ...call, input: rest };
  }
  const open = ctx.chart ? ctx.chart() : null;
  if (['get_chart', 'update_chart', 'reshape_chart'].includes(call.name) && !open) return fail('No chart is open. open_chart opens one by its ID.');
  try {
    if (call.name === 'table_overview') return ok(tableOverview(ctx));
    if (call.name === 'read_rows') return ok(readRows(ctx, call.input));
    if (call.name === 'list_values') return ok(listValues(ctx, call.input));
    if (call.name === 'list_my_charts') {
      const list = (ctx.charts ? ctx.charts() : []).map((r) => ({ id: r.id, name: r.name, chart: r.chart, ...(r.draft ? { draft: true } : {}) }));
      return ok(list.length ? { open: open && open.id, charts: list } : { charts: [], note: 'Nothing is kept on this browser yet.' });
    }
    if (call.name === 'open_chart') {
      // The open chart has an ID, and the prompt names it, before its first edit keeps it in My charts.
      if (open && String(call.input.id).trim() === open.id) {
        return ok({ ok: true, id: open.id, name: (open.spec.caption && open.spec.caption.title) || open.def.title, chart: open.def.id, note: 'It is already open.' });
      }
      const r = ctx.open ? ctx.open(call.input.id) : { ok: false, message: 'Charts cannot be opened from here.' };
      return r.ok ? ok(r) : fail(r.message);
    }
    if (call.name === 'get_chart') return ok(describeChart(open));
    if (call.name === 'update_chart') {
      const e = editChart(open, call.input);
      if (!e.changes.length) return ok({ ok: true, id: open.id, changed: [], note: 'Nothing changed: the chart already has those settings.' });
      const undo = ctx.apply ? ctx.apply(e.spec) : null;
      return ok({ ok: true, id: open.id, changed: e.changes }, { edited: { id: open.id, changes: e.changes, undo } });
    }
    if (call.name === 'reshape_chart') {
      const made = buildChart(ctx.table, { chart: open.def.id, recipe: call.input.recipe }, open.spec);
      const undo = ctx.apply ? ctx.apply(made.spec) : null;
      return ok({
        ok: true, id: open.id, steps: made.steps, reads: made.reads, holds: made.holds,
        ...(made.message ? { note: made.message } : {}),
        ...(made.adjusted.length ? { adjusted: made.adjusted } : {}),
      }, { edited: { id: open.id, changes: made.adjusted, undo } });
    }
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
