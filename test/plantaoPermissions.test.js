import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import { manutencaoPlantaoRouter } from "../src/routes/manutencaoPlantao.js";
import { usuariosRouter } from "../src/routes/usuarios.js";
import { requireRoutePermission } from "../src/middleware/permissions.js";
import { enforceReadOnly } from "../src/middleware/readOnly.js";
import { publicUser } from "../src/services/userSession.js";
import { pool } from "../src/db/pool.js";
import { clientPool } from "../src/db/clientPool.js";
import { getVeiculosPool } from "../src/db/pool-veiculos.js";
import { config } from "../src/config.js";
import { EXTRA_PERMISSION_COLUMNS } from "../src/services/screenPermissions.js";

const driver={id:42,login:"driver",permissions:{"manutencao-plantao":true}};
const reviewer={id:43,login:"reviewer",permissions:{"conferencia-manutencao":true}};
const id="55926d25-6e7d-4c22-a36d-747c0402c18a";
test('lancador indica reembolso na criacao sem acesso aos controles financeiros',async t=>{
 const original=config.veiculosDb;
 config.veiculosDb={host:'127.0.0.1',port:5432,database:'rodobach_test',user:'rodobach_test',password:'rodobach_test',ssl:false};
 t.after(()=>{config.veiculosDb=original;});
 t.mock.method(getVeiculosPool(),'query',async()=>({rows:[{placa:'ABC1234'}]}));
 t.mock.method(clientPool,'query',async()=>({rows:[]}));
 let row;const writes=[];
 t.mock.method(pool,'connect',async()=>({release(){},async query(sql,params){
  writes.push({sql,params});
  if(sql.includes('SELECT id,('))return {rows:[]};
  if(sql.includes('SET reembolso='))row={...row,reembolso:JSON.parse(params[1])};
  return {rows:[row]};
 }}));
 const body={plate:'ABC1234',amount:10,service:'Outros',supplier:'Oficina',documentType:'sem_documento',receiptReason:'Fornecedor nao emitiu a nota.'};
 for(const expected of [true,false]){
  row={id,placa:'ABC1234',valor:10,usuario_id:42,revisao:1};
  const response=await request(app(driver)).post('/manutencao-plantao/lancamentos').send({...body,reimbursementExpected:expected});
  assert.equal(response.status,201,JSON.stringify(response.body));
  assert.equal(response.body.record.reimbursement.status,expected?'a_cobrar':'nao_aplicavel');
  const audit=writes.filter(x=>x.sql.includes('INSERT INTO')&&x.sql.includes('historico')).at(-1);
  assert.equal(JSON.parse(audit.params[5]).reembolso.status,response.body.record.reimbursement.status);
 }
 const count=writes.length;
 assert.equal((await request(app(driver)).put(`/manutencao-plantao/lancamentos/${id}`).send({...body,version:1,reimbursementExpected:false})).status,400);
 assert.equal((await request(app(driver)).post('/manutencao-plantao/lancamentos').send({...body,reimbursement:{status:'recebido'}})).status,400);
 assert.equal((await request(app({...driver,readOnly:true})).post('/manutencao-plantao/lancamentos').send({...body,reimbursementExpected:true})).status,403);
 assert.equal(writes.length,count);
});
test("cada ação financeira exige permissão própria, inclusive em payload misto",async t=>{
 const connect=t.mock.method(pool,"connect",async()=>{throw new Error("must not connect");});
 const fields={erpDocument:"123",paymentDate:null,posted:true,reimbursement:{status:"nao_aplicavel",customer:"",document:"",receivedDate:null,note:""}};
 const permissions={erpDocument:"lancamento-despesas",paymentDate:"pagamento-despesas",posted:"lancamento-despesas",reimbursement:"reembolso-despesas"};
 for(const [field,value] of Object.entries(fields)) {
   for(const user of [driver,reviewer,{id:44,permissions:{[permissions[field]]:true},expenseProfile:"motorista"}]) {
     assert.equal((await request(app(user)).patch(`/manutencao-plantao/lancamentos/${id}/controle`).send({version:1,[field]:value})).status,403);
   }
   const user={id:44,permissions:{[permissions[field]]:true}};
   const other=["posted","erpDocument"].includes(field) ? "paymentDate" : "posted";
   assert.equal((await request(app(user)).patch(`/manutencao-plantao/lancamentos/${id}/controle`).send({version:1,[field]:value,[other]:fields[other]})).status,403);
   assert.equal((await request(app(user)).patch(`/manutencao-plantao/conferencia/${id}`).send({version:1})).status,403);
 }
 assert.equal(connect.mock.callCount(),0);
});
test("permissões isoladas leem status, comprovantes e histórico pela tela única",async t=>{
 t.mock.method(pool,"query",async sql=>({rows:sql.includes('SELECT evento') ? [] : [{id,usuario_id:99,valor:100,pago:true,lancado:true,conferido_em:new Date(),comprovante_foto:'receipt'}]}));
 for(const key of ['manutencao-plantao','conferencia-manutencao','pagamento-despesas','lancamento-despesas','reembolso-despesas']) {
   const user={id:44,permissions:{[key]:true}};
   const response=await request(app(user)).get('/manutencao-plantao/lancamentos');
   assert.equal(response.status,200);assert.equal(response.body.records[0].paid,true);assert.equal(response.body.records[0].posted,true);assert.equal(response.body.records[0].checked,true);
   for(const endpoint of ['comprovante','historico']) assert.equal((await request(app(user)).get(`/manutencao-plantao/lancamentos/${id}/${endpoint}`)).status,200);
 }
});
test("permissão isolada altera somente seu controle em despesa de outro autor",async t=>{
 const row={id,usuario_id:99,placa:'ABC1234',valor:100,revisao:1,pago:false,lancado:false,justificativa_sem_nota:'Nota não fornecida pelo fornecedor.'};
 const writes=[];
 t.mock.method(pool,'connect',async()=>({release(){},async query(sql,params){writes.push({sql,params});return {rows:[row]};}}));
 for(const [key,body] of [['pagamento-despesas',{paymentDate:null}],['lancamento-despesas',{posted:true}],['reembolso-despesas',{reimbursement:{status:'nao_aplicavel',customer:'',document:'',receivedDate:null,note:''}}]]) {
   const response=await request(app({id:44,permissions:{[key]:true}})).patch(`/manutencao-plantao/lancamentos/${id}/controle`).send({version:1,...body});
   assert.equal(response.status,200,JSON.stringify(response.body));
 }
 assert.equal((await request(app(reviewer)).patch(`/manutencao-plantao/conferencia/${id}`).send({version:1})).status,200);
 assert.equal(writes.filter(x=>x.sql.includes('INSERT INTO') && x.sql.includes('historico')).length,4);
});
function app(user) {const app=express();app.use(express.json());app.use((req,_res,next)=>{req.user=user;next();});app.use(requireRoutePermission);app.use(enforceReadOnly);app.use(manutencaoPlantaoRouter);app.use(usuariosRouter);return app;}
test("pagamento mantém a despesa aguardando conferência e preserva documento financeiro",async t=>{
 const row={id,usuario_id:99,placa:'ABC1234',valor:100,revisao:1,pago:false,lancado:true,documento_erp:'123'};
 t.mock.method(clientPool,'query',async()=>({rows:[{code:'1',company:'1',name:'PIX'}]}));
 t.mock.method(pool,'connect',async()=>({release(){},async query(sql,params){
  if(sql.includes('SET pago=')) {
   assert.doesNotMatch(sql,/conferido_em\s*=/);
   return {rows:[{...row,pago:params[1],lancado:params[2],data_pagamento:params[3],documento_erp:params[7]}]};
  }
  return {rows:[row]};
 }}));
 const response=await request(app({id:44,permissions:{'pagamento-despesas':true}})).patch(`/manutencao-plantao/lancamentos/${id}/controle`).send({version:1,paymentDate:'2026-01-01',paymentMethod:{code:'1',company:'1'}});
 assert.equal(response.status,200);assert.equal(response.body.record.paid,true);
 assert.equal(response.body.record.checked,false);assert.equal(response.body.record.erpDocument,'123');
});
test("motorista não lê nem altera conferência, inclusive por URL direta",async t=>{
 const query=t.mock.method(pool,"query",async()=>{throw new Error("must not query");});
 assert.equal((await request(app(driver)).get("/manutencao-plantao/conferencia")).status,403);
 assert.equal((await request(app(driver)).patch(`/manutencao-plantao/conferencia/${id}`)).status,403);
 assert.equal((await request(app({id:100,permissions:{}})).get('/manutencao-plantao/placas/ABC1234/pneus')).status,403);
 assert.equal((await request(app(reviewer)).post("/manutencao-plantao/lancamentos").send({})).status,403);
 assert.equal(query.mock.callCount(),0);
});
test("cadastro de custos lista todos os autores, conferência exige permissão própria",async t=>{
 const query=t.mock.method(pool,"query",async()=>({rows:[]}));
 assert.equal((await request(app(driver)).get("/manutencao-plantao/lancamentos?usuario_id=43")).status,200);
 assert.match(query.mock.calls[0].arguments[0],/WHERE excluido_em IS NULL/);
 assert.doesNotMatch(query.mock.calls[0].arguments[0],/WHERE usuario_id/);
 assert.deepEqual(query.mock.calls[0].arguments[1],[null]);
 assert.equal((await request(app(reviewer)).get("/manutencao-plantao/conferencia")).status,200);
});
test("cadastro consulta comprovante e histórico de outro autor sem liberar usuários sem acesso",async t=>{
 t.mock.method(pool,"query",async sql=>({rows:sql.includes('SELECT evento') ? [] : [{usuario_id:99,comprovante_foto:'receipt'}]}));
 for (const endpoint of ['comprovante','historico']) {
   assert.equal((await request(app(driver)).get(`/manutencao-plantao/lancamentos/${id}/${endpoint}`)).status,200);
   assert.equal((await request(app({id:100,permissions:{}})).get(`/manutencao-plantao/lancamentos/${id}/${endpoint}`)).status,403);
 }
});
test("mutação exige versão válida e acesso somente consulta bloqueia alterações",async t=>{
 const connect=t.mock.method(pool,"connect",async()=>{throw new Error("must not connect");});
 assert.equal((await request(app(reviewer)).patch(`/manutencao-plantao/conferencia/${id}`).send({usuario_id:42})).status,400);
 assert.equal((await request(app({...reviewer,readOnly:true})).patch(`/manutencao-plantao/conferencia/${id}`).send({version:1})).status,403);
 assert.equal((await request(app(driver)).delete(`/manutencao-plantao/lancamentos/${id}`).send({version:1,reason:""})).status,400);
 assert.equal(connect.mock.callCount(),0);
});
test("criação valida frota e não aceita autoria enviada pelo navegador",async t=>{
 const originalVeiculosDb=config.veiculosDb;
 config.veiculosDb={host:"127.0.0.1",port:5432,database:"rodobach_test",user:"rodobach_test",password:"rodobach_test",ssl:false};
 t.after(()=>{config.veiculosDb=originalVeiculosDb;});
 t.mock.method(getVeiculosPool(),"query",async()=>({rows:[{placa:"ABC1234"}]}));
 t.mock.method(clientPool,"query",async()=>({rows:[]}));
 const connect=t.mock.method(pool,"connect",async()=>{throw new Error("must not connect");});
 const body={plate:"ABC1234",amount:10,service:"Borracharia",supplier:"Oficina sem cadastro"};
 assert.equal((await request(app(driver)).post("/manutencao-plantao/lancamentos").send({...body,authorId:43})).status,400);
 assert.equal((await request(app(driver)).post("/manutencao-plantao/lancamentos").send({...body,plate:"XYZ1234"})).status,400);
 assert.equal((await request(app(driver)).post("/manutencao-plantao/lancamentos").send({...body,expenseDate:"2026-02-30"})).status,400);
 assert.equal((await request(app(driver)).post("/manutencao-plantao/lancamentos").send({...body,expenseDate:"2099-01-01"})).status,400);
 assert.equal(connect.mock.callCount(),0);
});
test("Painel TV é independente e permissões públicas não usam fallback",async()=>{
 const isolated=express();let permissions={"status-carga":true};
 isolated.use((req,_res,next)=>{req.user={permissions};next();});isolated.use(requireRoutePermission);isolated.get("*",(_req,res)=>res.sendStatus(200));
 assert.equal((await request(isolated).get("/frota/painel-tv")).status,403);
 permissions={"painel-tv":true};assert.equal((await request(isolated).get("/frota/painel-tv")).status,200);
 const user=publicUser({perm_status_carga:true,perm_painel_tv:false,perm_manutencao_plantao:true,perm_conferencia_manutencao:false});
 assert.equal(user.permissions["painel-tv"],false);assert.equal(user.permissions["manutencao-plantao"],true);assert.equal(user.permissions["conferencia-manutencao"],false);
});
test("admin salva e lê as novas permissões; usuário comum não altera permissões",async t=>{
 const query=t.mock.method(pool,"query",async()=>({rows:[{id:42,perm_conferencia_manutencao:true}]}));
 const admin=app({id:1,login:"admin",admin:true});
 const body={perm_painel_tv:false,perm_manutencao_plantao:true,perm_conferencia_manutencao:true};
 assert.equal((await request(app(driver)).put("/usuarios/42").send(body)).status,403);
 assert.equal((await request(admin).put("/usuarios/42").send(body)).status,200);
 assert.match(query.mock.calls[0].arguments[0],/perm_painel_tv = \$1/);
 assert.deepEqual(query.mock.calls[0].arguments[1].slice(0,3),[false,true,true]);
 assert.equal((await request(admin).get("/usuarios")).status,200);
 assert.match(query.mock.calls[1].arguments[0],/perm_conferencia_manutencao/);
 assert.equal((await request(admin).post("/usuarios").send({login:"test-fixture",senha:"password-1234",...body})).status,201);
 const [sql,params]=query.mock.calls[2].arguments;assert.match(sql,/\$36/);assert.equal(params.length,35+EXTRA_PERMISSION_COLUMNS.length);
 assert.deepEqual(params.slice(33,33+EXTRA_PERMISSION_COLUMNS.length),EXTRA_PERMISSION_COLUMNS.map(column=>body[column]===true));
 assert.deepEqual(params.slice(-2),["colaborador",null]);
});

