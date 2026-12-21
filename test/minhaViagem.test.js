import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { getVeiculosPool } from '../src/db/pool-veiculos.js';
import { config } from '../src/config.js';
import { manutencaoPlantaoRouter } from '../src/routes/manutencaoPlantao.js';
config.veiculosDb.host='127.0.0.1';
import { pool } from '../src/db/pool.js';
import { minhaViagemRouter, portalTrip } from '../src/routes/minhaViagem.js';
import { publicUser } from '../src/services/userSession.js';
import { requireRoutePermission } from '../src/middleware/permissions.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
const appFor = user => {
  const app=express();app.use(express.json());app.use((req,_res,next)=>{req.user=user;next();});
  app.use(requireRoutePermission);app.use(minhaViagemRouter);app.use(manutencaoPlantaoRouter);app.use(errorHandler);return app;
};
const driver={id:7,login:'motorista',expenseProfile:'motorista',telemetryDriverId:'7',permissions:{'minha-viagem':true,'manutencao-plantao':true}};
const trip={id:12,numero_viagem:'V-12',tipo_propriedade:'FROTA',placa_veiculo:'ABC1D23',motorista_usuario_id:7};
const body={service:'Outros',plate:'ABC1D23',amount:12.5};

test('revalida placa pela telemetria ao abrir a viagem e filtra os custos pelo autor',async t=>{
  let plate='ABC1D23';
  t.mock.method(getVeiculosPool(),'query',async()=>({rows:[{id:'7',current_driver_id:'7',placa:plate,observado_em:new Date()}]}));
  t.mock.method(pool,'connect',async()=>{throw new Error('ERP offline');});
  const calls=[];
  t.mock.method(pool,'query',async(sql,args)=>{calls.push({sql,args});return {rows:[]};});
  const app=appFor(driver);
  const result=await request(app).get('/minha-viagem?placa=XYZ1234').expect(200);
  assert.equal(result.body.access.plate,plate);
  assert.equal(result.body.syncFailed,true);
  assert.deepEqual(calls[0].args,[false,plate,null,7]);
  assert.deepEqual(calls[1].args,[7,plate]);
  plate='XYZ1234';
  await request(app).get('/minha-viagem/99').expect(404);
  assert.deepEqual(calls[2].args,[false,plate,null,7,'99']);
  await request(app).get('/minha-viagem/usuarios').expect(403);
  await request(app).put('/minha-viagem/12/vinculo').send({usuarioId:7}).expect(403);
  await request(app).get('/cargas-viagens-v2/viagens/12').expect(403);
});
test('terceiro não herda privilégios nem envia despesas',async()=>{
  const user=publicUser({id:8,login:'terceiro',perfil_despesas:'terceiro',admin:true,perm_viagens:true,perm_manutencao_plantao:true});
  assert.equal(user.admin,false);assert.deepEqual(Object.keys(user.permissions).filter(k=>user.permissions[k]),['minha-viagem']);
  await request(appFor(user)).post('/manutencao-plantao/lancamentos').send(body).expect(403);
  await request(appFor(user)).get('/manutencao-plantao/lancamentos').expect(403);
});
test('resposta exclui valores, dados bancários e documentos internos',()=>{
  const result=portalTrip({...trip,valor_motorista:1500,chave_pix:'segredo',itinerario:[{id:'1-coleta',signature:'segredo'}]},[{id:1,valor_cliente:3000,documentos:[{link:'segredo'}],paradas:[]}]);
  assert.ok(!JSON.stringify(result).includes('segredo'));
  assert.equal(result.valor_motorista,undefined);assert.equal(result.cargas[0].valor_cliente,undefined);
  assert.deepEqual(result.itinerario,[{id:'1-coleta'}]);
});
test('motorista não pode criar outras categorias ou forçar placa alheia',async t=>{
  t.mock.method(getVeiculosPool(),'query',async()=>({rows:[]}));
  const app=appFor(driver);
  for(const service of ['Outros','Descarga','Abastecimento','Manutenção']){
    await request(app).post('/manutencao-plantao/lancamentos').send({...body,service}).expect(403);
  }
});
