export const SCHEMA_VERSION = 2;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  props TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  prop_times TEXT
);
CREATE TABLE IF NOT EXISTS edges (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS edges_from ON edges (from_id, type);
CREATE INDEX IF NOT EXISTS edges_to ON edges (to_id, type);
CREATE TABLE IF NOT EXISTS product_links (
  alias_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  PRIMARY KEY (alias_id, target_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS product_links_target ON product_links (target_id, alias_id);
`;