test('multiple financial links persist together, preserve payment and are audited',async t=>{
 let row={id,usuario_id:99,placa:'ABC1234',valor:100,revisao:1,pago:false,lancado:false,documento:'NF-99',documento_erp:'',documentos_erp:[]};
 const writes=[];
 t.mock.method(pool,'connect',async()=>({release(){},async query(sql,params){
  writes.push({sql,params});
  if(sql.includes('SET pago='))row={...row,lancado:params[2],documento_erp:params[7],revisao:2};
  if(sql.includes('SET documentos_erp='))row={...row,documentos_erp:JSON.parse(params[1]),documento_erp:params[2]};
  return {rows:[row]};
 }}));
 t.mock.method(clientPool,'query',async(_sql,p)=>({rows:[{company:p[0],series:p[1],number:p[2],installment:p[3],supplierCode:p[4],amount:50,plate:p[5]}]}));
 const docs=['123','124'].map(number=>({company:'1',series:'A',number,installment:'1',supplierCode:'7'}));
 const user={id:44,permissions:{'lancamento-despesas':true}};
 const url=`/manutencao-plantao/lancamentos/${id}/controle`;
 const response=await request(app(user)).patch(url).send({version:1,posted:true,erpDocuments:docs});
 assert.equal(response.status,200);assert.equal(response.body.record.erpDocuments.length,2);
 assert.equal(response.body.record.erpDocument,'123, 124');assert.equal(response.body.record.paid,false);assert.equal(response.body.record.checked,false);
 const audit=writes.find(x=>x.sql.includes('INSERT INTO')&&x.sql.includes('historico'));
 assert.equal(JSON.parse(audit.params[5]).documentos_erp.length,2);
 assert.equal((await request(app(user)).patch(url).send({version:1,erpDocuments:[]})).status,409);
 assert.equal((await request(app(user)).patch(url).send({version:2,erpDocument:'999'})).status,409);
 const cleared=await request(app(user)).patch(url).send({version:2,erpDocuments:[]});
 assert.equal(cleared.status,200);assert.deepEqual(cleared.body.record.erpDocuments,[]);
 assert.equal(cleared.body.record.erpDocument,'');
 assert.equal((await request(app(reviewer)).patch(url).send({version:2,erpDocuments:docs})).status,403);
});

