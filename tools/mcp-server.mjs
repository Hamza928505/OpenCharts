#!/usr/bin/env node
/**
 * mcp-server.mjs — the choose-chart skill, as three MCP tools.
 *
 *   profile_table     what is in a table: types, roles, units, places, problems
 *   recommend_charts  which charts read it, why, what to watch for, and the
 *                     aggregated views with the recipe that draws each
 *   build_chart       run a recipe on the table, check what the chart now holds,
 *                     and return a studio link (and optionally a one-file page)
 *
 * It decides nothing and holds no copy of the logic: each call runs
 * `.claude/skills/choose-chart/choose.mjs --json`, the same code the skill's
 * prose output comes from, so the three tools and the page cannot disagree.
 * What it adds is what a shell cannot give an assistant: arguments that are
 * typed instead of quoted (a recipe is an object, not a string to escape through
 * two shells), a table passed as text, and a refusal to read outside the folder
 * it was started in.
 *
 * This is not the AI-chat bridge that was removed from the site. It talks to no
 * page, makes no request and needs no account; it is for a coding assistant
 * working on a file. It speaks MCP's stdio transport (newline-delimited
 * JSON-RPC 2.0) directly, so it adds no dependency.
 *
 *   claude mcp add opencharts -- node tools/mcp-server.mjs
 *
 * Files are read, and pages written, only inside the starting folder, or inside
 * OPENCHARTS_MCP_ROOT when that is set.
 */
import { spawn } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { basename, dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = realpathSync(resolve(process.env.OPENCHARTS_MCP_ROOT || process.cwd()));
const CHOOSE = fileURLToPath(new URL('../.claude/skills/choose-chart/choose.mjs', import.meta.url));
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_ROWS = 50000;
const CALL_TIMEOUT_MS = Number(process.env.OPENCHARTS_MCP_TIMEOUT_MS) || 30000;
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

class ToolError extends Error {}
const bad = (message) => { throw new ToolError(message); };

/** A path the caller named, resolved, and refused unless it is inside ROOT. */
function inside(p, { mustExist }) {
  const full = resolve(ROOT, String(p));
  const preRel = relative(ROOT, full);
  if (preRel === '' || preRel.startsWith('..') || isAbsolute(preRel)) bad(`${p} is outside the folder this server was started in (${ROOT}).`);
  // A file that does not exist yet is judged by the folder it would be in.
  const real = mustExist ? realpathSync(full) : resolve(realpathSync(dirname(full)), basename(full));
  const rel = relative(ROOT, real);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) bad(`${p} is outside the folder this server was started in (${ROOT}).`);
  return real;
}

const TABLE_PROPERTIES = {
  path: { type: 'string', description: 'A CSV, TSV or JSON file inside the working folder. Prefer this to text for anything large.' },
  text: { type: 'string', description: 'The table itself, when there is no file.' },
};
const READING_PROPERTIES = {
  skip: { type: 'integer', minimum: 0, description: 'Lines of notes above the data to drop before reading.' },
  header: { type: 'boolean', description: 'Whether the first row is the header. Leave out to let it be guessed; table.header.guessed says which happened.' },
  swap: { type: 'boolean', description: 'Turn the table rows-for-columns first.' },
};

