import {tableName as t} from '../config.js';

const table=entity=>{
  if(!['carga','viagem'].includes(entity))throw new Error('Entidade de auditoria inválida');
  return t(entity==='carga'?'cargas_v2':'viagens_v2');
};
export async function operationSnapshot(db,entity,id,lock=false){
  const {rows}=await db.query(`SELECT * FROM ${table(entity)} WHERE id=$1${lock?' FOR UPDATE':''}`,[id]);
  if(!rows[0])return null;
  const snapshot={...rows[0]};
  if(entity==='viagem'){
    snapshot.cargas=(await db.query(`SELECT carga_id FROM ${t('viagem_cargas_v2')} WHERE viagem_id=$1 ORDER BY carga_id`,[id])).rows;
  }else{
    snapshot.paradas=(await db.query(`SELECT * FROM ${t('carga_rotas_v2')} WHERE carga_id=$1 ORDER BY ordem,id`,[id])).rows;
    snapshot.documentos=(await db.query(`SELECT * FROM ${t('carga_documentos_v2')} WHERE carga_id=$1 ORDER BY id`,[id])).rows;
  }
  return snapshot;
}
const clean=value=>{
  if(Array.isArray(value))return value.map(clean);
  if(value instanceof Date)return value.toISOString();
  if(value && typeof value==='object')return Object.fromEntries(Object.keys(value).sort().filter(key=>!['id','criado_em','atualizado_em','atualizado_por_id','atualizado_por_login'].includes(key)).map(key=>[key,clean(value[key])]));
  return value;
};
export async function saveOperationAudit(db,req,entity,id,before,event){
  const after=await operationSnapshot(db,entity,id);
  if(JSON.stringify(clean(before))===JSON.stringify(clean(after)))return;
  await db.query(`INSERT INTO ${t('operacao_historico')} (entidade,registro_id,evento,usuario_id,usuario_login,antes,depois)
    VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)`,
  [entity,id,event,req.user?.id || null,req.user?.login || null,JSON.stringify(before),JSON.stringify(after)]);
}
