import { ARM_IDS, TASK_FAMILIES } from './types.ts';
import type { Arm, ArmResult, Page, ScoreRow, Task, TaskFamily } from './types.ts';
import { CURRENCY_CODES, estTokens } from './tokens.ts';

export function present(text: string, needle: string): boolean {
  if (needle === '') return false;
  const start = /^[0-9]/.test(needle)
    ? `(?:(?<![\\p{L}\\p{N}])|(?<=(?<![\\p{L}\\p{N}])(?-i:${[...CURRENCY_CODES].join('|')})))`
    : '(?<![\\p{L}\\p{N}])';
  return new RegExp(`${start}${RegExp.escape(needle)}(?![\\p{L}\\p{N}]|[.,]\\p{N})`, 'iu').test(text);
}

const isCorrect = (task: Task, context: string): boolean =>
  task.expected.every((group) => group.some((alt) => present(context, alt))) &&
  !task.distractors.some((d) => present(context, d));

export function evaluate(arms: readonly Arm[], pages: readonly Page[], tasks: readonly Task[]): readonly ArmResult[] {
  return arms.flatMap((arm) => {
    const answer = arm.prepare(pages);
    return tasks.map((task) => {
      const context = answer(task);
      return { arm: arm.id, taskId: task.id, family: task.family, tokens: estTokens(context), correct: isCorrect(task, context) };
    });
  });
}

function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid]! : Math.ceil((s[mid - 1]! + s[mid]!) / 2);
}

export function scoreArms(results: readonly ArmResult[]): readonly ScoreRow[] {
  return ARM_IDS.flatMap((arm) => {
    const rs = results.filter((r) => r.arm === arm);
    if (rs.length === 0) return [];
    const correct = rs.filter((r) => r.correct).length;
    const families = Object.fromEntries(TASK_FAMILIES.map((f) => {
      const fr = rs.filter((r) => r.family === f);
      return [f, { tasks: fr.length, correct: fr.filter((r) => r.correct).length }];
    })) as Record<TaskFamily, { tasks: number; correct: number }>;
    return [{
      arm, tasks: rs.length, correct,
      accuracy: Math.round(correct / rs.length * 1000) / 1000,
      medianTokens: median(rs.map((r) => r.tokens)),
      totalTokens: rs.reduce((n, r) => n + r.tokens, 0),
      families,
    }];
  });
}
