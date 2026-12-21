import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {pool} from '../src/db/pool.js';
import {config} from '../src/config.js';
import {publicUser,sessionVersion} from '../src/services/userSession.js';
import {driverLogin} from '../src/services/driverProvisioning.js';
import {authRouter} from '../src/routes/auth.js';
import {usuariosRouter} from '../src/routes/usuarios.js';
import {requireAuth} from '../src/middleware/auth.js';
import {requireRoutePermission} from '../src/middleware/permissions.js';
import {getVeiculosPool} from '../src/db/pool-veiculos.js';
import {manutencaoPlantaoRouter} from '../src/routes/manutencaoPlantao.js';
config.veiculosDb.host='127.0.0.1';

test('login normaliza acentos e resolve homônimos sem colisões',()=>{
  const occupied=new Set(['joao.silva','joao.silva2']);
  assert.equal(driverLogin('João da Silva',occupied),'joao.silva3');
  assert.equal(driverLogin('João da Silva',occupied),'joao.silva4');
  assert.throws(()=>driverLogin('   ',occupied));
});
test('primeiro acesso bloqueia API; troca valida senha e revoga token anterior',async t=>{
  let user={id:42,login:'joao.silva',ativo:true,perfil_despesas:'motorista',trocar_senha:true,senha:await bcrypt.hash('Inicial123!',4),atualizado_em:new Date()};
  t.mock.method(pool,'query',async(sql,args)=>{
    if(sql.startsWith('UPDATE')) user={...user,senha:args[1],trocar_senha:false,atualizado_em:new Date()};
    return {rows:[user]};
  });
  const app=express();app.use(express.json());app.use('/api',authRouter);app.use('/api',requireAuth,requireRoutePermission);app.get('/api/manutencao-plantao/lancamentos',(_req,res)=>res.json({ok:true}));
  const token=jwt.sign({id:42,sessionVersion:sessionVersion(user)},config.jwtSecret);
  const auth=`Bearer ${token}`;
  assert.equal((await request(app).get('/api/auth/me').set('Authorization',auth)).body.user.mustChangePassword,true);
  assert.equal((await request(app).get('/api/manutencao-plantao/lancamentos').set('Authorization',auth)).status,403);
  for(const body of [{currentPassword:'wrong',newPassword:'NovaSenha123!'},{currentPassword:'Inicial123!',newPassword:'Inicial123!'}]) {
    assert.equal((await request(app).post('/api/auth/change-password').set('Authorization',auth).send(body)).status,400);
  }
  const changed=await request(app).post('/api/auth/change-password').set('Authorization',auth).send({currentPassword:'Inicial123!',newPassword:'NovaSenha123!'});
  assert.equal(changed.status,200);assert.equal(changed.body.user.mustChangePassword,false);
  assert.equal((await request(app).get('/api/manutencao-plantao/lancamentos').set('Authorization',auth)).status,401);
  assert.equal((await request(app).get('/api/manutencao-plantao/lancamentos').set('Authorization',`Bearer ${changed.body.token}`)).status,200);
  assert.equal((await request(app).get('/api/usuarios').set('Authorization',`Bearer ${changed.body.token}`)).status,403);
});
test('motorista nunca herda privilégios de outras telas',()=>{
  const user=publicUser({perfil_despesas:'motorista',admin:true,perm_viagens:true,perm_custos_veiculos:true});
  assert.equal(user.admin,false);
  assert.deepEqual(Object.keys(user.permissions).filter(key=>user.permissions[key]),['manutencao-plantao','minha-viagem']);
});
test('importação preserva conta vinculada e gera login único com senha temporária',async t=>{
  t.mock.method(getVeiculosPool(),'query',async()=>({rows:[{id:'1',nome:'João Silva'},{id:'2',nome:'João Silva'}]}));
  const inserts=[];
  t.mock.method(pool,'connect',async()=>({release(){},async query(sql,args){
    if(sql.startsWith('SELECT')) return {rows:[{login:'joao.silva',telemetria_motorista_id:'1'}]};
    if(sql.startsWith('INSERT')) inserts.push({sql,args});
    return {rows:[]};
  }}));
  const app=express();app.use(express.json());app.use((req,_res,next)=>{req.user={admin:true};next();});app.use(usuariosRouter);
  const result=await request(app).post('/usuarios/importar-motoristas').send({driverIds:['1','2','2'],initialPassword:'Inicial123!'});
  assert.equal(result.status,201);assert.deepEqual(result.body.skipped,['1']);
  assert.equal(result.body.created[0].login,'joao.silva2');assert.equal(inserts.length,1);
  assert.equal(await bcrypt.compare('Inicial123!',inserts[0].args[1]),true);
  assert.match(inserts[0].sql,/trocar_senha/);assert.ok(!JSON.stringify(result.body).includes('Inicial123!'));
});
test('motorista consulta só seus lançamentos e não abre comprovantes de terceiros',async t=>{
  const calls=[];
  t.mock.method(pool,'query',async(sql,args)=>{calls.push({sql,args});return {rows:sql.includes('comprovante_foto,painel_foto')?[{usuario_id:99}]:[]};});
  const app=express();app.use((req,_res,next)=>{req.user={id:42,expenseProfile:'motorista',permissions:{'manutencao-plantao':true}};next();});app.use(manutencaoPlantaoRouter);
  assert.equal((await request(app).get('/manutencao-plantao/lancamentos')).status,200);
  assert.deepEqual(calls[0].args,[42]);assert.match(calls[0].sql,/usuario_id=\$1/);
  assert.equal((await request(app).get('/manutencao-plantao/lancamentos/55926d25-6e7d-4c22-a36d-747c0402c18a/comprovante')).status,403);
});
