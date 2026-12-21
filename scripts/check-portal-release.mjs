import {URL} from 'node:url';
import console from 'node:console';
import process from 'node:process';
// Run against the intended application database before switching API traffic.
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {pool} from '../src/db/pool.js';
import {tableName as table} from '../src/config.js';

const migrations=[
  '097_motoristas_primeiro_acesso.sql',
  '098_viagem_itinerario.sql',
  '099_portal_motorista.sql',
  '100_portal_paradas.sql',
  '101_pendencia_devolucao.sql',
];
const client=await pool.connect();
try {
  await client.query('BEGIN READ ONLY');
  await client.query("SET LOCAL lock_timeout TO '3s'");
  const {rows}=await client.query(
    `SELECT filename,checksum FROM ${table('schema_migrations')} WHERE filename=ANY($1::text[])`,
    [migrations]);
  for(const file of migrations){
    const applied=rows.find(row=>row.filename===file);
    const sql=await readFile(new URL('../sql/'+file,import.meta.url));
    if(!applied || applied.checksum!==createHash('sha256').update(sql).digest('hex')){
      console.error(file,applied?'conteúdo divergente':'registro ausente');
      process.exitCode=1;
    } else console.log(file,'OK');
  }
  await client.query(`
    SELECT u.trocar_senha, v.itinerario, v.motorista_usuario_id, p.viagem_portal_id,
           p.portal_devolucao, p.pendencia_devolucao, h.viagem_id, e.parada, e.revisao
    FROM ${table('usuarios')} u, ${table('viagens_v2')} v, ${table('manutencao_plantao')} p,
         ${table('viagem_portal_vinculo_historico')} h, ${table('portal_parada_eventos')} e
    LIMIT 0`);
  console.log('Tabelas e colunas acessíveis.');
} catch(error) {
  console.error('Falha na verificação do banco.',error.code,error.message);
  process.exitCode=1;
} finally {
  await client.query('ROLLBACK').catch(()=>{});
  client.release();
  await pool.end();
}