const TOOLS = [
  {
    name: 'profile_table',
    description: 'Describe a table without choosing a chart: each column\'s type and role (measure, dimension, time, identifier, label, ordinal), units, places, and the problems found in it.',
    inputSchema: { type: 'object', properties: { ...TABLE_PROPERTIES, ...READING_PROPERTIES }, additionalProperties: false },
  },
  {
    name: 'recommend_charts',
    description: 'Which of the library\'s charts can read this table and are worth drawing, each with the reason in the table\'s own column names, what that chart can mislead about, and verify.clean. Also the aggregated views (with measure-bearing views ahead of row counts) and the recipe that draws each. Do not hand back the initial link when verify.clean is false; call build_chart with a recipe or columns first. Called with no path or text, lists every chart in the registry and the columns it reads.',
    inputSchema: {
      type: 'object',
      properties: {
        ...TABLE_PROPERTIES,
        ...READING_PROPERTIES,
        question: { type: 'string', description: 'What the reader wants to know, in their words ("which region is highest", "any outliers"). Reorders the suggestions; `intent` says how it was read.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'build_chart',
    description: 'Run a recipe on the table and report what the chart will hold. Check verify (ok, clean) and warnings before showing the link: they name blank cells drawn as zero, dates that double back, groups that are really numbers, or columns missing from the chart (pass recipe.columns to pick them). rendered is always null: drawing is not checked here. Called with {"recipe": {"chart": "<id>"}} and no table, describes the columns that chart reads and returns its example link.',
    inputSchema: {
      type: 'object',
      properties: {
        ...TABLE_PROPERTIES,
        recipe: {
          type: 'object',
          description: 'What to draw and how to get the table there. {"chart": "line-multi", "steps": [{"pivot": "source", "rows": "year", "value": "net_generation"}]}. Keys: chart (required), skip, header, swap, columns, steps (filter, group, bin, sort, limit, transpose, pivot, split, merge, categorize), roles {group, value}, facet. {"merge": "skill"} gives values that differ only in capitals or spaces one spelling. {"categorize": "city", "into": "region", "groups": [{"name": "North", "values": ["Irbid"]}]} writes the group of each row into a new column, to group or count by next; every value must be in exactly one group, and a measure is refused (bin it). Say the categories are yours.',
          properties: { chart: { type: 'string' } },
          required: ['chart'],
        },
        page: { type: 'string', description: 'A .html file to write inside the working folder: the chart and its data as one page that opens from disk.' },
      },
      required: ['recipe'],
      additionalProperties: false,
    },
  },
];

/** Whether the caller gave a table (either a file path or non-empty text). */
const hasTable = (input) => input.path != null || (typeof input.text === 'string' && input.text.trim().length > 0);

/** Run choose.mjs --json asynchronously and return what it said, or throw what it complained of. */
async function choose(args, input, text, { allowNoTable = false } = {}) {
  const source = input.path != null ? inside(input.path, { mustExist: true }) : null;
  const tableArg = [];
  if (source) {
    const st = statSync(source);
    if (!st.isFile()) bad(`${input.path} is not a file.`);
    if (st.size > MAX_BYTES) bad(`${input.path} is over ${MAX_BYTES / 1024 / 1024} MB; filter or aggregate it first.`);
    tableArg.push(source);
  } else if (typeof input.text === 'string' && input.text.trim()) {
    if (Buffer.byteLength(input.text) > MAX_BYTES) {
      bad('That table is too large to pass as text; save it to a file and give path.');
    }
    let lines = 0;
    for (let i = 0; i < input.text.length; i++) {
      if (input.text.charCodeAt(i) === 10 && ++lines > MAX_ROWS) {
        bad(`That table has over ${MAX_ROWS.toLocaleString('en-US')} rows; filter or aggregate it first.`);
      }
    }
    tableArg.push('-');
  } else if (!allowNoTable) {
    bad('Give a table: path (a file in the working folder) or text.');
  }
  const run = await new Promise((resolveRun) => {
    const child = spawn(process.execPath, [CHOOSE, '--json', ...args, ...tableArg], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, CALL_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { if (stderr.length < 4096) stderr += chunk; });
    child.stdin.on('error', () => {});
    if (tableArg[0] === '-' && text != null) child.stdin.end(text, 'utf8');
    else child.stdin.end();
    child.on('error', (error) => {
      clearTimeout(timer);
      resolveRun({ stdout, stderr, error, timedOut });
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolveRun({ stdout, stderr, timedOut });
    });
  });
  if (run.timedOut) bad(`The chooser timed out after ${CALL_TIMEOUT_MS / 1000}s.`);
  let result;
  try { result = JSON.parse(run.stdout); } catch { bad(`The chooser did not answer: ${(run.stderr || run.error?.message || 'no output').slice(0, 300)}`); }
  if (result.error) bad(result.error);
  delete result.text;
  return result;
}

/** The reading options as the chooser's own flags. */
function reading(input) {
  const out = [];
  if (input.skip != null) {
    if (!Number.isInteger(input.skip) || input.skip < 0) bad('skip is a number of lines, such as 2.');
    out.push('--skip', String(input.skip));
  }
  if (input.header === true) out.push('--header');
  if (input.header === false) out.push('--no-header');
  if (input.swap === true) out.push('--swap');
  return out;
}

const HANDLERS = {
  async profile_table(input) {
    const r = await choose(reading(input), input, input.text);
    return { table: r.table, notes: r.notes };
  },
  async recommend_charts(input) {
    if (!hasTable(input)) return choose(['--list'], input, undefined, { allowNoTable: true });
    const question = input.question == null ? [] : ['--question', String(input.question)];
    return choose([...reading(input), ...question], input, input.text);
  },
  async build_chart(input) {
    const recipe = input.recipe;
    if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe) || !recipe.chart) {
      bad('recipe is an object with at least a chart, such as {"chart": "line-basic"}.');
    }
    const page = input.page == null ? [] : ['--html', (() => {
      if (extname(String(input.page)).toLowerCase() !== '.html') bad('page is a .html file name.');
      return inside(input.page, { mustExist: false });
    })()];
    return choose(['--recipe', JSON.stringify(recipe), ...page], input, input.text, { allowNoTable: !page.length });
  },
};

async function call(name, args) {
  const handler = HANDLERS[name];
  if (!handler) return null;
  const tool = TOOLS.find((t) => t.name === name);
  try {
    if (args != null && (typeof args !== 'object' || Array.isArray(args))) {
      bad('Tool arguments must be an object.');
    }
    const input = args || {};
    const allowed = new Set(Object.keys(tool.inputSchema.properties));
    for (const k of Object.keys(input)) {
      if (!allowed.has(k)) bad(`${name} has no "${k}" argument; it takes ${[...allowed].join(', ')}.`);
    }
    return { content: [{ type: 'text', text: JSON.stringify(await handler(input), null, 2) }] };
  } catch (e) {
    if (e instanceof ToolError || e.code === 'ENOENT') {
      return { isError: true, content: [{ type: 'text', text: e instanceof ToolError ? e.message : `No such file: ${args?.path}` }] };
    }
    throw e;
  }
}

async function handle(message) {
  const { id, method, params } = message;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, text) => ({ jsonrpc: '2.0', id, error: { code, message: text } });
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'opencharts', version: VERSION },
      });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const result = await call(params?.name, params?.arguments);
      return result ? reply(result) : fail(-32602, `Unknown tool: ${params?.name}`);
    }
    default:
      // A notification has no id and gets no answer.
      return id === undefined ? null : fail(-32601, `Method not found: ${method}`);
  }
}

function main() {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    Promise.resolve().then(() => handle(message)).then(
      (response) => {
        if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
      },
      (e) => {
        const response = { jsonrpc: '2.0', id: message.id ?? null, error: { code: -32603, message: String(e.message || e) } };
        process.stdout.write(`${JSON.stringify(response)}\n`);
      },
    );
  });
}

main();
