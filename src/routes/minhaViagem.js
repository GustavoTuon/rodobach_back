import {operationSnapshot,saveOperationAudit} from '../services/operacaoHistorico.js';
import {progress,validateEvent,portalError} from '../services/portalStops.js';
import { getVeiculosPool } from '../db/pool-veiculos.js';
import { expenseAccess } from '../services/expenseDriverAccess.js';
import { syncDeliveredCargasV2 } from './cargasViagensV2.js';
import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { tableName as t } from '../config.js';
import { requireAdmin } from '../middleware/requireAdmin.js';
import { validateBody } from '../middleware/validate.js';

export const minhaViagemRouter = Router();
const active = "v.situacao IN ('aguardando_cte','em_transito')";
const idSchema = z.string().regex(/^[1-9]\d{0,14}$/);
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const plateSql = alias => "regexp_replace(upper("+alias+".placa_veiculo),'[^A-Z0-9]','','g')";
const visible = () => `($1::boolean OR
  (v.tipo_propriedade='FROTA' AND ${plateSql('v')}=$2 AND (v.motorista_usuario_id IS NULL OR v.motorista_usuario_id=$4))
  OR (v.tipo_propriedade='TERCEIRO' AND $3::integer IS NOT NULL AND
    (v.motorista_usuario_id=$3 OR (v.motorista_usuario_id IS NULL AND EXISTS (
      SELECT 1 FROM ${t('viagens_v2')} a WHERE a.motorista_usuario_id=$3
      AND a.tipo_propriedade='TERCEIRO' AND a.situacao IN ('aguardando_cte','em_transito')
      AND ${plateSql('a')} ~ '^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$'
      AND ${plateSql('a')}=${plateSql('v')})))))`;
async function scope(user) {
  const access = user.expenseProfile === 'motorista' ? await expenseAccess(user) : null;
  return { access, args:[user.admin === true, access?.plate || null, user.expenseProfile === 'terceiro' ? user.id : null,user.id] };
}

export function portalTrip(row, loads) {
  // Deliberate allowlist: never return freight values, bank details or internal documents.
  return { id: String(row.id), numero: row.numero_viagem, placa: row.placa_veiculo,
    motorista: row.motorista, data: row.data, situacao: row.situacao,
    previsao: row.acompanhamento?.previsao || null,
    previsaoCarregamento: row.acompanhamento?.previsaoCarregamento || null,
    itinerario: (row.itinerario || []).map(item => ({ id: item.id })),
    cargas: loads.map(c => ({ id: String(c.id), codigo: c.codigo_carga, cliente: c.cliente,
      clienteFinal: c.cliente_final, origem: c.cidade_origem, ufOrigem: c.uf_origem,
      destino: c.cidade_destino, ufDestino: c.uf_destino, material: c.material, volumes: c.volumes,
      paradas: (c.paradas || []).map(p => ({ tipo: p.tipo_parada, cidade: p.cidade, uf: p.uf,
        cliente: p.cliente, endereco: p.endereco, nf: p.numero_nota_fiscal, volumes: p.volumes, observacoes: p.observacoes })) })) };
}

async function tripFor(user, id, client = pool, lock = false) {
  if (!idSchema.safeParse(String(id)).success) throw fail('Viagem inválida.');
  const { rows } = await client.query(`SELECT v.* FROM ${t('viagens_v2')} v
    WHERE v.id=$5 AND ${active} AND ${visible()} ${lock ? 'FOR UPDATE' : ''}`,
  [...(await scope(user)).args, id]);
  if (!rows[0]) throw fail('Viagem indisponível para este usuário.', 404);
  return rows[0];
}

minhaViagemRouter.get('/minha-viagem', async (req, res, next) => {
  try {
    const {access,args} = await scope(req.user);
    let syncFailed = false;
    try { await syncDeliveredCargasV2(); }
    catch (err) { syncFailed=true; req.log?.warn({err},'Sincronização das entregas indisponível'); }
    const { rows } = await pool.query(`SELECT v.id::text, v.numero_viagem AS numero,
      v.placa_veiculo AS placa, v.tipo_propriedade AS tipo, v.atualizado_em AS revisao, v.motorista, v.situacao, v.motorista_usuario_id AS "usuarioId"
      FROM ${t('viagens_v2')} v WHERE ${active} AND ${visible()}
      ORDER BY v.data DESC, v.id DESC`, args);
    const despesas = access?.plate ? (await pool.query(`SELECT id,servico AS tipo,valor,data_despesa AS data,
      portal_devolucao AS devolucao,observacao,conferido_em AS "conferidoEm",pago,fornecedor FROM ${t('manutencao_plantao')}
      WHERE usuario_id=$1 AND placa=$2 AND excluido_em IS NULL AND servico IN ('Abastecimento','Manutenção')
      ORDER BY criado_em DESC LIMIT 50`,[req.user.id,access.plate])).rows : [];
    res.set('Cache-Control', 'no-store').json({ viagens: rows, access, syncFailed, despesas });
  } catch (error) { next(error); }
});

