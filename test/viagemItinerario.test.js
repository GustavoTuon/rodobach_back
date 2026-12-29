import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { pool } from '../src/db/pool.js';
import { cargasViagensV2Router } from '../src/routes/cargasViagensV2.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
const app=express();app.use(express.json());app.use(cargasViagensV2Router);app.use(errorHandler);
const itinerary=[{id:'1-entrega',signature:'{}',reviewed:true,extras:[{id:'extra',catalogId:'42',description:'Envelope',quantity:2}]}];
test('persiste itinerário por viagem e rejeita dados inválidos sem gravar',async t=>{
  const calls=[];
  t.mock.method(pool,'connect',async()=>({release(){},query:async(sql,args=[])=>{if(sql.includes('SET itinerario='))calls.push({sql,args});return {rows:args[0]==='404'?[]:[{id:args[0]}]};}}));
  const response=await request(app).put('/cargas-viagens-v2/viagens/15/itinerario').send({itinerario:itinerary}).expect(200);
  assert.deepEqual(response.body.itinerario,itinerary);
  assert.equal(calls[0].args[0],'15');
  assert.deepEqual(JSON.parse(calls[0].args[1]),itinerary);
  assert.match(calls[0].sql,/SET itinerario=\$2::jsonb/);
  for(const itinerario of [null,{},[...itinerary,...itinerary],[{...itinerary[0],extras:[{...itinerary[0].extras[0],quantity:-1}]}]]){
    await request(app).put('/cargas-viagens-v2/viagens/15/itinerario').send({itinerario}).expect(400);
  }
  assert.equal(calls.length,1);
  await request(app).put('/cargas-viagens-v2/viagens/404/itinerario').send({itinerario:[]}).expect(404);
  await request(app).put('/cargas-viagens-v2/viagens/15/itinerario').send({itinerario:[]}).expect(200);
});