test("documento financeiro é salvo e auditado sem conferir ou pagar",async t=>{
 const row={id,usuario_id:99,placa:'ABC1234',valor:100,revisao:1,pago:false,lancado:false,documento:'NF-99',documento_erp:''};
 const writes=[];
 t.mock.method(pool,'connect',async()=>({release(){},async query(sql,params){
  writes.push({sql,params});
  if(sql.includes('SET pago=')) return {rows:[{...row,lancado:params[2],documento_erp:params[7]}]};
  return {rows:[row]};
 }}));
 const response=await request(app({id:44,permissions:{'lancamento-despesas':true}})).patch(`/manutencao-plantao/lancamentos/${id}/controle`).send({version:1,posted:true,erpDocument:' 123 '});
 assert.equal(response.status,200);
 assert.equal(response.body.record.erpDocument,'123');assert.equal(response.body.record.document,'NF-99');
 assert.equal(response.body.record.paid,false);assert.equal(response.body.record.checked,false);
 const audit=writes.find(x=>x.sql.includes('INSERT INTO') && x.sql.includes('historico'));
 assert.equal(JSON.parse(audit.params[5]).documento_erp,'123');
});
test("busca financeira exige permissão e usa consulta parametrizada",async t=>{
 const query=t.mock.method(clientPool,'query',async()=>({rows:[]}));
 assert.equal((await request(app(driver)).get('/manutencao-plantao/documentos-erp?q=123')).status,403);
 const user={id:44,permissions:{'lancamento-despesas':true}};
 assert.equal((await request(app(user)).get('/manutencao-plantao/documentos-erp?q=x')).status,400);
 assert.equal(query.mock.callCount(),0);
 const response=await request(app(user)).get('/manutencao-plantao/documentos-erp').query({q:"123'",plate:"ABC-1234",series:"A"});
 assert.equal(response.status,200);assert.deepEqual(query.mock.calls[0].arguments[1],["123'","ABC1234","A"]);
});

