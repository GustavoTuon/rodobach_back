import { createHash } from 'node:crypto';
import { tableName as t } from '../config.js';

export const portalError = (message,statusCode=409) => Object.assign(new Error(message),{statusCode});
const signature = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,32);

export async function assignPortal(db,id,input,actor,previous=null) {
  const changed=previous && (previous.placa_veiculo!==input.placa || previous.tipo_propriedade!==input.tipoPropriedade || previous.motorista!==input.motorista);
  const old=previous?.motorista_usuario_id ?? null;
  if (input.portalUserId===undefined && !changed) return;
  const next=input.portalUserId ?? null;
  if(old===next && !changed) return;
  if(next!==null) {
    const profile={FROTA:'motorista',TERCEIRO:'terceiro'}[input.tipoPropriedade];
    if(!profile || !Number.isSafeInteger(next) || !input.placa) throw portalError('Confira o veículo e o perfil da conta.',400);
    const account=await db.query(`SELECT id FROM ${t('usuarios')} WHERE ativo AND id=$1 AND perfil_despesas=$2 FOR SHARE`,[next,profile]);
    if(!account.rows.length) throw portalError('Esta conta não está disponível para o veículo.');
  }
  if(old===next) return;
  await db.query(`UPDATE ${t('viagens_v2')} SET motorista_usuario_id=$2 WHERE id=$1`,[id,next]);
  await db.query(`INSERT INTO ${t('viagem_portal_vinculo_historico')}(viagem_id,usuario_anterior_id,usuario_novo_id,alterado_por) VALUES($1,$2,$3,$4)`,[id,old,next,actor]);
}

export async function routeLoads(db,ids) {
  if(!ids.length)return [];
  const {rows}=await db.query(`SELECT vc.viagem_id,c.id,c.codigo_carga,c.cliente,c.cliente_final,c.cidade_origem,c.uf_origem,
    c.cidade_destino,c.uf_destino,c.material,c.volumes,c.status,
    COALESCE((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.ordem,r.id) FROM ${t('carga_rotas_v2')} r WHERE r.carga_id=c.id),'[]') paradas,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('id',d.id::text,'numero',d.numero_documento,'serie',d.serie_documento,'empresa',d.empresa_documento) ORDER BY d.id)
      FROM ${t('carga_documentos_v2')} d WHERE d.carga_id=c.id AND regexp_replace(upper(d.tipo_documento),'[^A-Z]','','g')='CTE' AND nullif(trim(d.numero_documento),'') IS NOT NULL),'[]') documentos
    FROM ${t('viagem_cargas_v2')} vc JOIN ${t('cargas_v2')} c ON c.id=vc.carga_id
    WHERE vc.viagem_id=ANY($1::bigint[]) AND c.status NOT IN ('cancelado','nao_carregada') ORDER BY c.id`,[ids]);
  return rows;
}

export function stopsFor(c) {
  const make=(suffix,tipo,cliente,cidade,uf,endereco,nf)=>({
    id:c.id+'-'+suffix, cargaId:String(c.id),tipo,cliente,cidade,uf,
    chave:signature([String(c.id),suffix,tipo,cliente,cidade,uf,endereco,nf]),
    documentos:tipo==='entrega'?c.documentos:[], entregue:c.status==='entregue'
  });
  return [make('coleta','coleta',c.cliente,c.cidade_origem,c.uf_origem),
    ...c.paradas.map((p,i)=>make('parada-'+i,p.tipo_parada,p.cliente,p.cidade,p.uf,p.endereco,p.numero_nota_fiscal)),
    make('entrega','entrega',c.cliente_final,c.cidade_destino,c.uf_destino)];
}

export async function progress(db,ids) {
  if(!ids.length)return new Map();
  const loads=await routeLoads(db,ids);
  const {rows}=await db.query(`SELECT DISTINCT ON (viagem_id,parada,coalesce(documento->>'id',''))
    viagem_id,parada,situacao,relato,ocorrido_em AS instante,latitude,longitude,documento,revisao,motivo,ordem
    FROM ${t('portal_parada_eventos')} WHERE viagem_id=ANY($1::bigint[])
    ORDER BY viagem_id,parada,coalesce(documento->>'id',''),ordem DESC`,[ids]);
  const byStop=new Map();
  for(const event of rows){
    const key=event.viagem_id+':'+event.parada;
    if(!byStop.has(key))byStop.set(key,new Map());
    byStop.get(key).set(event.documento?.id ?? '',event);
  }
  const byTrip=new Map(ids.map(id=>[String(id),{loads:[],stops:[]}]));
  for(const load of loads){
    const entry=byTrip.get(String(load.viagem_id));
    entry.loads.push(load);
    for(const stop of stopsFor(load)){
      const events=byStop.get(load.viagem_id+':'+stop.chave);
      stop.evento=events?.get('');
      stop.documentos=stop.documentos.map(doc=>({...doc,envio:events?.get(doc.id)}));
      entry.stops.push(stop);
    }
  }
  return byTrip;
}

export function validateEvent(stop,body) {
  if(!stop)throw portalError('O roteiro mudou. Atualize e confira a parada.');
  if(body.situacao==='canhoto'){
    const doc=stop.documentos.find(d=>d.id===body.documentoId);
    if(!doc || !body.foto)throw portalError('Confira o CT-e e a foto da entrega.');
    if(doc.envio && doc.envio.revisao!=='devolvido')throw portalError('Este canhoto já foi enviado.');
    return {id:doc.id,numero:doc.numero,serie:doc.serie,empresa:doc.empresa};
  }
  if(body.foto || body.documentoId)throw portalError('Envie a imagem pela opção de canhoto.',400);
  if(stop.evento?.situacao==='concluida' || stop.entregue)throw portalError('Parada já concluída.');
  if(body.situacao==='descarga' && stop.tipo!=='entrega')throw portalError('Descarga disponível apenas na entrega.');
  if(body.situacao==='problema' && !body.relato?.trim())throw portalError('Descreva o problema.',400);
  if(stop.evento && new Date(body.instante)<new Date(stop.evento.instante))throw portalError('Já existe uma atualização mais recente.');
  return null;
}
