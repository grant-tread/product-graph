import { DatabaseSync } from 'node:sqlite';
import type {
  EdgeType, FindQuery, GraphEdge, GraphStore, LocalGraph, MergeResult, NodeType, StoredNode,
} from '../types.ts';
import { identityLinks } from '../graph/ids.ts';
import { ValidationError, validateLocalGraph, validateProductRecord } from '../validate.ts';
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.ts';

const APPEND_ONLY: ReadonlySet<NodeType> = new Set<NodeType>(['Offer', 'CaptureEvent']);
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_LINK_LIMIT = 1000;

interface NodeRow {
  id: string; type: string; props: string; first_seen: string; last_seen: string; prop_times: string | null;
}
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
/**
 * JSON of an object with one fixed top-level key order for a given key set, so equal maps give equal row text.
 * Not strictly ascending: JavaScript always puts integer-like keys ("2", "10") first.
 */
const sortedJson = (o: Record<string, unknown>): string =>
  JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));

/**
 * Per-key last-writer-wins: a key takes the value with the greatest (capturedAt, JSON text).
 * Keys missing from prop_times (or a NULL prop_times) count as written at the row's last_seen.
 */
function mergeProps(
  row: NodeRow, incoming: Readonly<Record<string, unknown>>, at: string,
): { props: Record<string, unknown>; times: Record<string, string> } {
  const stored: Record<string, unknown> = JSON.parse(row.props);
  const storedTimes: Record<string, string> = row.prop_times === null ? {} : JSON.parse(row.prop_times);
  // Null prototypes so a "__proto__" prop key is assigned as data, not as the prototype.
  const props: Record<string, unknown> = { __proto__: null, ...stored };
  const times: Record<string, string> = { __proto__: null };
  for (const k of Object.keys(stored)) times[k] = Object.hasOwn(storedTimes, k) ? storedTimes[k] : row.last_seen;
  for (const [k, v] of Object.entries(incoming)) {
    const wins = !Object.hasOwn(stored, k) || at > times[k]
      || (at === times[k] && JSON.stringify(v) > JSON.stringify(stored[k]));
    if (wins) {
      props[k] = v;
      times[k] = at;
    }
  }
  return { props, times };
}

export function openStore(path: string, opts?: { readonly readOnly?: boolean }): GraphStore {
  const readOnly = opts?.readOnly === true;
  const db = readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path);
  try {
    return buildStore(db, readOnly);
  } catch (err) {
    db.close();
    throw err;
  }
}

function buildStore(db: DatabaseSync, readOnly: boolean): GraphStore {
  if (!readOnly) db.exec('PRAGMA busy_timeout = 5000');
  if (!readOnly) db.exec(SCHEMA_SQL);
  const hasLinks = readOnly
    ? db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'product_links'").get() !== undefined
    : true;

  const getRow = db.prepare('SELECT * FROM nodes WHERE id = ?');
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

  const insLink = hasLinks
    ? db.prepare('INSERT OR IGNORE INTO product_links (alias_id, target_id) VALUES (?, ?)')
    : null;
  const linksFromStmt = hasLinks
    ? db.prepare('SELECT target_id AS id FROM product_links WHERE alias_id = ? ORDER BY target_id ASC LIMIT ?')
    : null;
  const linksToStmt = hasLinks
    ? db.prepare('SELECT alias_id AS id FROM product_links WHERE target_id = ? ORDER BY alias_id ASC LIMIT ?')
    : null;

  /** Writes the identity links of a CaptureEvent's props.record; a missing or invalid record writes none. */
  function writeLinks(props: unknown): void {
    if (!insLink) return;
    let links;
    try {
      links = identityLinks(validateProductRecord((props as { record?: unknown }).record));
    } catch {
      return;
    }
    for (const l of links) insLink.run(l.alias, l.target);
  }

  function linkLimit(limit: number): number {
    if (!Number.isFinite(limit)) throw new ValidationError('limit: must be a finite number');
    return Math.min(MAX_LINK_LIMIT, Math.max(1, Math.trunc(limit)));
  }

  if (!readOnly) {
    const versionStmt = db.prepare('PRAGMA user_version');
    const readVersion = (): number => {
      const v = (versionStmt.get() as { user_version: number }).user_version;
      if (v > SCHEMA_VERSION) throw new Error('database schema is newer than this program');
      return v;
    };
    if (readVersion() < SCHEMA_VERSION) {
      // IMMEDIATE takes the write lock up front; the re-read skips work another process finished meanwhile.
      db.exec('BEGIN IMMEDIATE');
      try {
        const version = readVersion();
        if (version < 1) {
          for (const row of db.prepare("SELECT props FROM nodes WHERE type = 'CaptureEvent'").iterate()) {
            writeLinks(JSON.parse((row as { props: string }).props));
          }
        }
        if (version < SCHEMA_VERSION) {
          const cols = db.prepare('PRAGMA table_info(nodes)').all() as { name: string }[];
          if (!cols.some((c) => c.name === 'prop_times')) db.exec('ALTER TABLE nodes ADD COLUMN prop_times TEXT');
          db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  // Prepared after the migration: both name prop_times. A read-only store never merges.
  const insNode = readOnly ? null
    : db.prepare('INSERT INTO nodes (id, type, props, first_seen, last_seen, prop_times) VALUES (?, ?, ?, ?, ?, ?)');
  const updNode = readOnly ? null
    : db.prepare('UPDATE nodes SET props = ?, prop_times = ?, first_seen = ?, last_seen = ? WHERE id = ?');

  function mergeInner(graph: LocalGraph): MergeResult {
    if (!insNode || !updNode) throw new Error('attempt to write a readonly database');
    const at = graph.capturedAt;
    let nodesInserted = 0;
    let nodesUpdated = 0;
    let edgesInserted = 0;
    for (const node of graph.nodes) {
      if (node.type === 'CaptureEvent') writeLinks(node.props);
      const row = getRow.get(node.id) as NodeRow | undefined;
      if (!row) {
        if (APPEND_ONLY.has(node.type)) {
          insNode.run(node.id, node.type, JSON.stringify(node.props), at, at, null);
        } else {
          const times = Object.fromEntries(Object.keys(node.props).map((k) => [k, at]));
          insNode.run(node.id, node.type, sortedJson(node.props), at, at, sortedJson(times));
        }
        nodesInserted++;
        continue;
      }
      if (row.type !== node.type) {
        throw new ValidationError(`node ${node.id}: type ${node.type} conflicts with stored type ${row.type}`);
      }
      if (APPEND_ONLY.has(node.type)) continue;
      const { props, times } = mergeProps(row, node.props, at);
      updNode.run(
        sortedJson(props),
        sortedJson(times),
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
    linksFrom: (id, limit) => {
      const n = linkLimit(limit);
      return linksFromStmt ? (linksFromStmt.all(id, n) as unknown as { id: string }[]).map((r) => r.id) : [];
    },
    linksTo: (id, limit) => {
      const n = linkLimit(limit);
      return linksToStmt ? (linksToStmt.all(id, n) as unknown as { id: string }[]).map((r) => r.id) : [];
    },
    stats: () => ({
      nodes: (countNodes.get() as { n: number }).n,
      edges: (countEdges.get() as { n: number }).n,
    }),
    close: () => db.close(),
  };
}