minhaViagemRouter.get('/minha-viagem/usuarios', requireAdmin, async (_req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT id,login,perfil_despesas AS perfil FROM ${t('usuarios')}
      WHERE ativo=true AND perfil_despesas IN ('motorista','terceiro') ORDER BY login`);
    res.json({ usuarios: rows });
  } catch (error) { next(error); }
});

minhaViagemRouter.put('/minha-viagem/:id/vinculo', requireAdmin,
  validateBody(z.object({ usuarioId: z.number().int().positive().nullable() }).strict()), async (req, res, next) => {
    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      const trip = await tripFor(req.user, req.params.id, client, true);
      const before=await operationSnapshot(client,'viagem',trip.id,true);
      if (req.body.usuarioId) {
        const { rows } = await client.query(`SELECT perfil_despesas FROM ${t('usuarios')} WHERE id=$1 AND ativo=true AND perfil_despesas IN ('motorista','terceiro') FOR SHARE`, [req.body.usuarioId]);
        if (!rows[0]) throw fail('Selecione um motorista ou terceiro ativo.');
        if (rows[0].perfil_despesas !== 'terceiro' || trip.tipo_propriedade !== 'TERCEIRO') throw fail('Uma viagem de terceiro deve ser vinculada a um usuário terceiro.');
      }
      await client.query(`UPDATE ${t('viagens_v2')} SET motorista_usuario_id=$2, atualizado_em=NOW() WHERE id=$1`, [trip.id, req.body.usuarioId]);
      await client.query(`INSERT INTO ${t('viagem_portal_vinculo_historico')}(viagem_id,usuario_anterior_id,usuario_novo_id,alterado_por) VALUES($1,$2,$3,$4)`, [trip.id, trip.motorista_usuario_id, req.body.usuarioId, req.user.id]);
      await saveOperationAudit(client,req,'viagem',trip.id,before,'assignment');
      await client.query('COMMIT'); res.json({ ok: true });
    } catch (error) { if (client) await client.query('ROLLBACK'); next(error); } finally { client?.release(); }
  });

minhaViagemRouter.get('/minha-viagem/:id', async (req, res, next) => {
  try {
    const trip = await tripFor(req.user, req.params.id);
    const {loads,stops}= (await progress(pool,[trip.id])).get(String(trip.id));
    res.set('Cache-Control','no-store').json({ viagem: {...portalTrip(trip,loads),paradasPortal:stops} });
  } catch (error) { next(error); }
});


const eventSchema=z.object({
  id:z.uuid(), chave:z.string().regex(/^[a-f0-9]{32}$/),
  situacao:z.enum(['cheguei','descarga','problema','concluida','canhoto']),
  instante:z.iso.datetime(), relato:z.string().trim().max(500).optional(),
  gps:z.object({latitude:z.number().min(-90).max(90),longitude:z.number().min(-180).max(180)}).nullable().optional(),
  documentoId:idSchema.optional(),foto:z.string().max(1500000).regex(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/).optional()
}).strict();
minhaViagemRouter.post('/minha-viagem/:id/eventos',validateBody(eventSchema),async(req,res,next)=>{
  let db;
  try {
    if(!['motorista','terceiro'].includes(req.user.expenseProfile)) throw portalError('Prévia sem envio.',403);
    const b=req.body;
    if(new Date(b.instante).getTime()>Date.now()+300000)throw portalError('Confira o relógio do celular.',400);
    db=await pool.connect();
    await db.query('BEGIN');
    const trip=await tripFor(req.user,req.params.id,db,true);
    const exists=await db.query(`SELECT id FROM ${t('portal_parada_eventos')} WHERE id=$1 AND usuario_id=$2 AND viagem_id=$3`,[b.id,req.user.id,trip.id]);
    if(!exists.rowCount){
      const {stops}=(await progress(db,[trip.id])).get(String(trip.id));
      const stop=stops.find(s=>s.chave===b.chave);
      const doc=validateEvent(stop,b);
      await db.query(`INSERT INTO ${t('portal_parada_eventos')}
        (id,viagem_id,carga_id,parada,usuario_id,usuario_login,situacao,relato,ocorrido_em,latitude,longitude,documento,foto,viagem_numero,placa)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [b.id,trip.id,stop.cargaId,stop.chave,req.user.id,req.user.login,b.situacao,b.relato,b.instante,b.gps?.latitude,b.gps?.longitude,doc,b.foto,trip.numero_viagem,trip.placa_veiculo]);
    }
    await db.query('COMMIT');res.json({ok:true});
  } catch(error){if(db)await db.query('ROLLBACK');next(error);}finally{db?.release();}
});

