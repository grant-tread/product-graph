import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp-dir.ts';
import { runBench, renderBenchText } from '../src/bench/run.ts';
import { ARM_IDS, TASK_FAMILIES } from '../src/bench/types.ts';

const ROOT = new URL('..', import.meta.url).pathname;
const CLI = join(ROOT, 'src/cli.ts');
const bench = (args: string[], cwd?: string) => spawnSync('node', [CLI, 'bench', ...args], { encoding: 'utf8', timeout: 60000, cwd });
// stderr may also carry Node's SQLite ExperimentalWarning lines.
const errorLine = (r: ReturnType<typeof bench>): string => r.stderr.split('\n').find((l) => l.startsWith('error:')) ?? '';
const run = runBench();

test('text output: header, one row per arm, per-family lines, exit 0', () => {
  const r = bench([]);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n');
  assert.equal(lines[0], 'arm  tasks  correct  accuracy  median_tokens  total_tokens');
  ARM_IDS.forEach((id, i) => assert.match(lines[1 + i]!, new RegExp(`^${id}\\s+${run.tasks.length}\\s+\\d+\\s+\\d\\.\\d{3}\\s+\\d+\\s+\\d+$`)));
  assert.equal(lines[7], '');
  assert.equal(lines[8], 'accuracy by family');
  ARM_IDS.forEach((id, i) => assert.match(lines[9 + i]!, new RegExp(`^${id}  price \\S+  availability \\S+  gtin \\S+  compare \\S+$`)));
  assert.ok(r.stdout.endsWith('\n'));
  assert.equal(r.stdout, renderBenchText(run.rows));
});

test('json output is exactly {rows} pretty-printed; all six arms present', () => {
  const r = bench(['--format', 'json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, JSON.stringify({ rows: run.rows }, null, 2) + '\n');
  assert.deepEqual(JSON.parse(r.stdout).rows.map((x: { arm: string }) => x.arm), [...ARM_IDS]);
});

test('every arm has tasks equal to buildTasks length', () => {
  assert.ok(run.tasks.length > 0);
  for (const row of run.rows) assert.equal(row.tasks, run.tasks.length);
});

test('repeat runs are byte-identical, from any cwd', () => {
  const cwd = tempDir('pg-bench-');
  for (const args of [[], ['--format', 'json']]) {
    const a = bench(args);
    assert.equal(a.stdout, bench(args).stdout);
    assert.equal(a.stdout, bench(args, cwd).stdout);
  }
});

const priceResults = (arm: string, profile: string) => {
  const profileOf = new Map(run.pages.map((p) => [p.id, p.profile]));
  const out = run.results.filter((x) => x.arm === arm && x.family === 'price' && profileOf.get(x.taskId.slice('price:'.length)) === profile);
  assert.ok(out.length >= 3, `${arm} ${profile} price tasks`);
  return out;
};

test('on broken pages arm B is right on every price task; C and P are wrong on every one', () => {
  assert.ok(priceResults('B', 'broken').every((x) => x.correct));
  assert.ok(priceResults('C', 'broken').every((x) => !x.correct));
  assert.ok(priceResults('P', 'broken').every((x) => !x.correct));
});

test('arm C is right on every price task of jsonld pages', () => {
  assert.ok(priceResults('C', 'jsonld').every((x) => x.correct));
});

test('empty family prints "-" not NaN', () => {
  const row = { ...run.rows[0]!, families: { ...run.rows[0]!.families, gtin: { tasks: 0, correct: 0 } } };
  const text = renderBenchText([row]);
  assert.match(text, /gtin -  compare/);
  assert.ok(!text.includes('NaN'));
  assert.equal(TASK_FAMILIES.length, 4);
});

test('bad usage exits 2 with empty stdout', () => {
  for (const args of [['--format', 'xml'], ['extra'], ['--manifest', 'x'], ['--baseline', 'x'], ['--min-score', '5']]) {
    const r = bench(args);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '');
    assert.match(errorLine(r), /^error: .*(bench|--)/);
  }
  assert.match(errorLine(bench(['--format', 'xml'])), /--format must be text or json/);
});
