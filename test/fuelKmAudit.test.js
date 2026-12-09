import test from 'node:test';
import assert from 'node:assert/strict';
import {buildFuelKmAudit} from '../src/services/fuelKmAudit.js';
const period={startDate:'2026-11-01',endDate:'2026-11-30'};
const row=(data,odometro,extra={})=>({data,odometro,placa:'ABC1D23',empresa:'1',id:'1',...extra});
test('ignores launch order within a day and compares daily extrema',()=>{
 const r=buildFuelKmAudit([row('2026-11-01',1200),row('2026-11-01',1000,{id:'2'}),row('2026-11-02',1500),row('2026-11-02',1300,{id:'2'})],period);
 assert.equal(r.alertas.length,0);assert.equal(r.diasComparaveis,1);
});
test('first day compares against history before the requested month across companies',()=>{
 const r=buildFuelKmAudit([row('2026-08-01',1000),row('2026-11-01',2000),row('2026-11-01',300,{empresa:'2',id:'2'})],period);
 assert.equal(r.regressoes,1);assert.equal(r.alertas[0].diferenca,-700);assert.equal(r.alertas[0].anterior.data,'2026-08-01');assert.equal(r.alertas[0].registros.length,2);
});
test('separates missing readings and never treats zero as a clean reference',()=>{
 const r=buildFuelKmAudit([row('2026-10-30',1000),row('2026-11-01',null),row('2026-11-02',900),row('2026-11-03',-1)],period);
 assert.equal(r.semKm,2);assert.equal(r.regressoes,1);assert.equal(r.alertas[1].anterior.data,'2026-10-30');
});
test('isolates plates, retains cycle context and bounds current alerts',()=>{
 const r=buildFuelKmAudit([row('2026-10-01',4000),row('2026-10-02',3000),row('2026-11-01',100,{placa:'XYZ9A88'}),row('2026-11-02',2000,{cicloHodometro:2}),row('2026-12-01',1)],period);
 assert.equal(r.alertas.length,1);assert.equal(r.veiculosComAlerta,1);assert.equal(r.alertas[0].registros[0].cicloHodometro,2);assert.equal(r.semReferencia,1);
});
test('empty selection is not a validated clean fleet',()=>{
 const r=buildFuelKmAudit([],period);assert.equal(r.dias,0);assert.equal(r.diasComparaveis,0);
});
