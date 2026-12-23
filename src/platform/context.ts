import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../config.ts';
import type { Db } from './db.ts';
import type { Redis } from './redis.ts';

export interface Ctx {
  config: Config;
  db: Db;
  redis: Redis;
  log: FastifyBaseLogger;
}
