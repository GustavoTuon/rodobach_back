import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {pool} from '../src/db/pool.js';
import {config,quoteIdent} from '../src/config.js';
import {candidateIssue,matchingProductPlans,reviewPeriod,productFingerprint,confirmProductReview,listProductReviews} from '../src/services/maintenanceProductReview.js';
import {syncMaintenanceErp} from '../src/services/maintenanceErpSync.js';
const item={chave:'[1,"A",10,1,1]',chave_os:'[1,"A",10,1]',empresa:1,serie:'A',numero:10,placa:'RAA8G18',data:'2026-11-20',km:390000,codigo:1969,quantidade:'1.0000',placas_os:['RAA8G18']};
const plan={id:1,placa:'RAA8G18',titulo:'Troca de filtro intermediária',tipo_controle:'km',ativo:true,intervalo_km:20000,km_proximo_envio:380000};
test('valida produto/motor, KM, data, estorno e placas divergentes',()=>{
 assert.equal(candidateIssue(item),null);
 for(const changed of [{codigo:1967},{km:null},{quantidade:0},{data:'2026-02-30'},{placas_os:['RAA8G18','RXW7J14']}])assert.ok(candidateIssue({...item,...changed}));
 assert.deepEqual(matchingProductPlans(item,[plan,{...plan,id:2,titulo:'Troca de óleo do motor'}]).map(p=>p.id),[1]);
 assert.equal(matchingProductPlans({...item,codigo:2392},[plan]).length,0);
 assert.throws(()=>reviewPeriod({fim:'invalid'}),/Data final/);
 assert.throws(()=>reviewPeriod({inicio:'2025-01-01',fim:'2026-11-01'}),/366/);
});
test('confirmação real é atômica, não duplica, preserva outros planos e impede regressão ou fonte alterada',async()=>{
 const client=await pool.connect(),original=config.db.schema,schema=`test_product_review_${process.pid}`;
 try{
  await client.query('BEGIN');await client.query(`CREATE SCHEMA ${quoteIdent(schema)}`);await client.query(`SET LOCAL search_path TO ${quoteIdent(schema)}`);config.db.schema=schema;
  await client.query(`CREATE TABLE usuarios(id int primary key); CREATE TABLE automacao_mensagem_manutencao(id int primary key,placa text,titulo text,tipo_controle text,ativo boolean,intervalo_km int,km_proximo_envio int,data_ultimo_servico date,data_proximo_envio date,intervalo_dias int,atualizado_em timestamptz);
  CREATE TABLE historico_manutencao_veiculo(id bigserial primary key,automacao_id int,placa text,tipo_movimento text,descricao text,data_servico date,km_servico int,fornecedor text,documento text,observacao text,criado_por int);
  INSERT INTO automacao_mensagem_manutencao(id,placa,titulo,tipo_controle,ativo,intervalo_km,km_proximo_envio) VALUES(1,'RAA8G18','Troca de filtro intermediária','km',true,20000,380000),(2,'RAA8G18','Troca de óleo do motor','km',true,40000,400000);`);
  await client.query(await fs.readFile(new URL('../sql/096_manutencao_produtos_erp.sql',import.meta.url),'utf8'));
  await client.query(await fs.readFile(new URL('../sql/092_manutencao_os_erp.sql',import.meta.url),'utf8'));
  const query=(sql,args)=>{
    if(sql==='BEGIN')return client.query('SAVEPOINT review');
    if(sql==='COMMIT')return client.query('RELEASE SAVEPOINT review');
    if(sql==='ROLLBACK')return client.query('ROLLBACK TO SAVEPOINT review');
    if(sql.includes('pg_advisory_xact_lock(78482933)'))return client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[schema]);
    if(sql.includes('pg_try_advisory_xact_lock(78482933)'))return client.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) acquired',[schema]);
    return client.query(sql,args);
  };
  const db={query,connect:async()=>({query,release(){}})};
  let source={...item};const load=async()=>[source];
  const payload=()=>({chave:source.chave,data:source.data,fingerprint:productFingerprint(source),automacaoId:1,confirmarTroca:true});
  await assert.rejects(()=>confirmProductReview({...payload(),confirmarTroca:false},null,{db,load}),/Confirme/);
  await assert.rejects(()=>confirmProductReview({...payload(),fingerprint:'old'},null,{db,load}),/mudou/);
  const result=await confirmProductReview(payload(),null,{db,load});assert.equal(result.proximoKm,410000);
  assert.deepEqual((await client.query('SELECT km_proximo_envio FROM automacao_mensagem_manutencao ORDER BY id')).rows.map(r=>r.km_proximo_envio),[410000,400000]);
  await assert.rejects(()=>confirmProductReview(payload(),null,{db,load}),/já foi confirmado/);
  source={...item,chave:'another-item',codigo:1970};await assert.rejects(()=>confirmProductReview(payload(),null,{db,load}),/já foi atualizado/);
  await confirmProductReview({...payload(),automacaoId:null},null,{db,load});
  source={...item,chave:'backdated',chave_os:'other-os',data:'2026-11-10',km:380000};await assert.rejects(()=>confirmProductReview(payload(),null,{db,load}),/anterior/);
  source={...item,chave:'rollback',chave_os:'rollback-os',km:395000};
  await assert.rejects(()=>confirmProductReview(payload(),null,{db,load,register:async()=>{await client.query('UPDATE automacao_mensagem_manutencao SET km_proximo_envio=1 WHERE id=1');throw new Error('failure');}}),/failure/);
  assert.equal((await client.query('SELECT km_proximo_envio FROM automacao_mensagem_manutencao WHERE id=1')).rows[0].km_proximo_envio,410000);
  source={...item,chave:'oil',chave_os:'oil-os',codigo:2392,km:400000};
  await confirmProductReview({...payload(),automacaoId:2},null,{db,load});
  await client.query('INSERT INTO manutencao_os_erp_estado(id) VALUES(1)');
  await syncMaintenanceErp({db,readOnly:false,load:async()=>[{chave:'oil-os',numero:10,km:400000,data:item.data,servicos:[{descricao:'Troca de óleo',placa:item.placa}]}]});
  assert.equal((await client.query('SELECT count(*)::int n FROM historico_manutencao_veiculo WHERE automacao_id=2')).rows[0].n,1);
  source={...item,km:390001};const preview=await listProductReviews({inicio:item.data,fim:item.data},{db,load});assert.equal(preview.items[0].alterado,true);
 }finally{config.db.schema=original;await client.query('ROLLBACK');client.release();await pool.end();}
});
