import {createHash} from 'node:crypto';
import {clientPool} from '../db/clientPool.js';
import {pool} from '../db/pool.js';
import {tableName} from '../config.js';
import {registerMaintenance, canAdvanceMaintenance} from './maintenanceRegistration.js';

export const VEHICLE_ENGINES = {RXO6C18:'CUMMINS',RXW7J14:'MAN',RYI6H21:'MAN',RAA8G18:'MAN',RAA8G58:'MAN'};
export const MAINTENANCE_PRODUCTS = {
  1969:{engine:'MAN',component:'combustivel',label:'Filtro de combustível'},
  1970:{engine:'MAN',component:'separador',label:'Filtro separador / Raccor'},
  1971:{engine:'MAN',component:'filtro_oleo',label:'Filtro de óleo'},
  1967:{engine:'CUMMINS',component:'combustivel',label:'Filtro de combustível'},
  2390:{engine:'CUMMINS',component:'separador',label:'Filtro separador / Raccor'},
  1966:{engine:'CUMMINS',component:'filtro_oleo',label:'Filtro de óleo'},
  2391:{component:'ar_condicionado',label:'Filtro de ar-condicionado'},
  1968:{component:'ar',label:'Filtro de ar'},
  2360:{component:'secador',label:'Filtro secador do freio'},
  2392:{engine:'MAN',component:'oleo',label:'Óleo do motor 10W40'},
  2388:{engine:'CUMMINS',component:'oleo',label:'Óleo do motor 15W40'},
};
const plate = value => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g,'');
const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
const fail = (message,status=400) => Object.assign(new Error(message),{status});
const today = () => new Date().toLocaleDateString('en-CA',{timeZone:'America/Sao_Paulo'});
const validDate = value => typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10)===value;
export function reviewPeriod(input={}) {
  const fim=input.fim||today();
  if(!validDate(fim))throw fail('Data final inválida.');
  const inicio=input.inicio||new Date(Date.parse(fim)-90*86400000).toISOString().slice(0,10);
  if(!validDate(inicio)||!validDate(fim)||inicio>fim||(Date.parse(fim)-Date.parse(inicio))/86400000>366) throw fail('Informe um período válido de até 366 dias.');
  return {inicio,fim};
}
export function matchingProductPlans(item, plans) {
  const component=MAINTENANCE_PRODUCTS[item.codigo]?.component;
  return plans.filter(plan=>{
    if(!plan.ativo||plan.tipo_controle!=='km'||Number(plan.intervalo_km)<=0||plate(plan.placa)!==plate(item.placa))return false;
    const title=normalize(plan.titulo);
    if(component==='oleo')return /troca.*oleo/.test(title)&&!/filtro|intermedi|cambio|diferencial/.test(title);
    if(['combustivel','separador','filtro_oleo'].includes(component))return /filtro/.test(title)&&/intermedi/.test(title);
    if(component==='ar')return /filtro.*ar/.test(title)&&!/condicionado/.test(title);
    if(component==='ar_condicionado')return /ar.*condicionado/.test(title);
    if(component==='secador')return /secador/.test(title);
    return false;
  });
}
export function candidateIssue(item) {
  const product=MAINTENANCE_PRODUCTS[item.codigo];
  if(!product||!VEHICLE_ENGINES[plate(item.placa)])return 'Produto ou veículo fora do mapeamento.';
  if(product.engine && product.engine!==VEHICLE_ENGINES[plate(item.placa)])return 'Produto incompatível com o motor cadastrado.';
  if(!Number.isFinite(Number(item.quantidade))||Number(item.quantidade)<=0)return 'Quantidade inválida ou estorno.';
  if(!Number.isSafeInteger(Number(item.km))||Number(item.km)<=0)return 'KM ausente ou inválido na OS. Corrija no ERP.';
  if(!validDate(item.data)||item.data>today())return 'Data ausente, inválida ou futura.';
  if(item.placas_os.length!==1||plate(item.placas_os[0])!==plate(item.placa))return 'OS com placas divergentes; o KM do cabeçalho não pode ser atribuído ao item.';
  return null;
}
export function productFingerprint(item) {
  return createHash('sha256').update(JSON.stringify(item)).digest('hex');
}
export async function loadProductOrders({inicio,fim,chave},erp=clientPool) {
  const {rows}=await erp.query(`SELECT
    json_build_array(i.empresaoep,i.serieoep,i.codigooep,i.fornecedoroep,i.sequenciaoep)::text chave,
    json_build_array(o.empresaose,o.serieose,o.codigoose,o.fornecedorose)::text chave_os,
    o.codigoose numero,o.serieose serie,o.empresaose empresa,
    regexp_replace(upper(COALESCE(NULLIF(trim(i.veiculooep),''),o.veiculoose)),'[^A-Z0-9]','','g') placa,
    to_char(COALESCE(o.dataentradaose,o.dataemissaoose),'YYYY-MM-DD') AS data,
    o.kilometragematualveiculoose km,i.produtooep codigo,i.quantidadeoep quantidade,
    ARRAY(SELECT DISTINCT regexp_replace(upper(v.placa),'[^A-Z0-9]','','g') FROM (
      SELECT o.veiculoose placa UNION ALL
      SELECT p.veiculooep FROM frotas.ordensservicosexternaprodutos p WHERE (p.empresaoep,p.serieoep,p.codigooep,p.fornecedoroep)=(o.empresaose,o.serieose,o.codigoose,o.fornecedorose)
      UNION ALL SELECT s.veiculooes FROM frotas.ordensservicosexternaservicos s WHERE (s.empresaoes,s.serieoes,s.codigooes,s.fornecedoroes)=(o.empresaose,o.serieose,o.codigoose,o.fornecedorose)
    ) v WHERE nullif(trim(v.placa),'') IS NOT NULL ORDER BY 1) placas_os
    FROM frotas.ordensservicosexternaprodutos i JOIN frotas.ordensservicosexterna o
    ON (o.empresaose,o.serieose,o.codigoose,o.fornecedorose)=(i.empresaoep,i.serieoep,i.codigooep,i.fornecedoroep)
    WHERE i.produtooep=ANY($1::int[])
    AND regexp_replace(upper(COALESCE(NULLIF(trim(i.veiculooep),''),o.veiculoose)),'[^A-Z0-9]','','g')=ANY($2::text[])
    AND COALESCE(o.dataentradaose,o.dataemissaoose)::date BETWEEN $3::date AND $4::date
    AND ($5::text IS NULL OR json_build_array(i.empresaoep,i.serieoep,i.codigooep,i.fornecedoroep,i.sequenciaoep)::text=$5)
    ORDER BY COALESCE(o.dataentradaose,o.dataemissaoose) DESC,i.empresaoep,i.serieoep,i.codigooep,i.fornecedoroep,i.sequenciaoep LIMIT 501`,
  [Object.keys(MAINTENANCE_PRODUCTS).map(Number),Object.keys(VEHICLE_ENGINES),inicio,fim,chave||null]);
  return rows;
}
export async function listProductReviews(input={}, {db=pool,load=loadProductOrders}={}) {
  const period=reviewPeriod(input), items=await load(period);
  const plans=(await db.query(`SELECT id,placa,titulo,tipo_controle,intervalo_km,km_proximo_envio,ativo FROM ${tableName('automacao_mensagem_manutencao')} WHERE regexp_replace(upper(placa),'[^A-Z0-9]','','g')=ANY($1::text[]) ORDER BY id`,[Object.keys(VEHICLE_ENGINES)])).rows;
  const done=(await db.query(`SELECT chave,fingerprint,registro_id,confirmado_em FROM ${tableName('manutencao_produtos_erp')} WHERE chave=ANY($1::text[])`,[items.map(i=>i.chave)])).rows;
  return {...period,temMais:items.length>500,items:items.slice(0,500).map(item=>{
    const previous=done.find(d=>d.chave===item.chave), fingerprint=productFingerprint(item);
    return {...item,fingerprint,componente:MAINTENANCE_PRODUCTS[item.codigo].label,planos:matchingProductPlans(item,plans),
      problema:candidateIssue(item),confirmado:previous||null,alterado:!!previous&&previous.fingerprint!==fingerprint};
  })};
}
export async function confirmProductReview(input,user,{db=pool,load=loadProductOrders,register=registerMaintenance}={}) {
  if(input.confirmarTroca!==true)throw fail('Confirme que o item foi efetivamente substituído e que conclui a manutenção do plano escolhido.');
  if(typeof input.chave!=='string'||input.chave.length>300||typeof input.fingerprint!=='string')throw fail('Lançamento inválido.');
  if(!validDate(input.data))throw fail('Data do lançamento inválida.');
  if(input.automacaoId!=null && input.automacaoId!=='' && (!Number.isSafeInteger(Number(input.automacaoId))||Number(input.automacaoId)<=0))throw fail('Plano inválido.');
  const period=reviewPeriod({inicio:input.data,fim:input.data});
  const [item]=await load({...period,chave:input.chave});
  if(!item)throw fail('Lançamento não encontrado no ERP. Atualize a consulta.',409);
  if(productFingerprint(item)!==input.fingerprint)throw fail('A OS mudou desde a consulta. Atualize e confira novamente.',409);
  const issue=candidateIssue(item);if(issue)throw fail(issue);
  const client=await db.connect();
  try {
    await client.query('BEGIN');
    // Same lock as the existing oil-service synchronizer.
    await client.query('SELECT pg_advisory_xact_lock(78482933)');
    if((await client.query(`SELECT chave FROM ${tableName('manutencao_produtos_erp')} WHERE chave=$1`,[item.chave])).rowCount)throw fail('Este item já foi confirmado.',409);
    let plan=null;
    if(input.automacaoId!=null && input.automacaoId!=='') {
      const plans=(await client.query(`SELECT * FROM ${tableName('automacao_mensagem_manutencao')} WHERE id=$1 FOR UPDATE`,[Number(input.automacaoId)])).rows;
      plan=matchingProductPlans(item,plans)[0];
      if(!plan)throw fail('Plano incompatível com o produto ou veículo.');
      const previous=(await client.query(`SELECT data_servico,km_servico FROM ${tableName('historico_manutencao_veiculo')} WHERE automacao_id=$1 ORDER BY data_servico DESC,km_servico DESC,id DESC LIMIT 1`,[plan.id])).rows[0];
      const reference=previous||(Number(plan.km_proximo_envio)>0?{data_servico:'0000-01-01',km_servico:Number(plan.km_proximo_envio)-Number(plan.intervalo_km)}:null);
      if(!canAdvanceMaintenance(reference,{data_servico:item.data,km_servico:Number(item.km)}))throw fail('Lançamento anterior à referência atual. Registre somente no histórico, sem alterar o plano.',409);
      const duplicate=(await client.query(`SELECT h.id FROM ${tableName('manutencao_os_erp')} o JOIN ${tableName('historico_manutencao_veiculo')} h ON o.registros @> jsonb_build_array(h.id) WHERE o.chave=$1 AND h.automacao_id=$2 LIMIT 1`,[item.chave_os,plan.id])).rows;
      const sameOs=(await client.query(`SELECT chave FROM ${tableName('manutencao_produtos_erp')} WHERE origem->>'chave_os'=$1 AND automacao_id=$2 LIMIT 1`,[item.chave_os,plan.id])).rows;
      if(duplicate.length||sameOs.length)throw fail('Este plano já foi atualizado por esta OS. Registre o item somente no histórico.',409);
    }
    const product=MAINTENANCE_PRODUCTS[item.codigo];
    const type=product.component==='oleo'?'troca_oleo_motor':product.component==='ar'?'filtro_ar':product.component==='combustivel'?'filtro_combustivel':'outro';
    const result=await register(db,{automacao_id:plan?.id||null,placa:item.placa,tipo_movimento:type,
      descricao:product.label+' — OS externa ERP',data_servico:item.data,km_servico:Number(item.km),
      documento:`OS ${item.numero} / ${item.serie} / empresa ${item.empresa}`,
      observacao:`Produto ${item.codigo}; quantidade ${item.quantidade}. Conferência de substituição efetiva. Origem: ${item.chave}. ${plan?'Plano confirmado individualmente.':'Somente histórico; nenhum vencimento alterado.'}`},user?.id,user?.login,{client,includeFilters:false});
    await client.query(`INSERT INTO ${tableName('manutencao_produtos_erp')}(chave,origem,fingerprint,automacao_id,registro_id,confirmado_por) VALUES($1,$2::jsonb,$3,$4,$5,$6)`,[item.chave,JSON.stringify(item),input.fingerprint,plan?.id||null,result.registro.id,user?.id||null]);
    // Older deployed synchronizers also consult this ledger. Mark a confirmed oil
    // change here so a later service scan cannot import the same OS again.
    if(plan && product.component==='oleo') {
      await client.query(`INSERT INTO ${tableName('manutencao_os_erp')} AS saved(chave,estado,motivo,registros)
        VALUES($1,'importado','Troca de óleo confirmada pela conferência de produtos',$2::jsonb)
        ON CONFLICT(chave) DO UPDATE SET estado='importado',motivo=EXCLUDED.motivo,
        registros=saved.registros || EXCLUDED.registros,atualizado_em=now()`,[item.chave_os,JSON.stringify([Number(result.registro.id)])]);
    }
    await client.query('COMMIT');
    return {registro:result.registro,proximoKm:plan?Number(item.km)+Number(plan.intervalo_km):null};
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
}
