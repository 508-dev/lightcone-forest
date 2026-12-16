import type { Kysely } from 'kysely';
import type { Database } from '../db/types.ts';
import type { Config } from '../config.ts';

export interface AppContext {
  config: Config;
  appDb: Kysely<Database>;
  systemDb: Kysely<Database>;
}
