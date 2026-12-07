import { DatabaseSync } from 'node:sqlite';
import type {
  EdgeType, FindQuery, GraphEdge, GraphStore, LocalGraph, MergeResult, NodeType, StoredNode,
} from '../types.ts';
import { ValidationError, validateLocalGraph } from '../validate.ts';
import { SCHEMA_SQL } from './schema.ts';

const APPEND_ONLY: ReadonlySet<NodeType> = new Set<NodeType>(['Offer', 'CaptureEvent']);
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

interface NodeRow { id: string; type: string; props: string; first_seen: string; last_seen: string }
interface EdgeRow { id: string; type: string; from_id: string; to_id: string }

const toNode = (r: NodeRow): StoredNode => ({
  id: r.id,
  type: r.type as NodeType,
  props: JSON.parse(r.props),
  firstSeen: r.first_seen,
  lastSeen: r.last_seen,
});
const toEdge = (r: EdgeRow): GraphEdge => ({
  id: r.id, type: r.type as EdgeType, from: r.from_id, to: r.to_id,
});
const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export function openStore(path: string, opts?: { readonly readOnly?: boolean }): GraphStore {
  const readOnly = opts?.readOnly === true;
  const db = readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path);
  if (!readOnly) db.exec(SCHEMA_SQL);

  const getRow = db.prepare('SELECT * FROM nodes WHERE id = ?');
  const insNode = db.prepare('INSERT INTO nodes (id, type, props, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)');
  const updNode = db.prepare('UPDATE nodes SET props = ?, first_seen = ?, last_seen = ? WHERE id = ?');
  const getEdge = db.prepare('SELECT first_seen, last_seen FROM edges WHERE id = ?');
  const insEdge = db.prepare('INSERT INTO edges (id, type, from_id, to_id, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)');
  const updEdge = db.prepare('UPDATE edges SET first_seen = ?, last_seen = ? WHERE id = ?');
  const findStmt = db.prepare(
    `SELECT * FROM nodes
     WHERE (?1 IS NULL OR type = ?1)
       AND (?2 IS NULL OR lower(json_extract(props, '$.name')) LIKE '%' || lower(?2) || '%' ESCAPE '\\')
     ORDER BY last_seen DESC, id ASC LIMIT ?3`,
  );
  const fromStmt = db.prepare('SELECT * FROM edges WHERE from_id = ?1 AND (?2 IS NULL OR type = ?2) ORDER BY id ASC');
  const toStmt = db.prepare('SELECT * FROM edges WHERE to_id = ?1 AND (?2 IS NULL OR type = ?2) ORDER BY id ASC');
  const countNodes = db.prepare('SELECT COUNT(*) AS n FROM nodes');
  const countEdges = db.prepare('SELECT COUNT(*) AS n FROM edges');

  function mergeInner(graph: LocalGraph): MergeResult {
    const at = graph.capturedAt;
    let nodesInserted = 0;
    let nodesUpdated = 0;
    let edgesInserted = 0;
    for (const node of graph.nodes) {
      const row = getRow.get(node.id) as NodeRow | undefined;
      if (!row) {
        insNode.run(node.id, node.type, JSON.stringify(node.props), at, at);
        nodesInserted++;
        continue;
      }
      if (row.type !== node.type) {
        throw new ValidationError(`node ${node.id}: type ${node.type} conflicts with stored type ${row.type}`);
      }
      if (APPEND_ONLY.has(node.type)) continue;
      const old = JSON.parse(row.props);
      const props = at >= row.last_seen ? { ...old, ...node.props } : { ...node.props, ...old };
      updNode.run(
        JSON.stringify(props),
        at < row.first_seen ? at : row.first_seen,
        at > row.last_seen ? at : row.last_seen,
        node.id,
      );
      nodesUpdated++;
    }
    for (const e of graph.edges) {
      const row = getEdge.get(e.id) as { first_seen: string; last_seen: string } | undefined;
      if (!row) {
        insEdge.run(e.id, e.type, e.from, e.to, at, at);
        edgesInserted++;
      } else {
        updEdge.run(at < row.first_seen ? at : row.first_seen, at > row.last_seen ? at : row.last_seen, e.id);
      }
    }
    return { nodesInserted, nodesUpdated, edgesInserted };
  }

  return {
    merge(input) {
      const graph = validateLocalGraph(input);
      db.exec('BEGIN');
      try {
        const result = mergeInner(graph);
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    getNode(id) {
      const row = getRow.get(id) as NodeRow | undefined;
      return row ? toNode(row) : null;
    },
    findNodes(q: FindQuery) {
      if (q.limit !== undefined && !Number.isFinite(q.limit)) {
        throw new ValidationError('limit: must be a finite number');
      }
      const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(q.limit ?? DEFAULT_LIMIT)));
      const text = q.text === undefined || q.text === '' ? null : escapeLike(q.text);
      return (findStmt.all(q.type ?? null, text, limit) as unknown as NodeRow[]).map(toNode);
    },
    edgesFrom: (id, type) => (fromStmt.all(id, type ?? null) as unknown as EdgeRow[]).map(toEdge),
    edgesTo: (id, type) => (toStmt.all(id, type ?? null) as unknown as EdgeRow[]).map(toEdge),
    stats: () => ({
      nodes: (countNodes.get() as { n: number }).n,
      edges: (countEdges.get() as { n: number }).n,
    }),
    close: () => db.close(),
  };
}
