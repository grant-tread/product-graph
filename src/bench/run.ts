import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ARMS } from './arms.ts';
import { loadCatalog, renderPages } from './corpus.ts';
import { evaluate, scoreArms } from './score.ts';
import { buildTasks } from './truth.ts';
import { TASK_FAMILIES, type ArmResult, type Page, type ScoreRow, type Task } from './types.ts';

// Resolved from the module URL so the result never depends on cwd.
const CATALOG_PATH = fileURLToPath(new URL('../../bench/catalog.json', import.meta.url));

export interface BenchRun {
  readonly pages: readonly Page[];
  readonly tasks: readonly Task[];
  readonly results: readonly ArmResult[];
  readonly rows: readonly ScoreRow[];
}

/** Runs every arm over the shipped catalog; every arm gets the same pages array. */
export function runBench(catalogPath: string = CATALOG_PATH): BenchRun {
  const catalog = loadCatalog(JSON.parse(readFileSync(catalogPath, 'utf8')));
  const pages = renderPages(catalog);
  const tasks = buildTasks(catalog);
  const results = evaluate(ARMS, pages, tasks);
  return { pages, tasks, results, rows: scoreArms(results) };
}

export const renderBenchJson = (rows: readonly ScoreRow[]): string => JSON.stringify({ rows }, null, 2) + '\n';

const accuracy = (correct: number, tasks: number): string =>
  tasks === 0 ? '-' : (Math.round((correct / tasks) * 1000) / 1000).toFixed(3);

const columns = (cells: readonly string[]): string =>
  cells.map((c, i) => (i === 0 ? c.padEnd(3) : c.padStart(COLUMN_WIDTHS[i]!))).join(' ');
const COLUMN_WIDTHS = [3, 5, 7, 8, 13, 12];

export function renderBenchText(rows: readonly ScoreRow[]): string {
  const lines = [columns(['arm', 'tasks', 'correct', 'accuracy', 'median_tokens', 'total_tokens'])];
  for (const r of rows) {
    lines.push(columns([r.arm, String(r.tasks), String(r.correct), accuracy(r.correct, r.tasks), String(r.medianTokens), String(r.totalTokens)]));
  }
  lines.push('', 'accuracy by family');
  for (const r of rows) {
    lines.push(`${r.arm}  ${TASK_FAMILIES.map((f) => `${f} ${accuracy(r.families[f].correct, r.families[f].tasks)} (${r.families[f].tasks})`).join('  ')}`);
  }
  return lines.join('\n') + '\n';
}

/** The whole command: any failure becomes one path-free line. */
export function benchOutput(format: 'text' | 'json', catalogPath: string = CATALOG_PATH): string {
  try {
    const { rows } = runBench(catalogPath);
    return format === 'json' ? renderBenchJson(rows) : renderBenchText(rows);
  } catch (e) {
    throw new Error(`bench: internal error (${e instanceof Error ? e.name : 'Error'})`);
  }
}
