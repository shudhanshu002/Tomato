import pg from 'pg';

// bigint and numeric aggregates come back as strings by default. Our counts and paise fit in a double.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
export type Queryable = Pick<pg.Pool, 'query'>;

export function createDb(url: string, max: number): Db {
  return new pg.Pool({
    connectionString: url,
    max,
    connectionTimeoutMillis: 5_000,
    // Nothing here should take seconds. Better one failed request than a pool full of stuck ones.
    statement_timeout: 10_000,
    idle_in_transaction_session_timeout: 10_000,
  });
}

const RETRYABLE = new Set(['40P01', '40001']); // deadlock, serialization failure

export async function tx<T>(db: Db, work: (c: Tx) => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const c = await db.connect();
    let broken: Error | undefined;
    // While checked out, the pool no longer handles errors on this client.
    // PostgreSQL can disconnect between statements, e.g. during an idle timeout.
    const disconnected = (err: Error) => {
      // The driver may follow the server's error with a generic socket error.
      broken ??= err;
    };
    c.on('error', disconnected);
    try {
      await c.query('BEGIN');
      const result = await work(c);
      if (broken) throw broken;
      await c.query('COMMIT');
      return result;
    } catch (err) {
      if (!broken) {
        await c.query('ROLLBACK').catch(disconnected);
      }
      const code = (err as { code?: string }).code ?? '';
      if (attempt >= attempts || !RETRYABLE.has(code)) throw err;
    } finally {
      c.off('error', disconnected);
      c.release(broken);
    }
  }
}
