import {URL} from 'node:url';
import console from 'node:console';
import process from 'node:process';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import {pool} from '../src/db/pool.js';
import {tableName,config,quoteIdent} from '../src/config.js';
const filename=process.argv.includes('--devolucoes')?'101_pendencia_devolucao.sql':process.argv.includes('--paradas')?'100_portal_paradas.sql':'099_portal_motorista.sql';
const sql=await fs.readFile(new URL('../sql/'+filename,import.meta.url),'utf8');
const checksum=crypto.createHash('sha256').update(sql).digest('hex');
const client=await pool.connect();
try {
 await client.query('BEGIN');
 await client.query("SET LOCAL lock_timeout TO '3s'");
 await client.query("SET LOCAL statement_timeout TO '30s'");
 await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[filename]);
 await client.query(`SET LOCAL search_path TO ${quoteIdent(config.db.schema)}`);
 const applied=await client.query(`SELECT checksum FROM ${tableName('schema_migrations')} WHERE filename=$1`,[filename]);
 if(applied.rows.length) {
  if(applied.rows[0].checksum!==checksum) throw new Error('Checksum da migração divergente.');
 } else {
  await client.query(sql);
  await client.query(`INSERT INTO ${tableName('schema_migrations')} (filename,checksum) VALUES ($1,$2)`,[filename,checksum]);
 }
 await client.query('COMMIT');
 console.log(filename,'aplicada e registrada.');
} catch(error) {await client.query('ROLLBACK');throw error;} finally {client.release();await pool.end();}
