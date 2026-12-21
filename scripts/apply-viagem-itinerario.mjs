import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { pool } from '../src/db/pool.js';
import { tableName, config, quoteIdent } from '../src/config.js';

const filename = '098_viagem_itinerario.sql';
const sql = await fs.readFile(new URL('../sql/' + filename, import.meta.url), 'utf8');
const checksum = crypto.createHash('sha256').update(sql).digest('hex');
let client;
try {
  client = await pool.connect();
  await client.query('BEGIN');
  await client.query("SET LOCAL lock_timeout TO '5s'");
  await client.query("SET LOCAL statement_timeout TO '30s'");
  await client.query(`SET LOCAL search_path TO ${quoteIdent(config.db.schema)}`);
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [filename]);
  const applied = await client.query(`SELECT checksum FROM ${tableName('schema_migrations')} WHERE filename=$1`, [filename]);
  if (applied.rows.length) {
    if (applied.rows[0].checksum !== checksum) throw new Error('Checksum da migração divergente.');
  } else {
    await client.query(sql);
    await client.query(`INSERT INTO ${tableName('schema_migrations')} (filename,checksum) VALUES ($1,$2)`, [filename,checksum]);
  }
  await client.query(`SELECT itinerario FROM ${tableName('viagens_v2')} LIMIT 0`);
  await client.query('COMMIT');
  console.log('Migração 098 aplicada e registrada; coluna itinerario disponível.');
} catch (error) {
  if (client) await client.query('ROLLBACK');
  throw error;
} finally {
  client?.release();
  await pool.end();
}