test("conferência salva vínculo e reversão preserva controles com auditoria",async t=>{
 let row={id,usuario_id:99,placa:'ABC1234',valor:100,revisao:1,pago:true,lancado:false,documento:'NF-99',documento_erp:'',comprovante_foto:'receipt'};
 const writes=[];
 t.mock.method(pool,'connect',async()=>({release(){},async query(sql,params){
  writes.push({sql,params});
  if(sql.includes('SET conferido_por=$2')) row={...row,conferido_por:params[1],conferido_login:params[2],conferido_em:new Date(),documento_erp:params[3],lancado:params[4],revisao:row.revisao+1};
  if(sql.includes('SET conferido_por=NULL')) row={...row,conferido_por:null,conferido_login:null,conferido_em:null,revisao:row.revisao+1};
  return {rows:[row]};
 }}));
 const url=`/manutencao-plantao/conferencia/${id}`;
 let response=await request(app(reviewer)).patch(url).send({version:1,posted:true,erpDocument:'123'});
 assert.equal(response.status,200);assert.equal(response.body.record.checked,true);assert.equal(response.body.record.erpDocument,'123');
 assert.equal((await request(app(reviewer)).patch(url).send({version:1,checked:false})).status,409);
 assert.equal((await request(app(driver)).patch(url).send({version:2,checked:false})).status,403);
 assert.equal((await request(app({...reviewer,readOnly:true})).patch(url).send({version:2,checked:false})).status,403);
 response=await request(app(reviewer)).patch(url).send({version:2,checked:false});
 assert.equal(response.status,200);assert.equal(response.body.record.checked,false);assert.equal(response.body.record.paid,true);assert.equal(response.body.record.posted,true);assert.equal(response.body.record.erpDocument,'123');
 const audit=writes.filter(x=>x.sql.includes('INSERT INTO')&&x.sql.includes('historico')).at(-1);
 assert.equal(audit.params[1],'uncheck');assert.ok(JSON.parse(audit.params[4]).conferido_em);assert.equal(JSON.parse(audit.params[5]).conferido_em,null);
});

