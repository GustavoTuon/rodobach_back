import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import {recordCargaValue} from '../src/services/cargaHistoricoValores.js';
import {pool} from '../src/db/pool.js';
import {clientPool} from '../src/db/clientPool.js';
import {cargasViagensV2Router} from '../src/routes/cargasViagensV2.js';

const user={id:7,login:'operadora'};
function app(){
  const server=express();server.use(express.json());
  server.use((req,_res,next)=>{req.user=user;next();});
  server.use(cargasViagensV2Router);
  server.use((err,_req,res,_next)=>res.status(500).json({error:err.message}));
  return server;
}
test('registra cadastro e alteração de valor, ignorando valor monetário igual',async()=>{
  const calls=[],client={query:async(sql,args)=>calls.push(args)};
  await recordCargaValue(client,10,null,100,user);
  await recordCargaValue(client,10,'100.00','100.00',user);
  await recordCargaValue(client,10,'100.00',120,user);
  assert.deepEqual(calls,[[10,null,100,7,'operadora'],[10,'100.00',120,7,'operadora']]);
});
test('histórico pagina sem perder o último registro e valida identificadores',async t=>{
  const rows=Array.from({length:51},(_,i)=>({id:String(100-i),valorAnterior:'10',valorNovo:'20'}));
  const calls=[];
  t.mock.method(pool,'query',async(sql,args)=>{calls.push(args);return {rows:sql.includes('FROM')&&sql.includes('carga_historico_valores')?rows:[{codigo:'C-1',valor:'20'}]};});
  const response=await request(app()).get('/cargas-viagens-v2/cargas/1/historico-valores?before=110');
  assert.equal(response.status,200);
  assert.equal(response.body.items.length,50);assert.equal(response.body.next,'51');
  assert.deepEqual(calls[1],['1','110']);
  await request(app()).get('/cargas-viagens-v2/cargas/1/historico-valores?before=x').expect(400);
  await request(app()).get('/cargas-viagens-v2/cargas/x/historico-valores').expect(400);
  assert.equal(calls.length,2);
});
test('falha ao gravar histórico desfaz edição; bloqueio precede a alteração',async t=>{
  t.mock.method(clientPool,'query',async()=>({rows:[{codigo:'1',empresa:'1',nome:'ERP'}]}));
  const calls=[];
  t.mock.method(pool,'connect',async()=>({release(){},query:async(sql,args)=>{
    calls.push(sql);
    if(sql.includes('carga_historico_valores')){
      assert.deepEqual(args,['10','100.00','120.00',7,'operadora']);throw new Error('Histórico indisponível');
    }
    return {rows:[{valor_cliente:sql.includes('SET data=')?'120.00':'100.00'}],rowCount:1};
  }}));
  const response=await request(app()).put('/cargas-viagens-v2/cargas/10').send({responsavel:{codigo:'1',empresa:'1'},valorCliente:120});
  assert.equal(response.status,500);assert.equal(response.body.error,'Histórico indisponível');
  assert.ok(calls.findIndex(sql=>sql.includes('FOR UPDATE'))<calls.findIndex(sql=>sql.includes('SET data=')));
  assert.ok(calls.includes('ROLLBACK'));assert.ok(!calls.includes('COMMIT'));
});
