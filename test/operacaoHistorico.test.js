import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import {pool} from '../src/db/pool.js';
import {manutencaoPlantaoRouter} from '../src/routes/manutencaoPlantao.js';
import {cargasViagensV2Router} from '../src/routes/cargasViagensV2.js';
import {saveOperationAudit} from '../src/services/operacaoHistorico.js';
function app(user){const a=express();a.use(express.json());a.use((req,_res,next)=>{req.user=user;next();});a.use(manutencaoPlantaoRouter);a.use(cargasViagensV2Router);return a;}
test('auditoria das despesas exige permissão e restringe motorista aos próprios registros',async t=>{
 const calls=[];t.mock.method(pool,'query',async(sql,args)=>{calls.push({sql,args});return {rows:[]};});
 await request(app({id:4,permissions:{}})).get('/manutencao-plantao/auditoria').expect(403);
 assert.equal(calls.length,0);
 await request(app({id:4,expenseProfile:'motorista',permissions:{'manutencao-plantao':true}})).get('/manutencao-plantao/auditoria').expect(200);
 assert.deepEqual(calls[0].args,[4,null]);
 await request(app({id:5,permissions:{'pagamento-despesas':true}})).get('/manutencao-plantao/auditoria?before=12').expect(200);
 assert.deepEqual(calls[1].args,[null,'12']);
 assert.ok(!calls[1].sql.includes('excluido_em IS NULL'));
 await request(app({id:5,admin:true})).get('/manutencao-plantao/auditoria?before=x').expect(400);
 assert.equal(calls.length,2);
});
test('auditoria geral preserva identificação dos excluídos e pagina por registro do histórico',async t=>{
 const rows=Array.from({length:51},(_,i)=>({id:String(100-i),registro_id:'10',entidade:'viagem',evento:'delete',antes:{numero_viagem:'V-10'},depois:null}));
 t.mock.method(pool,'query',async(_sql,args)=>{assert.deepEqual(args,['viagem',null,null]);return {rows};});
 const result=await request(app({admin:true})).get('/cargas-viagens-v2/viagens/historico').expect(200);
 assert.equal(result.body.history.length,50);assert.equal(result.body.next,'51');assert.equal(result.body.history[0].antes.numero_viagem,'V-10');
});
test('falha no armazenamento de auditoria é propagada; no-op não cria registro falso',async()=>{
 let changed=false;
 const before={id:1,motorista:'Ana',atualizado_em:'old',cargas:[]};
 const db={query:async(sql)=>{
   if(sql.startsWith('INSERT'))throw new Error('audit offline');
   return {rows:sql.includes('viagem_cargas_v2')?[]:[{id:1,motorista:changed?'Bia':'Ana',atualizado_em:'new'}]};
 }};
 await saveOperationAudit(db,{user:{id:1,login:'operador'}},'viagem',1,before,'edit');
 changed=true;
 await assert.rejects(saveOperationAudit(db,{user:{id:1,login:'operador'}},'viagem',1,before,'edit'),/audit offline/);
});