test('reembolso busca complementar com placa e data da despesa e exige permissao propria',async t=>{
 const local=t.mock.method(pool,'query',async()=>({rows:[{placa:'ABC1234',date:'2026-11-14'}]}));
 const erp=t.mock.method(clientPool,'query',async()=>({rows:[{company:'1',series:'1',code:'12',number:'12'}]}));
 const url=`/manutencao-plantao/reembolsos/${id}/documentos?number=12`;
 assert.equal((await request(app(reviewer)).get(url)).status,403);
 assert.equal(local.mock.callCount(),0);
 const user={id:44,permissions:{'reembolso-despesas':true}};
 const response=await request(app(user)).get(url);
 assert.equal(response.status,200);
 assert.equal(response.body.ctes[0].number,'12');
 assert.deepEqual(erp.mock.calls[0].arguments[1],['ABC1234','2026-11-14','12',null,null,null,'']);
 await request(app(user)).get(url+'&series=2').expect(200);
 assert.deepEqual(erp.mock.calls.at(-1).arguments[1],['ABC1234','2026-11-14','12',null,null,null,'2']);
 await request(app(user)).get(url+'&series='+ 'X'.repeat(21)).expect(400);
 await request(app(user)).get(url+'&series=1&series=2').expect(400);

 assert.equal((await request(app(user)).get(url.replace('number=12','number=invalid'))).status,400);
});

