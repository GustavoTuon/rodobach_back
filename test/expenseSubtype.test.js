import test from 'node:test';
import assert from 'node:assert/strict';
import {expenseSubtypes, resolveExpenseSubtype} from '../src/services/expenseSubtype.js';
import express from 'express';
import request from 'supertest';
import {pool} from '../src/db/pool.js';
import {manutencaoPlantaoRouter} from '../src/routes/manutencaoPlantao.js';
import {errorHandler} from '../src/middleware/errorHandler.js';

test('subtipos pertencem à categoria e rejeitam classificações incompatíveis', () => {
  for (const [service, options] of Object.entries(expenseSubtypes)) {
    for (const subtype of options) assert.equal(resolveExpenseSubtype({service, subtype}), subtype);
  }
  for (const body of [{service:'Outros',subtype:'Elétrica'}, {service:'Abastecimento',subtype:'ICMS'}, {service:'Outros',subtype:'Inventado'}]) {
    assert.throws(() => resolveExpenseSubtype(body), {status:400});
  }
});

test('edição antiga preserva subtipo, troca de categoria limpa e remoção explícita funciona', () => {
  const before = {servico:'Outros',subtipo:'ICMS'};
  assert.equal(resolveExpenseSubtype({service:'Outros'},before),'ICMS');
  assert.equal(resolveExpenseSubtype({service:'Manutenção'},before),'');
  assert.equal(resolveExpenseSubtype({service:'Outros',subtype:''},before),'');
  assert.equal(resolveExpenseSubtype({service:'Outros'}),'');
  assert.equal(resolveExpenseSubtype({service:'Mecânica'}, {servico:'Mecânica'}),'');
});

test('API cria, retorna, edita e audita subtipo; outro exige descrição',async t=>{
  let stored;
  const audits=[];
  const query=async(sql,params=[])=>{
    if(sql.startsWith('INSERT INTO') && sql.includes('(id,placa,valor,servico')) {
      assert.match(sql,/lancado,subtipo/);
      stored={id:params[0],placa:params[1],valor:params[2],servico:params[3],observacao:params[4],fornecedor:params[5],usuario_id:1,usuario_login:'tester',data_despesa:params[10],subtipo:params[14],revisao:1,origem:'motorista'};
    } else if(sql.includes('SET placa=$2')) {
      assert.match(sql,/subtipo=\$13/);
      stored={...stored,servico:params[3],observacao:params[4],subtipo:params[12],revisao:stored.revisao+1};
    } else if(sql.includes('(lancamento_id, evento')) audits.push(JSON.parse(params[5]));
    if(sql.startsWith('SELECT id,')||sql.startsWith('INSERT INTO')&&sql.includes('(lancamento_id, evento'))return {rows:[]};
    return {rows:stored?[{...stored}]:[]};
  };
  t.mock.method(pool,'connect',async()=>({query,release(){}}));
  const app=express();app.use(express.json());app.use((req,_res,next)=>{req.user={id:1,login:'tester',permissions:{'manutencao-plantao':true}};next();});
  app.use(manutencaoPlantaoRouter);app.use(errorHandler);
  const path='/manutencao-plantao/lancamentos';
  const body={plate:'',withoutVehicle:true,service:'Outros',subtype:'ICMS',source:'motorista',amount:25,supplier:'Fornecedor',expenseDate:'2026-01-01',documentType:'sem_documento',receiptReason:'Pagamento sem nota fiscal'};
  const created=await request(app).post(path).send(body).expect(201);
  assert.equal(created.body.record.subtype,'ICMS');assert.equal(created.body.record.note,'');
  const edited=await request(app).put(`${path}/${created.body.record.id}`).send({...body,subtype:'Estacionamento',version:1}).expect(200);
  assert.equal(edited.body.record.subtype,'Estacionamento');
  assert.equal(audits[0].subtipo,'ICMS');assert.equal(audits[1].subtipo,'Estacionamento');
  const invalid=await request(app).put(`${path}/${created.body.record.id}`).send({...body,subtype:'Elétrica',version:2}).expect(400);
  assert.match(invalid.body.error,/detalhamento/);
  await request(app).put(`${path}/${created.body.record.id}`).send({...body,subtype:'',version:2}).expect(400);
  const custom=await request(app).put(`${path}/${created.body.record.id}`).send({...body,subtype:'',note:'Lavagem do veículo',version:2}).expect(200);
  assert.equal(custom.body.record.subtype,'');assert.equal(custom.body.record.note,'Lavagem do veículo');
});
