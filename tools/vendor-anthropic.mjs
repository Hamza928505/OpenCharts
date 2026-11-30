// Bundle the pinned Anthropic SDK and its dependencies into one browser module,
// lib/anthropic-sdk.mjs, and keep their licences beside it. Run once per version
// bump; the site itself still has no build step.
//
//   node tools/vendor-anthropic.mjs
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STUDIO_CODE } from '../js/studio/cdn.js';

const ESBUILD = '0.28.1';
const sdk = STUDIO_CODE.anthropicSdk;
const root = new URL('../', import.meta.url);
const dir = await mkdtemp(join(tmpdir(), 'oc-anthropic-'));
try {
  execFileSync('npm', ['install', '--prefix', dir, '--ignore-scripts', '--no-audit', '--no-fund',
    `@anthropic-ai/sdk@${sdk.version}`, `esbuild@${ESBUILD}`], { stdio: 'inherit', shell: process.platform === 'win32' });
  const esbuild = createRequire(join(dir, 'package.json'))('esbuild');
  const out = new URL(sdk.local, root);
  const result = await esbuild.build({
    stdin: { contents: "export * from '@anthropic-ai/sdk'; export { default } from '@anthropic-ai/sdk';", resolveDir: dir },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    minify: true,
    metafile: true,
    legalComments: 'eof',
    banner: { js: `/* @anthropic-ai/sdk ${sdk.version} (Apache-2.0) with its dependencies, bundled by tools/vendor-anthropic.mjs. Licences: lib/licenses/anthropic-sdk-*. */` },
    outfile: out.pathname.replace(/^\/([A-Za-z]:)/, '$1'),
  });
  // Its service process holds the binary open, and Windows will not delete it while it runs.
  esbuild.stop();
  // Every package that ended up in the bundle owes its licence a copy here.
  const packages = new Set(Object.keys(result.metafile.inputs)
    .map((p) => (p.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/) || [])[1]).filter(Boolean));
  for (const name of packages) {
    const target = new URL(`lib/licenses/anthropic-sdk-${name.replace(/^@/, '').replace('/', '-')}-LICENSE`, root);
    const pkgDir = join(dir, 'node_modules', name);
    const text = ['LICENSE', 'LICENSE.md', 'LICENSE.txt'].map((f) => join(pkgDir, f)).find((f) => existsSync(f));
    if (text) await copyFile(text, target);
    else {
      // Some packages declare a licence and ship no text of it; say what they declare.
      const pkg = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'));
      const repo = typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository && pkg.repository.url) || pkg.homepage || '';
      await writeFile(target, `${name} ${pkg.version}\nLicence: ${pkg.license}, as declared in its package.json.\n`
        + `The package ships no licence text. Source: ${repo}\n`);
    }
    console.log(target.pathname.split('/lib/')[1]);
  }
  console.log(`${sdk.local}: bundled ${[...packages].join(', ')}`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