test('reembolso rejeita vinculo de outro veiculo ou periodo antes de salvar',async t=>{
 const row={id,usuario_id:99,placa:'ABC1234',valor:100,revisao:1,data_despesa:'2026-11-14'};
 const writes=[];
 t.mock.method(pool,'connect',async()=>({release(){},async query(sql){writes.push(sql);return {rows:[row]};}}));
 t.mock.method(clientPool,'query',async()=>({rows:[]}));
 const response=await request(app({id:44,permissions:{'reembolso-despesas':true}})).patch(`/manutencao-plantao/lancamentos/${id}/controle`).send({version:1,reimbursement:{status:'cobrado',customer:'Cliente',document:'CT-e 12',erpDocument:{company:'1',series:'1',code:'12'}}});
 assert.equal(response.status,400);
 assert.ok(writes.includes('ROLLBACK'));
 assert.equal(writes.some(sql=>sql.includes('SET reembolso=')),false);
});

test('admin corrige valor pago e conferido com auditoria e controle de versao',async t=>{
 const before={id,placa:'ABC1234',valor:180,revisao:2,pago:true,conferido_em:'2026-11-19T12:00:00Z',conferido_login:'Conferente',documento_erp:'100, 101'};
 const writes=[];
 t.mock.method(pool,'connect',async()=>({release(){},async query(sql,params){
  writes.push({sql,params});
  if(sql.includes('SET valor=$2'))return {rows:[{...before,valor:params[1],revisao:3}]};
  return {rows:[before]};
 }}));
 const url=`/manutencao-plantao/lancamentos/${id}/corrigir-valor`,body={version:2,amount:200,reason:'Valor digitado incorretamente'};
 for(const user of [driver,reviewer,{id:1,admin:true,readOnly:true},{id:1,admin:true,expenseProfile:'motorista'}])await request(app(user)).patch(url).send(body).expect(403);
 assert.equal(writes.length,0);
 const admin={id:1,login:'Admin',admin:true};
 for(const invalid of [{...body,reason:' '},{...body,amount:0},{...body,amount:1.234},{...body,paid:false}])await request(app(admin)).patch(url).send(invalid).expect(400);
 await request(app(admin)).patch(url).send({...body,version:1}).expect(409);
 await request(app(admin)).patch(url).send({...body,amount:180}).expect(400);
 const response=await request(app(admin)).patch(url).send(body).expect(200);
 assert.equal(response.body.record.amount,200);assert.equal(response.body.record.paid,true);assert.equal(response.body.record.checkedBy,'Conferente');assert.equal(response.body.record.erpDocument,'100, 101');
 const audit=writes.find(x=>x.sql.includes('INSERT INTO')&&x.sql.includes('historico'));
 assert.equal(audit.params[1],'correct_amount');assert.equal(audit.params[2],1);assert.equal(audit.params[3],'Admin');
 assert.equal(JSON.parse(audit.params[4]).valor,180);assert.equal(JSON.parse(audit.params[5]).valor,200);assert.equal(JSON.parse(audit.params[5]).justificativa_correcao,body.reason);
 assert.equal(writes.filter(x=>x.sql.startsWith('UPDATE')).length,1);
});

