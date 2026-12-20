import { Pool } from 'pg';
import { Kysely, PostgresDialect } from 'kysely';
import type { DbConfig, DbRole } from '../config.ts';
import type { Database } from './types.ts';

export function createPool(db: DbConfig, role: DbRole, options: { max?: number; connectionTimeoutMillis?: number } = {}): Pool {
  const pool = new Pool({
    host: db.host,
    port: db.port,
    database: db.database,
    user: role.user,
    password: role.password,
    max: options.max ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
  });
  // An idle-client error must not crash the process; also silences
  // graphile-worker's "pool has no error handlers" warning.
  pool.on('error', () => {});
  pool.on('connect', (client) => {
    client.on('error', () => {});
  });
  return pool;
}

export function createKysely(pool: Pool): Kysely<Database> {
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}
