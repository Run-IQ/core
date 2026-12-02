import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';

// MR2: a value thrown by foreign code (a callback of the caller, a method of a plugin) may be a
// rejected native promise, thrown as it is. Every catch that can receive one handles it first, by
// its internal slot through the captured `then`, every layer to the stated bound, before anything
// else, so that the host process never sees an unhandled rejection.

/** Every `catch` of `src`, with the line that follows it. */
function catchSites(): Array<{ where: string; next: string }> {
  const sites: Array<{ where: string; next: string }> = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.ts')) {
        const lines = readFileSync(path, 'utf8').split('\n');
        lines.forEach((line, index) => {
          const code = line.trim();
          if (code.startsWith('*') || code.startsWith('//')) return;
          if (/\bcatch\s*(\(\w+\))?\s*\{/.test(code)) {
            // The first statement of the block: comments are skipped.
            let next = index + 1;
            while ((lines[next]?.trim() ?? '').startsWith('//')) next += 1;
            sites.push({
              where: `${path.slice(process.cwd().length + 1)}:${index + 1}`,
              next: lines[next]?.trim() ?? '',
            });
          }
        });
      }
    }
  };
  walk(join(process.cwd(), 'src'));
  return sites;
}

describe('MR2: every catch handles a thrown rejected promise first', () => {
  it('each catch in src has a binding and calls handleThrown on it first (an enumeration)', () => {
    const sites = catchSites();
    expect(sites.length).toBeGreaterThan(60);
    const missing = sites.filter(
      ({ where, next }) =>
        where !== 'src/engine/OutputCombiner.ts:252' && !/^handleThrown\(\w+\);$/.test(next),
    );
    expect(missing).toEqual([]);
  });
});

describe('MR2: a rejected promise thrown synchronously by each role, in a child process', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mr2-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('exit code 0 and empty stderr, and the named error of each role', () => {
    const bundle = join(dir, 'core.mjs');
    buildSync({
      entryPoints: [join(process.cwd(), 'src/index.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: bundle,
      logLevel: 'silent',
    });
    const script = join(dir, 'run.mjs');
    writeFileSync(
      script,
      `import { PPEEngine, computeRuleChecksum } from './core.mjs';
// Three layers: a promise rejected with a promise rejected with a promise rejected with an error.
const nested = () => Promise.reject(Promise.reject(Promise.reject(new Error('x'))));
// A plugin's own subclass, rejected with a plain rejected promise: the plugin side follows it.
class Sub extends Promise {}
const throwSub = async () => { throw Sub.reject(Promise.reject(new Error('s'))); };
const boom = () => { throw nested(); };
const model = (extra = {}) => ({ name: 'tax', version: '1.0.0', validateParams: () => ({ valid: true }), calculate: () => 1, ...extra });
const seal = (base) => ({ ...base, checksum: computeRuleChecksum(base) });
const base = { id: 'tax', version: 1, model: 'tax', params: {}, priority: 1, effectiveFrom: '2024-01-01T00:00:00.000Z', effectiveUntil: null, tags: [] };
const rule = seal(base);
const conditioned = seal({ ...base, condition: { dsl: 'd', value: true } });
const host = (m = model(), extra = {}) => ({ name: 'host', version: '1.0.0', onInit: (c) => c.modelRegistry.register(m), ...extra });
const dsl = (extra = {}) => ({ dsl: 'd', version: '1.0.0', evaluate: () => true, ...extra });
const input = (n) => ({ requestId: 'r' + n, data: {}, meta: { tenantId: 't', effectiveDate: '2025-01-01' } });
const ok = async () => false;
const failing = async () => { throw new Error('disk'); };
const cases = [
  ['adapter exists', { snapshot: { exists: boom, save: async () => 'id' } }],
  ['adapter save, strict', { strict: true, snapshot: { exists: ok, save: boom } }],
  ['adapter save, lenient', { snapshot: { exists: ok, save: boom }, onSnapshotError: () => undefined }],
  ['inputSeed.derive', { inputSeed: { derive: boom } }],
  ['onSnapshotError', { snapshot: { exists: ok, save: failing }, onSnapshotError: boom }],
  ['onInit', { plugins: [host(model(), { onInit: boom })] }],
  ['beforeEvaluate', { plugins: [host(model(), { beforeEvaluate: boom })] }],
  ['beforeEvaluate, a subclass layer', { plugins: [host(model(), { beforeEvaluate: throwSub })] }],
  ['afterEvaluate', { plugins: [host(model(), { afterEvaluate: boom })] }],
  ['onError', { plugins: [host(model(), { beforeEvaluate: () => { throw new Error('first'); }, onError: boom })] }],
  ['calculate', { plugins: [host(model({ calculate: boom }))] }],
  ['validateParams', { plugins: [host(model({ validateParams: boom }))] }],
  ['listVariables', { plugins: [host(model({ listVariables: boom }))] }],
  ['DSL evaluate', { dsls: [dsl({ evaluate: boom })], rules: [conditioned] }],
  ['DSL listVariables', { dsls: [dsl({ listVariables: boom })], rules: [conditioned] }],
  ['a model getter, at registration', { plugins: [host(Object.defineProperty(model(), 'version', { get: boom, enumerable: true }))] }],
];
let n = 0;
const outcomes = [];
for (const [label, { rules = [rule], ...options }] of cases) {
  let outcome;
  try {
    const engine = new PPEEngine({ plugins: [host()], dsls: [], strict: false, ...options });
    const result = await engine.evaluate(rules, input(n++));
    outcome = 'resolved' + (result.skippedRules.length > 0 ? ' ' + result.skippedRules[0].reason : '') + (result.pendingRules.length > 0 ? ' pending ' + result.pendingRules[0].reason + ' ' + result.pendingRules[0].detail.split(':')[0] : '');
  } catch (e) { outcome = e.name; }
  outcomes.push([label, outcome]);
}
await new Promise((r) => setTimeout(r, 100));
console.log(JSON.stringify(outcomes));
`,
    );
    const run = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual([
      ['adapter exists', 'SnapshotFailureError'],
      ['adapter save, strict', 'SnapshotFailureError'],
      ['adapter save, lenient', 'resolved'],
      ['inputSeed.derive', 'CallbackError'],
      ['onSnapshotError', 'CallbackError'],
      ['onInit', 'PluginHookError'],
      ['beforeEvaluate', 'PluginHookError'],
      ['beforeEvaluate, a subclass layer', 'PluginHookError'],
      ['afterEvaluate', 'PluginHookError'],
      ['onError', 'PluginHookError'],
      ['calculate', 'UnexpectedEngineError'],
      ['validateParams', 'UnexpectedEngineError'],
      ['listVariables', 'resolved'],
      ['DSL evaluate', 'resolved pending ERROR DSL_ERROR'],
      ['DSL listVariables', 'resolved'],
      ['a model getter, at registration', 'PluginHookError'],
    ]);
  });
});
