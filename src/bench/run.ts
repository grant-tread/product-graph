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
export function runBench(): BenchRun {
  const catalog = loadCatalog(JSON.parse(readFileSync(CATALOG_PATH, 'utf8')));
  const pages = renderPages(catalog);
  const tasks = buildTasks(catalog);
  const results = evaluate(ARMS, pages, tasks);
  return { pages, tasks, results, rows: scoreArms(results) };
}

export const renderBenchJson = (rows: readonly ScoreRow[]): string => JSON.stringify({ rows }, null, 2) + '\n';

const accuracy = (correct: number, tasks: number): string =>
  tasks === 0 ? '-' : (Math.round((correct / tasks) * 1000) / 1000).toFixed(3);

export function renderBenchText(rows: readonly ScoreRow[]): string {
  const lines = ['arm  tasks  correct  accuracy  median_tokens  total_tokens'];
  for (const r of rows) {
    lines.push([r.arm.padEnd(3), String(r.tasks).padStart(5), String(r.correct).padStart(8),
      accuracy(r.correct, r.tasks).padStart(9), String(r.medianTokens).padStart(14), String(r.totalTokens).padStart(13)].join(' '));
  }
  lines.push('', 'accuracy by family');
  for (const r of rows) {
    lines.push(`${r.arm}  ${TASK_FAMILIES.map((f) => `${f} ${accuracy(r.families[f].correct, r.families[f].tasks)}`).join('  ')}`);
  }
  return lines.join('\n') + '\n';
}