test('ERP determina recebimento mesmo quando cliente envia status manual',async t=>{
 let row={id,usuario_id:99,placa:'ABC1234',valor:100,revisao:1,data_despesa:'2026-11-14',pago:true};
 t.mock.method(pool,'connect',async()=>({release(){},async query(sql,params){
  if(sql.includes('SET reembolso='))row={...row,reembolso:JSON.parse(params[1])};
  return {rows:[row]};
 }}));
 let paid=false;
 t.mock.method(clientPool,'query',async sql=>({rows:sql.includes('WITH docs AS')?[{id,paid,date:paid?'2026-11-23':null}]:[{company:'1',series:'1',code:'12',number:'12',customerName:'Cliente ERP'}]}));
 const user={id:44,permissions:{'reembolso-despesas':true}};
 const body={version:1,reimbursement:{status:'recebido',customer:'Cliente',document:'CT-e 12',receivedDate:'2026-11-22',erpDocument:{company:'1',series:'1',code:'12'}}};
 let response=await request(app(user)).patch(`/manutencao-plantao/lancamentos/${id}/controle`).send(body).expect(200);
 assert.equal(response.body.record.reimbursement.status,'cobrado');
 assert.equal(response.body.record.reimbursement.receivedDate,null);
 paid=true;body.reimbursement.status='cobrado';body.reimbursement.receivedDate=null;
 response=await request(app(user)).patch(`/manutencao-plantao/lancamentos/${id}/controle`).send(body).expect(200);
 assert.equal(response.body.record.reimbursement.status,'recebido');
 assert.equal(response.body.record.reimbursement.receivedDate,'2026-11-23');
 assert.equal(response.body.record.paid,true);
});

test('sem veiculo exige escolha explicita e restringe tipos e perfil',async t=>{
 let row;const writes=[];
 t.mock.method(pool,'connect',async()=>({release(){},async query(sql,params){
  writes.push({sql,params});
  if(sql.includes('SELECT id,('))return {rows:[]};
  if(sql.includes('INSERT INTO')&&sql.includes('RETURNING *'))row={id:params[0],placa:params[1],valor:params[2],servico:params[3],usuario_id:42,revisao:1};
  return {rows:[row]};
 }}));
 const erp=t.mock.method(clientPool,'query',async()=>{throw new Error('Nao deve consultar veiculo no ERP');});
 const body={plate:'',withoutVehicle:true,amount:10,service:'Outros',supplier:'Fornecedor geral',documentType:'sem_documento',receiptReason:'Fornecedor nao emitiu a nota.',note:'Material de escritorio'};
 for(const service of ['Outros']){
  const result=await request(app(driver)).post('/manutencao-plantao/lancamentos').send({...body,service}).expect(201);
  assert.equal(result.body.record.plate,'');assert.equal(result.body.record.withoutVehicle,true);assert.equal(result.body.record.trip,null);
 }
 assert.equal(erp.mock.callCount(),0);
 for(const change of [{withoutVehicle:false},{plate:'ABC1234'},{service:'Abastecimento'},{service:'Descarga'},...['Manutenção','Mecânica','Elétrica','Borracharia'].map(service=>({service})),{trip:{company:'1',number:'880'}},{tireFireNumber:'123'},{odometer:100}]){
  await request(app(driver)).post('/manutencao-plantao/lancamentos').send({...body,...change}).expect(400);
 }
 await request(app({...driver,expenseProfile:'motorista'})).post('/manutencao-plantao/lancamentos').send(body).expect(403);
 assert.ok(writes.some(w=>w.sql.includes('historico')&&JSON.parse(w.params[5]).placa===''));
});


