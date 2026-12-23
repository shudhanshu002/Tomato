import { readdir, readFile } from 'node:fs/promises';
import { type Db, tx } from './db.ts';

const dir = new URL('../../migrations/', import.meta.url);

/** Applies each new .sql file once, in name order. Safe to run from several instances at boot. */
export async function migrate(db: Db): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  return tx(db, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(727001)');
    await c.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const { rows } = await c.query<{ name: string }>('SELECT name FROM schema_migrations');
    const done = new Set(rows.map((r) => r.name));
    const applied: string[] = [];
    for (const name of files) {
      if (done.has(name)) continue;
      await c.query(await readFile(new URL(name, dir), 'utf8'));
      await c.query('INSERT INTO schema_migrations(name) VALUES ($1)', [name]);
      applied.push(name);
    }
    return applied;
  });
}
