import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import {pool} from '../src/db/pool.js';
import {clientPool} from '../src/db/clientPool.js';
import {cargasViagensV2Router} from '../src/routes/cargasViagensV2.js';
test('financial trip filter fetches full details only for the matching page',async t=>{
 t.mock.method(pool,'connect',async()=>{throw new Error('sync disabled in test');});
 t.mock.method(clientPool,'query',async()=>{throw new Error('historical loads must not query ERP');});
 const carga={id:4,quitacaoHistorica:{origem:'test'},documentos:[]};
 const queries=[];
 t.mock.method(pool,'query',async(sql,values)=>{
  queries.push({sql,values});
  if(sql.includes('SELECT v.id,'))return {rows:[{id:'1',cargas:[carga]},{id:'2',cargas:[{id:5,bonificacao:true,documentos:[]}]}]};
  assert.match(sql,/WHERE v.id=ANY/);assert.deepEqual(values,[['1']]);
  return {rows:[{id:'1',numero_viagem:'V-1',data:'2026-11-01',cargas:[{...carga,cliente:'Preserved detail'}]}]};
 });
 const app=express();app.use(cargasViagensV2Router);
 const response=await request(app).get('/cargas-viagens-v2/viagens?page=1&pageSize=25&financeiro=quitado');
 assert.equal(response.status,200);assert.equal(response.body.total,1);assert.equal(response.body.items[0].numero,'V-1');
 assert.equal(response.body.items[0].cargas[0].cliente,'Preserved detail');assert.equal(response.body.items[0].financeiro.status,'quitado');
 assert.equal(response.body.items[0].cargas[0].financeiro.status,'quitado');assert.equal(queries.length,2);
});