test('devolução preserva pagamento, audita abertura e baixa e impede duplicidade',async t=>{
  const path='/manutencao-plantao/lancamentos/'+id+'/pendencia';
  const finance={id:47,login:'financeiro',permissions:{'pagamento-despesas':true}};
  const admin={id:48,login:'admin',admin:true,permissions:{}};
  const body={version:1,driver:'Motorista teste',paidAmount:500.1,correctAmount:350.09,reason:'Pago a mais'};
  const receipt={version:2,receivedDate:'2026-01-03',method:'PIX'};
  let row={id,revisao:1,pago:false,valor:'350.09',data_pagamento:'2026-01-02',forma_pagamento_nome:'PIX'};
  const history=[];
  t.mock.method(pool,'connect',async()=>({release(){},async query(sql,params){
    if(sql.includes('SET pendencia_devolucao=')){
      assert.doesNotMatch(sql,/\b(valor|data_pagamento|pago)\s*=/);
      row={...row,revisao:row.revisao+1,pendencia_devolucao:JSON.parse(params[1])};
    }
    if(sql.includes('INSERT INTO') && sql.includes('historico'))history.push(params);
    return {rows:[row]};
  }}));
  for(const user of [driver,reviewer,{...finance,readOnly:true},{...finance,expenseProfile:'motorista'}]){
    await request(app(user)).post(path).send(body).expect(403);
    await request(app(user)).patch(path+'/baixa').send(receipt).expect(403);
  }
  const client=request(app(finance));
  await client.post(path).send(body).expect(409);
  row.pago=true;
  await client.post(path).send({...body,correctAmount:510}).expect(400);
  const opened=await client.post(path).send(body).expect(200);
  assert.equal(opened.body.record.repayment.amount,150.01);
  assert.equal(opened.body.record.repayment.openedBy.login,finance.login);
  await client.post(path).send({...body,version:2}).expect(409);
  await client.patch(path+'/baixa').send({...receipt,version:1}).expect(409);
  await client.patch(path+'/baixa').send({...receipt,receivedDate:'2026-01-01'}).expect(400);
  await client.patch(path+'/baixa').send({...receipt,receivedDate:'2999-01-01'}).expect(400);
  const closed=await request(app(admin)).patch(path+'/baixa').send(receipt).expect(200);
  assert.equal(closed.body.record.repayment.settledBy.login,admin.login);
  assert.equal(closed.body.record.repayment.openedBy.login,finance.login);
  assert.equal(closed.body.record.amount,350.09);
  assert.equal(closed.body.record.paid,true);
  await client.patch(path+'/baixa').send({...receipt,version:3}).expect(409);
  assert.deepEqual(history.map(h=>[h[1],h[3]]),[['open_repayment','financeiro'],['settle_repayment','admin']]);
  assert.equal(JSON.parse(history[1][4]).pendencia_devolucao.status,'open');
  assert.equal(JSON.parse(history[1][5]).pendencia_devolucao.status,'settled');
});


test('consulta de motoristas para devolução exige acesso financeiro e limita os dados',async t=>{
  const path='/manutencao-plantao/motoristas-devolucao';
  const query=t.mock.method(clientPool,'query',async()=>({rows:[{name:'Teste',code:'1',linked:true}]}));
  const finance=request(app({permissions:{'pagamento-despesas':true}}));
  await request(app(reviewer)).get(path).query({q:'Teste'}).expect(403);
  await finance.get(path).query({plate:'invalida'}).expect(400);
  await finance.get(path).expect(200,[]);
  await finance.get(path).query({plate:'lxg1j87',q:' teste '}).expect(200);
  assert.equal(query.mock.calls.length,1);
  const [sql,params]=query.mock.calls[0].arguments;
  assert.deepEqual(params,['teste','LXG1J87']);
  assert.match(sql,/SELECT code,name,linked FROM drivers/);
  assert.match(sql,/ORDER BY linked DESC/);
});
