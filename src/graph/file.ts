import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LocalGraph } from '../types.ts';
import { validateLocalGraph } from '../validate.ts';

export function saveLocalGraph(graph: LocalGraph, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(graph, null, 2) + '\n');
}

export function loadLocalGraph(path: string): LocalGraph {
  return validateLocalGraph(JSON.parse(readFileSync(path, 'utf8')));
}