minhaViagemRouter.get('/cargas-viagens-v2/contas-portal',async(_req,res,next)=>{
  try{
    const {rows}=await pool.query(`SELECT id,login,perfil_despesas AS perfil FROM ${t('usuarios')} WHERE ativo AND perfil_despesas IN ('terceiro','motorista') ORDER BY login`);
    res.json(rows);
  }catch(e){next(e);}
});

minhaViagemRouter.get('/cargas-viagens-v2/painel-motoristas',async(req,res,next)=>{
  try{
    const {rows}=await pool.query(`SELECT v.id::text,v.numero_viagem AS numero,v.placa_veiculo AS placa,v.motorista,u.login,v.tipo_propriedade AS tipo
      FROM ${t('viagens_v2')} v LEFT JOIN ${t('usuarios')} u ON u.id=v.motorista_usuario_id WHERE ${active} ORDER BY v.data DESC,v.id DESC`);
    const data=await progress(pool,rows.map(r=>r.id));
    const plates=rows.filter(r=>r.tipo==='FROTA').map(r=>(r.placa||'').replace(/[^A-Z0-9]/gi,'').toUpperCase()).filter(Boolean);
    let locations=[];
    if(plates.length)try{
      locations=(await getVeiculosPool().query(`SELECT DISTINCT ON (v.placa) v.placa,m.municipio,m.uf,m.data_hora
        FROM rodobach.veiculos v JOIN LATERAL (SELECT municipio,uf,data_hora FROM rodobach.mensagens_cb
          WHERE veiculo_id=v.veiculo_id AND data_hora<=now() AND municipio IS NOT NULL ORDER BY data_hora DESC LIMIT 1) m ON true
        WHERE regexp_replace(upper(v.placa),'[^A-Z0-9]','','g')=ANY($1::text[]) ORDER BY v.placa,m.data_hora DESC`,[plates])).rows;
    }catch(error){req.log?.warn({err:error},'Telemetria indisponível');}
    const plate=p=>(p||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
    res.json(rows.map(row=>{
      const stops=data.get(row.id).stops;
      const deliveries=stops.filter(s=>s.tipo==='entrega');
      return {...row,local:row.tipo==='FROTA'?locations.find(l=>plate(l.placa)===plate(row.placa)):null,
        total:deliveries.length, concluidas:deliveries.filter(s=>s.entregue||s.evento?.situacao==='concluida').length,
        paradas:stops.map(({cliente,cidade,uf,tipo,evento,entregue})=>({cliente,cidade,uf,tipo,evento,entregue}))};
    }));
  }catch(e){next(e);}
});

minhaViagemRouter.get('/canhotos/portal',async(_req,res,next)=>{
  try{
    const {rows}=await pool.query(`SELECT id,viagem_numero,placa,usuario_login,documento,ocorrido_em,revisao,motivo FROM ${t('portal_parada_eventos')}
      WHERE situacao='canhoto' ORDER BY revisao IS NULL DESC,ordem DESC`);
    res.json(rows);
  }catch(e){next(e);}
});
minhaViagemRouter.get('/canhotos/portal/:id',async(req,res,next)=>{
  try{
    const {rows}=await pool.query(`SELECT foto FROM ${t('portal_parada_eventos')} WHERE id=$1 AND situacao='canhoto'`,[z.uuid().parse(req.params.id)]);
    if(!rows.length)throw portalError('Foto não encontrada.',404);
    res.set('Cache-Control','no-store').json(rows[0]);
  }catch(e){next(e);}
});
minhaViagemRouter.put('/canhotos/portal/:id',validateBody(z.object({revisao:z.enum(['aceito','devolvido']),motivo:z.string().trim().max(300)}).strict()),async(req,res,next)=>{
  try{
    const {revisao,motivo}=req.body;
    if(revisao==='devolvido'&&!motivo)throw portalError('Explique o motivo da devolução.',400);
    const result=await pool.query(`UPDATE ${t('portal_parada_eventos')} SET revisao=$2,motivo=$3,revisado_por=$4,revisado_em=now()
      WHERE id=$1 AND situacao='canhoto' AND revisao IS NULL`,[z.uuid().parse(req.params.id),revisao,motivo,req.user.login]);
    if(!result.rowCount)throw portalError('Imagem já analisada. Atualize a lista.');
    res.json({ok:true});
  }catch(e){next(e);}
});
