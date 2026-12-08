import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp-dir.ts';
import { readFileSync } from 'node:fs';
import { runBench, renderBenchText, benchOutput } from '../src/bench/run.ts';
import { ARM_IDS, TASK_FAMILIES } from '../src/bench/types.ts';
import { loadCatalog } from '../src/bench/corpus.ts';
import { buildTasks } from '../src/bench/truth.ts';

const ROOT = new URL('..', import.meta.url).pathname;
const CLI = join(ROOT, 'src/cli.ts');
const bench = (args: string[], cwd?: string) => spawnSync('node', [CLI, 'bench', ...args], { encoding: 'utf8', timeout: 60000, cwd });
// stderr may also carry Node's SQLite ExperimentalWarning lines.
const errorLine = (r: ReturnType<typeof bench>): string => r.stderr.split('\n').find((l) => l.startsWith('error:')) ?? '';
const run = runBench();

const r3 = (n: number): string => (Math.round(n * 1000) / 1000).toFixed(3);
const independentTasks = buildTasks(loadCatalog(JSON.parse(readFileSync(join(ROOT, 'bench/catalog.json'), 'utf8'))));
const COUNTS = { price: 30, availability: 30, gtin: 12, compare: 12 };

test('independent task counts per family and per arm', () => {
  assert.equal(independentTasks.length, 84);
  for (const f of TASK_FAMILIES) assert.equal(independentTasks.filter((t) => t.family === f).length, COUNTS[f]);
  for (const row of run.rows) {
    assert.equal(row.tasks, 84);
    for (const f of TASK_FAMILIES) assert.equal(row.families[f].tasks, COUNTS[f]);
  }
});

test('text rows and family lines match the scored rows column by column', () => {
  const r = bench([]);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n');
  assert.deepEqual(lines[0]!.trim().split(/\s+/), ['arm', 'tasks', 'correct', 'accuracy', 'median_tokens', 'total_tokens']);
  assert.equal(lines[7], '');
  assert.equal(lines[8], 'accuracy by family');
  run.rows.forEach((row, i) => {
    assert.deepEqual(lines[1 + i]!.trim().split(/\s+/),
      [row.arm, String(row.tasks), String(row.correct), row.accuracy.toFixed(3), String(row.medianTokens), String(row.totalTokens)]);
    const fam = lines[9 + i]!.split('  ');
    assert.equal(fam[0], row.arm);
    TASK_FAMILIES.forEach((f, j) => {
      const { tasks, correct } = row.families[f];
      assert.equal(fam[1 + j], `${f} ${r3(correct / tasks)} (${tasks})`);
    });
  });
  assert.match(lines[11]!, /^C  .*compare 0\.000 \(12\)$/, "C's measured zero is 0.000, not -");
});

// If the catalog or an arm changes, update this literal (T45 pastes it into the README).
const GOLDEN = `arm tasks correct accuracy median_tokens total_tokens
A      84      78    0.929           236       211202
B      84      72    0.857            44       178817
C      84      37    0.440           121         6878
R      84      72    0.857           221        25388
P      84      78    0.929           113        10770
D      84      58    0.690           283        22271

accuracy by family
A  price 0.900 (30)  availability 1.000 (30)  gtin 1.000 (12)  compare 0.750 (12)
B  price 1.000 (30)  availability 1.000 (30)  gtin 0.000 (12)  compare 1.000 (12)
C  price 0.433 (30)  availability 0.533 (30)  gtin 0.667 (12)  compare 0.000 (12)
R  price 1.000 (30)  availability 1.000 (30)  gtin 0.000 (12)  compare 1.000 (12)
P  price 0.900 (30)  availability 1.000 (30)  gtin 1.000 (12)  compare 0.750 (12)
D  price 0.667 (30)  availability 0.767 (30)  gtin 1.000 (12)  compare 0.250 (12)
`;
test('golden text output on the shipped catalog', () => {
  assert.equal(bench([]).stdout, GOLDEN);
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
  assert.match(text, /gtin - \(0\)  compare/);
  assert.ok(!text.includes('NaN'));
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

test('a missing catalog gives one path-free line', () => {
  assert.throws(() => benchOutput('text', join(tempDir('pg-bench-'), 'nope.json')), (e: Error) => e.message === 'bench: internal error (Error)' && !e.message.includes('/'));
});

test('flags bench and audit do not take exit 2', () => {
  for (const args of [['bench', '--db', 'x'], ['audit', tempDir('pg-bench-'), '--out', 'x'], ['bench', '--port', '1'], ['bench', '--url', 'u']]) {
    const r = spawnSync('node', [CLI, ...args], { encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '');
    assert.match(errorLine(r), /is not accepted/);
  }
});
