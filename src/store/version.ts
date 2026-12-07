import { DatabaseSync } from 'node:sqlite';

/** Reads PRAGMA user_version without writing to the file. */
export function schemaVersionOf(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}
