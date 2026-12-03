import pg from 'pg';
import { createHash } from 'node:crypto';

export const digest = (value) => createHash('sha256').update(value).digest('hex');

export function database() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL 未配置');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8, connectionTimeoutMillis: 5000 });
  pool.on('error', () => console.error('PostgreSQL 空闲连接断开'));
  return pool;
}

export async function transaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export { Problem } from './problem.mjs';

export const isId = (value) => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
export const finalPhases = ['succeeded', 'failed', 'cancelled'];
