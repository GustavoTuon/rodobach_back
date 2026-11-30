import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import {applyCargasListPeriod} from '../src/services/cargasListPeriod.js';
import {cargasViagensV2Router} from '../src/routes/cargasViagensV2.js';
import {pool} from '../src/db/pool.js';
import {clientPool} from '../src/db/clientPool.js';
test('period validates real dates, supports open bounds and includes all of the last day',()=>{
 for(const query of [{dateFrom:'2026-02-30'},{dateTo:'x'},{dateFrom:'2026-11-28',dateTo:'2026-11-20'},{dateFrom:['2026-11-01']}])assert.throws(()=>applyCargasListPeriod(query,'c.data',[],[]),{statusCode:400});
 const values=[],where=[];applyCargasListPeriod({dateTo:'2026-11-28'},'c.data',values,where);
 assert.deepEqual(values,['2026-11-28']);assert.match(where[0],/INTERVAL '1 day'/);
 applyCargasListPeriod({},'c.data',values,where);assert.equal(values.length,1);
});
test('both lists apply dates to total and page queries together with status',async t=>{
 const calls=[];t.mock.method(pool,'query',async(sql,values)=>{calls.push({sql,values});return {rows:[]};});t.mock.method(clientPool,'query',async()=>({rows:[]}));
 const app=express();app.use(cargasViagensV2Router);app.use((error,_req,res,_next)=>res.status(error.statusCode||500).json({error:error.message}));
 for(const [path,alias] of [['cargas','c'],['viagens','v']]){
  calls.length=0;
  await request(app).get(`/cargas-viagens-v2/${path}`).query({page:1,pageSize:25,dateFrom:'2026-11-20',dateTo:'2026-11-28',status:'entregue'}).expect(200);
  const filtered=calls.filter(call=>call.sql.includes(`${alias}.data>=$1::date`));assert.equal(filtered.length,2);
  for(const call of filtered){assert.deepEqual(call.values.slice(0,3),['2026-11-20','2026-11-28','entregue']);assert.ok(call.sql.includes(`${alias}.data<($2::date + INTERVAL '1 day')`));}
  await request(app).get(`/cargas-viagens-v2/${path}`).query({dateFrom:'2026-11-30',dateTo:'2026-11-01'}).expect(400);
 }
});
