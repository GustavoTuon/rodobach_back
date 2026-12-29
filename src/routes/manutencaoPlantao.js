import {resolveExpenseSubtype} from '../services/expenseSubtype.js';
import {reimbursementReceipts,reimbursementList} from '../services/expenseReimbursementReceipts.js';
import {searchExpenseErpDocuments,expenseErpDocumentsSchema,expenseErpDocumentsOf,resolveExpenseErpDocuments} from '../services/expenseErpDocuments.js';
import { reimbursementSchema, validateReimbursement } from '../services/expenseReimbursement.js';
import express from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { tableName } from "../config.js";
import { pool } from "../db/pool.js";
import { clientPool } from "../db/clientPool.js";
import { getVeiculosPool } from "../db/pool-veiculos.js";
import { ADDITIONAL_MAINTENANCE_PLATES, mergeMaintenanceVehicles } from "../services/maintenanceVehicles.js";
import { requirePermission } from "../middleware/permissions.js";
import { expenseTelemetryOdometer } from "../services/expenseTelemetryOdometer.js";
import { expenseTires, resolveExpenseTire } from "../services/expenseTires.js";
import {unloadingTrips,unloadingTrip,unloadingCtes,resolveUnloading} from '../services/expenseUnloading.js';
import {reimbursementDocuments} from '../services/expenseReimbursementDocuments.js';
import { validateBody } from "../middleware/validate.js";
import { expenseAccess, isExpenseDriver, requireExpensePlate } from "../services/expenseDriverAccess.js";

export const manutencaoPlantaoRouter = express.Router();
const TABLE = () => tableName("manutencao_plantao");
const LIST_COLUMNS = `id,placa,portal_devolucao,pendencia_devolucao,valor,servico,subtipo,observacao,fornecedor,fornecedor_codigo,fornecedor_empresa,
  viagem_portal_id,(SELECT numero_viagem FROM ${tableName('viagens_v2')} portal_v WHERE portal_v.id=viagem_portal_id) AS viagem_portal_numero,
  usuario_id,usuario_login,data_despesa,documento,documento_erp,documentos_erp,revisao,criado_em,conferido_em,conferido_login,forma_pagamento_codigo,forma_pagamento_empresa,forma_pagamento_nome,descarga,tipo_documento,numero_fogo,viagem_despesa,dados_pagamento,
  pneu_vinculado,reembolso,hora_despesa,perfil_autor,justificativa_sem_nota,pago,lancado,data_pagamento,origem,litros,hodometro,local_despesa,combustivel_tipo,cliente_nota,hodometro_telemetria_em,(comprovante_foto IS NOT NULL) AS tem_comprovante,(painel_foto IS NOT NULL) AS tem_painel,(bomba_foto IS NOT NULL) AS tem_bomba,valor_combustivel,arla_litros,arla_valor`;
const canRegister = requirePermission("manutencao-plantao");
const canReview = (req, res, next) => isExpenseDriver(req.user)
  ? res.status(403).json({error: "O perfil motorista não possui acesso à conferência."})
  : requirePermission("conferencia-manutencao")(req, res, next);
const canRead = requirePermission(["manutencao-plantao", "conferencia-manutencao", "pagamento-despesas", "lancamento-despesas", "reembolso-despesas"]);
const hasAction = (req, key) => !isExpenseDriver(req.user) && (req.user.admin === true || req.user.permissions?.[key] === true);
const canPay = (req,res,next) => hasAction(req,"pagamento-despesas") ? next() : res.status(403).json({error:"Sem permissão para registrar pagamentos."});
manutencaoPlantaoRouter.get('/manutencao-plantao/reembolsos/:id/documentos',canRead,async(req,res,next)=>{
  try {
    if(!hasAction(req,'reembolso-despesas')) return res.status(403).json({error:'Sem permissão para registrar reembolsos.'});
    const search=z.object({number:z.string().regex(/^\d{0,12}$/).default(''),series:z.string().trim().max(20).default('')}).safeParse(req.query);
    if(!z.uuid().safeParse(req.params.id).success || !search.success) return res.status(400).json({error:'Informe um número de documento e uma série válidos.'});
    const {rows}=await pool.query(`SELECT placa,data_despesa::text AS date FROM ${TABLE()} WHERE id=$1 AND excluido_em IS NULL`,[req.params.id]);
    if(!rows[0]) return res.status(404).json({error:'Despesa não encontrada.'});
    res.set('Cache-Control','no-store').json({ctes:await reimbursementDocuments(rows[0].placa,rows[0].date,search.data.number,null,search.data.series)});
  }catch(error){next(error);}
});
const photoSchema = z.string().max(1500000).regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/).nullable();
const schema = z.object({
  requestId: z.uuid().optional(),
  portalTripId: z.string().regex(/^[1-9][0-9]{0,14}$/).optional(),
  reimbursementExpected:z.boolean().optional(),
  withoutVehicle:z.boolean().optional(),
  acknowledgeRecentDuplicate:z.boolean().optional(),
  paymentDetails:z.object({holderName:z.string().trim().min(1).max(160),pixKey:z.string().trim().min(1).max(160)}).strict().nullable().optional(),
  documentType: z.enum(['sem_documento','nf_produto','nf_servico','cupom_fiscal']).optional(),
  tireFireNumber: z.string().trim().max(80).optional(),
  tire: z.object({code:z.string().trim().min(1).max(80),company:z.string().trim().min(1).max(30)}).strict().nullable().optional(),
  trip: z.object({company:z.string().regex(/^\d{1,9}$/),number:z.string().regex(/^\d{1,9}$/)}).strict().nullable().optional(),
  unloading: z.object({
    trip:z.object({company:z.string().regex(/^\d{1,9}$/),number:z.string().regex(/^\d{1,9}$/)}).strict(),
    cte:z.object({company:z.string().regex(/^\d{1,9}$/),series:z.string().min(1).max(20),code:z.string().regex(/^\d{1,12}$/)}).strict(),
    reimbursement:z.boolean(),
  }).strict().nullable().optional(),
  expenseTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/).nullable().optional(),
  receiptReason: z.string().trim().max(300).optional(),
  fuelType: z.string().trim().max(80).optional(),
  customerName: z.string().trim().max(160).optional(),
  photos: z.object({odometer:photoSchema.optional(),pump:photoSchema.optional(),invoice:photoSchema.optional()}).strict().optional(),
  arlaLiters: z.number().positive().max(9999).nullable().optional(),
  arlaAmount: z.number().positive().max(999999.99).refine(v=>Math.abs(v*100-Math.round(v*100))<0.00001).nullable().optional(),
  fuelAmount: z.number().positive().max(999999.99).nullable().optional(),
  source: z.enum(["colaborador", "motorista"]).optional(),
  liters: z.number().positive().max(9999).nullable().optional(),
  odometer: z.number().min(0).max(9999999.9).refine(v=>Math.abs(v*10-Math.round(v*10))<0.00001).nullable().optional(),
  location: z.string().trim().max(160).optional(),
  receipt: z.string().max(1500000).regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/).nullable().optional(),
  paid: z.boolean().nullable().optional(),
  posted: z.boolean().nullable().optional(),
  expenseDate: z.iso.date().optional(),
  document: z.string().trim().max(80).default(""),
  plate: z.union([z.literal(""),z.string().regex(/^[A-Z]{3}\d[A-Z0-9]\d{2}$/)]),
  amount: z.number().positive().max(999999.99).refine(v => Math.abs(v * 100 - Math.round(v * 100)) < 0.00001),
  service: z.enum(["Borracharia", "Mecânica", "Elétrica", "Outros", "Abastecimento", "Manutenção", "Descarga"]),
  subtype: z.string().trim().max(80).optional(),
  note: z.string().trim().max(300).default(""),
  supplier: z.string().trim().max(120).default(""),
  supplierCode: z.union([z.string().max(30), z.number()]).nullable().optional(),
  supplierCompany: z.union([z.string().max(30), z.number()]).nullable().optional(),
}).strict();
manutencaoPlantaoRouter.post('/manutencao-plantao/duplicidades',canRead,async(req,res,next)=>{
  try {
    const parsed=schema.pick({plate:true,amount:true,supplier:true}).extend({excludeId:z.uuid().nullable().optional()}).safeParse(req.body);
    if(!parsed.success)return res.status(400).json({error:'Informe placa, valor e fornecedor válidos.'});
    const {plate,amount,supplier,excludeId}=parsed.data;
    await requireExpensePlate(req.user,plate);
    const {rows}=await pool.query(`SELECT id,placa,valor,fornecedor,servico,documento,data_despesa,criado_em
      FROM ${TABLE()} WHERE excluido_em IS NULL AND placa=$1 AND valor=$2
      AND lower(regexp_replace(trim(fornecedor),'\\s+',' ','g'))=lower(regexp_replace(trim($3::text),'\\s+',' ','g'))
      AND criado_em >= NOW()-INTERVAL '3 days' AND criado_em <= NOW()
      AND ($4::uuid IS NULL OR id<>$4) AND ($5::integer IS NULL OR usuario_id=$5) ORDER BY criado_em DESC LIMIT 20`,[plate,amount,supplier,excludeId||null,isExpenseDriver(req.user) ? req.user.id : null]);
    res.set('Cache-Control','no-store').json({matches:rows.map(row=>({id:row.id,plate:row.placa,amount:Number(row.valor),supplier:row.fornecedor,service:row.servico,document:row.documento,expenseDate:row.data_despesa,createdAt:row.criado_em}))});
  }catch(error){next(error);}
});
function record(row) {
  return {reimbursement:row.reembolso || {status:row.descarga?.reimbursement ? "a_cobrar" : "nao_aplicavel",customer:row.descarga?.cte?.customerName || "",document:"",receivedDate:null,note:""},paymentDetails:row.dados_pagamento || null,documentType:row.tipo_documento || null,tireFireNumber:row.numero_fogo || "",trip:row.viagem_despesa || null,expenseTime: row.hora_despesa || null, authorProfile: row.perfil_autor || null, receiptReason: row.justificativa_sem_nota || "", fuelType: row.combustivel_tipo || "", customerName: row.cliente_nota || "", odometerDate: row.hodometro_telemetria_em || null, source: row.origem || "colaborador", liters: row.litros == null ? null : Number(row.litros), odometer: row.hodometro == null ? null : Number(row.hodometro),
    repayment: row.pendencia_devolucao ?? null,
    devolucao: row.portal_devolucao,
    portalTrip: row.viagem_portal_id ? {id:String(row.viagem_portal_id),number:row.viagem_portal_numero || String(row.viagem_portal_id)} : null,
    arlaLiters: row.arla_litros == null ? null : Number(row.arla_litros),
    arlaAmount: row.arla_valor == null ? null : Number(row.arla_valor),
    fuelAmount: row.valor_combustivel == null ? null : Number(row.valor_combustivel),
    photoKinds: {odometer:Boolean(row.painel_foto || row.tem_painel),pump:Boolean(row.bomba_foto || row.tem_bomba),invoice:Boolean(row.comprovante_foto || row.tem_comprovante)},
    location: row.local_despesa, hasReceipt: Boolean(row.comprovante_foto || row.tem_comprovante || row.painel_foto || row.tem_painel || row.bomba_foto || row.tem_bomba), id: row.id, plate: row.placa, withoutVehicle: !row.placa, amount: Number(row.valor), service: row.servico, subtype: row.subtipo || '',
    note: row.observacao, supplier: row.fornecedor, supplierCode: row.fornecedor_codigo,
    supplierCompany: row.fornecedor_empresa, authorId: row.usuario_id, author: row.usuario_login,
    expenseDate: row.data_despesa instanceof Date ? row.data_despesa.toLocaleDateString("en-CA") : row.data_despesa,
    paymentDate: row.data_pagamento instanceof Date ? row.data_pagamento.toLocaleDateString("en-CA") : row.data_pagamento ?? null,
    unloading:row.descarga || null,
    paymentMethod: row.forma_pagamento_codigo == null ? null : {code:row.forma_pagamento_codigo,company:row.forma_pagamento_empresa,name:row.forma_pagamento_nome},
    paid: row.pago ?? null, posted: row.lancado ?? null, erpDocument: row.documento_erp || "", erpDocuments: expenseErpDocumentsOf(row), document: row.documento, version: row.revisao, checkedAt: row.conferido_em,
    tire: row.pneu_vinculado || null, date: row.criado_em, checked: Boolean(row.conferido_em), checkedBy: row.conferido_login};
}
manutencaoPlantaoRouter.get("/manutencao-plantao/formas-pagamento", canPay, async (_req,res,next) => {
  try {
    const {rows} = await clientPool.query(`SELECT codigofpg::text AS code,empresafpg::text AS company,TRIM(nomefpg) AS name
      FROM financeiro.formaspagamento WHERE ativofpg='S' ORDER BY nomefpg,empresafpg,codigofpg`);
    res.set("Cache-Control","no-store").json({methods:rows});
  } catch(error) {next(error);}
});
manutencaoPlantaoRouter.get("/manutencao-plantao/documentos-erp", requirePermission(["lancamento-despesas","conferencia-manutencao"]), async (req,res,next) => {
  if (!hasAction(req,"lancamento-despesas") && !hasAction(req,"conferencia-manutencao")) return res.status(403).json({error:"Sem permissão para consultar documentos de lançamento."});
  const query=z.object({q:z.string().trim().max(80).default(''),plate:z.string().trim().transform(value=>value.toUpperCase().replace(/[^A-Z0-9]/g,'')).pipe(z.union([z.literal(''),z.string().regex(/^[A-Z]{3}\d[A-Z0-9]\d{2}$/)])),series:z.string().trim().max(20).default('')}).safeParse(req.query);
  if (!query.success) return res.status(400).json({error:"Informe a placa da despesa e filtros válidos para buscar."});
  try {res.set("Cache-Control","no-store").json(await searchExpenseErpDocuments(query.data));} catch(error) {next(error);}
});
export async function plantaoPlates() {
  const [telemetry, extra] = await Promise.all([
    getVeiculosPool().query("SELECT DISTINCT placa FROM rodobach.veiculos WHERE placa IS NOT NULL"),
    clientPool.query(`SELECT DISTINCT placavei AS placa FROM frotas.veiculos
      WHERE regexp_replace(upper(placavei::text), '[^A-Z0-9]', '', 'g') = ANY($1::text[])
      AND tipopropriedadevei::text = 'P' AND COALESCE(situacaovei::text, '') <> 'I'`, [ADDITIONAL_MAINTENANCE_PLATES]),
  ]);
  return mergeMaintenanceVehicles(telemetry.rows, extra.rows);
}
manutencaoPlantaoRouter.get("/manutencao-plantao/placas", canRead, async (req, res, next) => {
  try {
    const access = await expenseAccess(req.user);
    const veiculos = isExpenseDriver(req.user)
      ? (access.plate ? [{placa: access.plate}] : []) : await plantaoPlates();
    res.json({veiculos, access});
  } catch (error) { next(error); }
});
manutencaoPlantaoRouter.get("/manutencao-plantao/placas/:plate/pneus", canRead, async (req,res,next) => {
  try {
    const plate = req.params.plate.toUpperCase();
    if (!/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(plate)) return res.status(400).json({error:"Placa inválida."});
    await requireExpensePlate(req.user,plate);
    res.set("Cache-Control","no-store").json({tires:await expenseTires(plate)});
  } catch(error) {next(error);}
});
manutencaoPlantaoRouter.get("/manutencao-plantao/placas/:plate/hodometro", canRead, async (req,res,next) => {
  try {
    const plate=req.params.plate.toUpperCase();
    await requireExpensePlate(req.user, plate);
    if (!/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(plate)) return res.status(400).json({error:"Placa inválida."});
    if (!(await plantaoPlates()).some(item=>item.placa===plate)) return res.status(404).json({error:"Veículo não encontrado."});
    const expenseDate = req.query.date || today();
    if (!z.iso.date().safeParse(expenseDate).success || expenseDate > today()) return res.status(400).json({error:"Data da despesa inválida."});
    const time = req.query.time;
    if (!/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time || "")) return res.status(400).json({error:"Informe o horário da nota."});
    if (new Date(`${expenseDate}T${time.length === 5 ? time+":00" : time}-03:00`) > new Date()) return res.status(400).json({error:"O horário da despesa não pode estar no futuro."});
    res.set("Cache-Control","no-store").json(await expenseTelemetryOdometer(plate, expenseDate, time));
  } catch(error) {next(error);}
});
manutencaoPlantaoRouter.get('/manutencao-plantao/placas/:plate/descarga-viagens',canRead,async(req,res,next)=>{
  try {
    const plate=req.params.plate.toUpperCase();
    if (!/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(plate)) return res.status(400).json({error:'Placa inválida.'});
    await requireExpensePlate(req.user,plate);
    if (!(await plantaoPlates()).some(item=>item.placa===plate)) return res.status(404).json({error:'Veículo não encontrado.'});
    const number=String(req.query.number || '');
    const company=String(req.query.company || '');
    if ((number && !/^\d{1,9}$/.test(number)) || (company && (!/^\d{1,9}$/.test(company) || !number))) return res.status(400).json({error:'Viagem inválida.'});
    if (company) {
      const trip=await unloadingTrip(plate,company,number);
      return res.set('Cache-Control','no-store').json({trip,ctes:req.query.tripOnly === 'true' ? [] : await unloadingCtes(company,number)});
    }
    res.set('Cache-Control','no-store').json({trips:await unloadingTrips(plate,number)});
  } catch(error) {next(error);}
});
manutencaoPlantaoRouter.get("/manutencao-plantao/placas/:plate/localizacao", canRead, async (req,res,next) => {
  try {
    const plate=req.params.plate.toUpperCase();
    await requireExpensePlate(req.user, plate);
    if (!/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(plate)) return res.status(400).json({error:"Placa inválida."});
    if (!(await plantaoPlates()).some(item=>item.placa===plate)) return res.status(404).json({error:"Veículo não encontrado."});
    const {rows}=await getVeiculosPool().query(`SELECT m.municipio,m.uf,m.rodovia,m.rua,m.data_hora
      FROM rodobach.veiculos v JOIN LATERAL (
        SELECT municipio,uf,rodovia,rua,data_hora FROM rodobach.mensagens_cb
        WHERE veiculo_id=v.veiculo_id AND data_hora<=NOW()
          AND (NULLIF(TRIM(municipio),'') IS NOT NULL OR NULLIF(TRIM(rodovia),'') IS NOT NULL OR NULLIF(TRIM(rua),'') IS NOT NULL)
        ORDER BY data_hora DESC LIMIT 1
      ) m ON TRUE WHERE regexp_replace(upper(v.placa),'[^A-Z0-9]','','g')=$1
      ORDER BY m.data_hora DESC LIMIT 1`,[plate]);
    const row=rows[0];
    const city=[row?.municipio,row?.uf].map(v=>String(v || "").trim()).filter(Boolean).join(" / ");
    const address=[row?.rodovia,row?.rua].map(v=>String(v || "").trim()).filter(Boolean).join(" · ");
    res.set("Cache-Control","no-store").json({location:[city,address].filter(Boolean).join(" — ").slice(0,160),city,address,date:row?.data_hora || null,source:"telemetria"});
  } catch(error) {next(error);}
});
manutencaoPlantaoRouter.get("/manutencao-plantao/lancamentos", canRead, async (req, res, next) => {
  try {
    const {rows} = await pool.query(`SELECT ${LIST_COLUMNS} FROM ${TABLE()} WHERE excluido_em IS NULL AND ($1::integer IS NULL OR usuario_id=$1) ORDER BY criado_em DESC`, [isExpenseDriver(req.user) ? req.user.id : null]);
    res.json(await reimbursementList(rows.map(record)));
  } catch (error) { next(error); }
});
manutencaoPlantaoRouter.get("/manutencao-plantao/conferencia", canReview, async (_req, res, next) => {
  try { const {rows} = await pool.query(`SELECT ${LIST_COLUMNS} FROM ${TABLE()} WHERE excluido_em IS NULL ORDER BY criado_em DESC`); res.json(await reimbursementList(rows.map(record))); }
  catch (error) { next(error); }
});
const canManage = req => !isExpenseDriver(req.user) && req.user.admin === true;
const today = () => new Date().toLocaleDateString("en-CA", {timeZone:"America/Sao_Paulo"});
const changeSchema = schema.extend({version: z.number().int().positive()});
const deleteSchema = z.object({version:z.number().int().positive(), reason:z.string().trim().min(5).max(300)}).strict();
const historyTable = () => tableName("manutencao_plantao_historico");
manutencaoPlantaoRouter.get('/manutencao-plantao/auditoria',canRead,async(req,res,next)=>{
  try{
    const before=req.query.before;
    if(before!==undefined && (typeof before!=='string' || !/^[1-9]\d{0,17}$/.test(before)))return res.status(400).json({error:'Página inválida.'});
    const {rows}=await pool.query(`SELECT h.id::text,h.lancamento_id::text AS registro_id,'despesa' AS entidade,
      h.evento,h.usuario_login,h.ocorrido_em,h.antes,h.depois FROM ${historyTable()} h
      JOIN ${TABLE()} d ON d.id=h.lancamento_id
      WHERE ($1::bigint IS NULL OR d.usuario_id=$1) AND ($2::bigint IS NULL OR h.id<$2)
      ORDER BY h.id DESC LIMIT 51`,[isExpenseDriver(req.user)?req.user.id:null,before || null]);
    res.set('Cache-Control','no-store').json({history:rows.slice(0,50),next:rows.length>50?rows[49].id:null});
  }catch(error){next(error);}
});
const uuidValid = (req, res) => {
  if (z.uuid().safeParse(req.params.id).success) return true;
  res.status(400).json({error:"Lançamento inválido."}); return false;
};
async function audit(client, req, event, before, after) {
  const snapshot = row => row ? { ...row, comprovante_foto: Boolean(row.comprovante_foto),painel_foto:Boolean(row.painel_foto),bomba_foto:Boolean(row.bomba_foto) } : null;
  const afterSnapshot=snapshot(after);
  const attachments=[['comprovante_foto','Nota / comprovante'],['painel_foto','Foto do painel'],['bomba_foto','Foto da bomba']]
    .filter(([field])=>before && before[field]!==after[field]).map(([,name])=>name);
  if(attachments.length)afterSnapshot.anexos_alterados=attachments;
  await client.query(`INSERT INTO ${historyTable()} (lancamento_id, evento, usuario_id, usuario_login, antes, depois)
    VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb)`, [after.id,event,req.user.id,req.user.login,before ? JSON.stringify(snapshot(before)) : null,JSON.stringify(afterSnapshot)]);
}
async function validateRegistration(body) {
  if (body.plate && !(await plantaoPlates()).some(item => item.placa === body.plate)) return "Selecione uma placa cadastrada na frota.";
  body.expenseDate ||= today();
  if (body.expenseDate > today()) return "A data da despesa não pode estar no futuro.";
  if (body.supplierCode != null) {
    const {rows} = await clientPool.query(`SELECT COALESCE(NULLIF(TRIM(fantasiafor), ''), TRIM(nomefor)) AS nome FROM gerais.fornecedores WHERE codigofor::text = $1 AND empresafor::text = $2 LIMIT 1`, [String(body.supplierCode), String(body.supplierCompany)]);
    if (!rows[0]) return "Fornecedor não encontrado no cadastro.";
    body.supplier = rows[0].nome;
  }
}
async function mutate(req, res, next, action) {
  if (action !== "create" && !uuidValid(req,res)) return;
  let client;
  let telemetry = null;
  let unloading = null;
  let expenseTrip = null;
  try {
    const body = req.body;
    const repaymentAction = action === "open_repayment" || action === "settle_repayment";
    if (repaymentAction && (req.user.readOnly || !hasAction(req,"pagamento-despesas"))) {
      return res.status(403).json({error:"Sem permissão para controlar devoluções."});
    }
    if (action === "correct_amount" && (!canManage(req) || req.user.readOnly)) return res.status(403).json({error:"Somente administradores podem corrigir valores."});
    if (body.reimbursementExpected !== undefined && action !== "create") return res.status(400).json({error:"Altere o reembolso pelo controle da despesa."});
    if (body.reimbursementExpected !== undefined && body.service === "Descarga") return res.status(400).json({error:"Informe o reembolso no vínculo da descarga."});
    const controls = [["erpDocuments","lancamento-despesas"],["erpDocument","lancamento-despesas"],["paymentDate","pagamento-despesas"],["paymentMethod","pagamento-despesas"],["paid","pagamento-despesas"],["posted","lancamento-despesas"],["reimbursement","reembolso-despesas"]];
    if (controls.some(([field,key]) => body[field] !== undefined && !hasAction(req,key) && !(action === "check" && ["erpDocuments","erpDocument","posted"].includes(field) && hasAction(req,"conferencia-manutencao")))) {
      return res.status(403).json({error:"Você não possui permissão para alterar este controle da despesa."});
    }
    if (["edit","delete"].includes(action) && !canManage(req) && req.user.permissions?.["manutencao-plantao"] !== true) {
      return res.status(403).json({error:"Sem permissão para editar despesas."});
    }
    if (action === "status" && body.paymentDate && body.paymentDate > today()) {
      return res.status(400).json({error:"A data do pagamento não pode estar no futuro."});
    }
    if (["create","edit"].includes(action)) {
      if (body.withoutVehicle === true) {
        if (isExpenseDriver(req.user)) return res.status(403).json({error:"O perfil motorista deve usar a placa vinculada a ele."});
        if (body.plate || body.service !== "Outros") return res.status(400).json({error:"A placa é obrigatória em manutenção, abastecimento e descarga. Somente Outros permite despesa sem veículo."});
        if (body.trip || body.unloading || body.tire || body.tireFireNumber || body.odometer != null) return res.status(400).json({error:"Uma despesa sem veículo não pode ter viagem, pneu ou quilometragem."});
      } else if (!body.plate) return res.status(400).json({error:"Selecione a placa ou marque Despesa sem veículo vinculado."});
      if (isExpenseDriver(req.user)) {
        if (!['Abastecimento','Manutenção'].includes(body.service)) return res.status(403).json({error:'Escolha abastecimento ou manutenção.'});
        body.source='motorista';
      }
      await requireExpensePlate(req.user, body.plate);
      if (body.paid !== undefined || body.posted !== undefined) return res.status(400).json({error:"Atualize os controles na despesa."});
      const error = await validateRegistration(body);
      if (error) return res.status(400).json({error});
      if (body.service === 'Descarga') {
        if (!body.note.trim()) return res.status(400).json({error:'Descreva os custos da descarga, como chapa e outros serviços.'});
        unloading=await resolveUnloading(body.plate,body.unloading);
      } else if (body.unloading) return res.status(400).json({error:'Vínculo de descarga só pode ser usado no tipo Descarga.'});
      if (body.service !== 'Descarga' && body.trip) expenseTrip = await unloadingTrip(body.plate,body.trip.company,body.trip.number);
    }
    client = await pool.connect();
    await client.query("BEGIN");
    // Serialize writes, including edits and confirmations, to prevent concurrent duplicates.
    await client.query(`LOCK TABLE ${TABLE()} IN SHARE ROW EXCLUSIVE MODE`);
    const reject = async (status,error) => {await client.query("ROLLBACK"); return res.status(status).json({error});};
    if (body.requestId) {
      if (action !== 'create' || !isExpenseDriver(req.user)) return await reject(400,'Identificador de envio inválido.');
      const saved = (await client.query(`SELECT * FROM ${TABLE()} WHERE id=$1 AND usuario_id=$2 AND placa=$3 AND excluido_em IS NULL`,[body.requestId,req.user.id,body.plate])).rows[0];
      if (saved) {
        if (saved.servico!==body.service || Number(saved.valor)!==body.amount || String(saved.viagem_portal_id || '')!==(body.portalTripId || '')) return await reject(409,'Envio já registrado. Confira o histórico.');
        await client.query('COMMIT');
        return res.json({record:record(saved)});
      }
    }
    if (body.portalTripId) {
      if (action !== 'create' || !isExpenseDriver(req.user)) return await reject(403,'Vínculo de viagem inválido.');
      const trip = await client.query(`SELECT id FROM ${tableName('viagens_v2')}
        WHERE id=$1 AND situacao IN ('aguardando_cte','em_transito') AND tipo_propriedade='FROTA' AND (motorista_usuario_id IS NULL OR motorista_usuario_id=$3)
        AND regexp_replace(upper(placa_veiculo),'[^A-Z0-9]','','g')=$2 FOR SHARE`,[body.portalTripId,body.plate,req.user.id]);
      if (!trip.rows.length) return await reject(409,'A viagem mudou. Atualize a tela e confira a placa.');
    }
    let before = null;
    if (action !== "create") {
      before = (await client.query(`SELECT * FROM ${TABLE()} WHERE id=$1 AND excluido_em IS NULL FOR UPDATE`,[req.params.id])).rows[0];
      if (!before) return await reject(404,"Lançamento não encontrado.");
      if (["edit","delete"].includes(action) && !canManage(req) && String(before.usuario_id) !== String(req.user.id)) return await reject(403,"Você só pode alterar seus próprios lançamentos.");
      if (!repaymentAction && (before.conferido_em || before.pago) && !["check", "uncheck", "status", "correct_amount"].includes(action)) return await reject(409,"Lançamento conferido ou pago não pode ser editado ou excluído.");
      if (before.revisao !== body.version) return await reject(409,"Este lançamento foi alterado. Atualize a lista antes de continuar.");
    }
    if (body.erpDocuments !== undefined && body.erpDocument !== undefined) return await reject(400,"Envie a lista de documentos sem o campo antigo de vínculo.");
    if (body.erpDocument !== undefined && before?.documentos_erp?.length && body.erpDocument !== before.documento_erp) return await reject(409,"Atualize a página para editar a lista de documentos vinculados.");
    if (action === "edit" && before.placa !== body.plate && (expenseErpDocumentsOf(before).length || before.reembolso?.erpDocument)) return await reject(409,"Remova os vínculos ERP antes de trocar a placa da despesa.");
    const documents = body.erpDocuments === undefined ? null : await resolveExpenseErpDocuments(body.erpDocuments,before);
    let after;
    if (before?.pendencia_devolucao?.status === "open" &&
        (body.paymentDate === null || action === "delete")) {
      return await reject(409,"Há uma devolução em aberto. A despesa e o pagamento devem ser mantidos.");
    }
    if (repaymentAction) {
      const previous = before.pendencia_devolucao;
      const actor = {id:req.user.id, login:req.user.login, at:new Date().toISOString()};
      let repayment;
      if (action === "open_repayment") {
        if (!before.pago) return await reject(409,"Registre o pagamento antes de abrir a pendência.");
        if (previous) return await reject(409,"Já existe uma devolução para esta despesa.");
        const cents = Math.round(body.paidAmount*100) - Math.round(body.correctAmount*100);
        if (cents <= 0) return await reject(400,"O valor pago deve ser maior que o valor correto.");
        repayment = {status:"open",driver:body.driver,reason:body.reason,paidAmount:body.paidAmount,
          correctAmount:body.correctAmount,amount:cents/100,openedBy:actor};
      } else {
        if (previous?.status !== "open") return await reject(409,"Não há devolução em aberto.");
        if (body.receivedDate > today()) return await reject(400,"A data do recebimento não pode estar no futuro.");
        const paidDay = before.data_pagamento instanceof Date ? before.data_pagamento.toLocaleDateString("en-CA") : before.data_pagamento;
        if (paidDay && body.receivedDate < paidDay) return await reject(400,"O recebimento não pode ser anterior ao pagamento.");
        repayment = {...previous,status:"settled",receivedDate:body.receivedDate,method:body.method,
          note:body.note,settledBy:actor};
      }
      after = (await client.query(`UPDATE ${TABLE()} SET pendencia_devolucao=$2::jsonb,revisao=revisao+1
        WHERE id=$1 RETURNING *`,[before.id,JSON.stringify(repayment)])).rows[0];
    }
    if(action==='devolver'){
      if(before.perfil_autor!=='motorista' || before.conferido_em || before.pago) return await reject(409,'Somente despesas pendentes do motorista podem ser devolvidas.');
      after=(await client.query(`UPDATE ${TABLE()} SET portal_devolucao=$2,revisao=revisao+1 WHERE id=$1 RETURNING *`,[before.id,body.reason])).rows[0];
    }
    if (action === "correct_amount") {
      if (Math.round(Number(before.valor)*100) === Math.round(body.amount*100)) return await reject(400,"Informe um valor diferente do atual.");
      after = (await client.query(`UPDATE ${TABLE()} SET valor=$2,revisao=revisao+1 WHERE id=$1 RETURNING *`,[before.id,body.amount])).rows[0];
    }
    if (["create","edit"].includes(action)) {
      const subtype = resolveExpenseSubtype(body,before);
      const tire = await resolveExpenseTire(body,before);
      if (!body.supplier.trim()) return await reject(400,"Informe o fornecedor, mesmo que não esteja cadastrado.");
      const documentType = body.documentType ?? before?.tipo_documento;
      if (!documentType) return await reject(400,"Selecione o tipo de documento fiscal ou informe que não há documento.");
      if (documentType === 'nf_servico' && !body.document.trim()) return await reject(400,"Informe o número da nota fiscal de serviço.");
      if (body.tireFireNumber && !['Borracharia','Manutenção'].includes(body.service)) return await reject(400,"O número de fogo só pode ser informado em borracharia ou manutenção.");
      if (body.plate && body.trip === undefined && before?.viagem_despesa && body.service !== 'Descarga') expenseTrip = await unloadingTrip(body.plate,before.viagem_despesa.company,before.viagem_despesa.number);
      if (body.service === 'Abastecimento' && !expenseTrip) return await reject(400,"Vincule uma viagem da placa para registrar o abastecimento.");
      const invoice = body.photos?.invoice !== undefined ? body.photos.invoice : body.receipt !== undefined ? body.receipt : before?.comprovante_foto;
      const receiptReason = body.receiptReason === undefined ? before?.justificativa_sem_nota || "" : body.receiptReason;
      if (!invoice && receiptReason.length < 10) return await reject(400,"Anexe a nota ou informe uma justificativa com pelo menos 10 caracteres.");
      const expenseTime = body.expenseTime === undefined ? before?.hora_despesa || null : body.expenseTime;
      const previousDay = before ? record(before).expenseDate : null;
      const normalizeTime = value => value?.length === 5 ? value+":00" : value || null;
      if (expenseTime && new Date(`${body.expenseDate}T${normalizeTime(expenseTime)}-03:00`) > new Date()) return await reject(400,"O horário da despesa não pode estar no futuro.");
      const preserveKm = before && before.placa === body.plate && previousDay === body.expenseDate
        && normalizeTime(before.hora_despesa) === normalizeTime(expenseTime) && before.hodometro != null;
      if (body.plate && !preserveKm && (body.service === "Abastecimento" || body.odometer !== undefined)) {
        if (!expenseTime && body.service === "Abastecimento") return await reject(400,"Informe o horário da nota para consultar o KM do abastecimento.");
        if (expenseTime) {
          telemetry = await expenseTelemetryOdometer(body.plate, body.expenseDate, expenseTime);
        }
        body.odometer = telemetry?.odometer ?? null;
        if (body.service === "Abastecimento" && body.odometer == null) return await reject(422,"Sem leitura de telemetria anterior ao horário da nota neste dia. Confira data e horário.");
      } else if (preserveKm) body.odometer = Number(before.hodometro);
      const source = before?.origem || body.source || "colaborador";
      if (before && body.source && body.source !== before.origem) return await reject(400,"A origem do lançamento não pode ser alterada.");
      if (source === "motorista" && !["Abastecimento","Manutenção","Outros","Descarga"].includes(body.service)) return await reject(400,"Selecione um tipo de despesa válido.");
      if (source === "colaborador" && ["Abastecimento","Manutenção","Descarga"].includes(body.service)) return await reject(400,"Use a aba Motorista para este tipo de despesa.");
      const liters = body.liters === undefined ? before?.litros : body.liters;
      const odometer = body.withoutVehicle ? null : body.odometer === undefined ? before?.hodometro : body.odometer;
      if (source === "motorista" && body.service === "Abastecimento" && (!(Number(liters) > 0) || odometer == null)) return await reject(400,"Informe os litros e o hodômetro do abastecimento.");
      if (!subtype && !body.note && ((source === "motorista" && body.service === "Outros") || (body.subtype !== undefined && ['Outros','Manutenção'].includes(body.service)))) return await reject(400,"Descreva a despesa para a conferência.");
      const duplicate = await client.query(`SELECT id,(criado_em >= NOW()-INTERVAL '3 days' AND criado_em <= NOW() AND placa=$2 AND valor=$3 AND lower(trim(fornecedor))=lower(trim($6))) AS recent_match FROM ${TABLE()} WHERE excluido_em IS NULL AND ($1::uuid IS NULL OR id <> $1) AND (
        (placa=$2 AND valor=$3 AND data_despesa=$4::date AND servico=$5 AND lower(trim(fornecedor))=lower(trim($6)) AND (servico<>'Descarga' OR descarga @> $8::jsonb))
        OR ($7 <> '' AND $6 <> '' AND lower(trim(fornecedor))=lower(trim($6)) AND regexp_replace(upper(documento), '[^A-Z0-9]', '', 'g')=regexp_replace(upper($7), '[^A-Z0-9]', '', 'g'))
      ) LIMIT 1`,[before?.id || null,body.plate,body.amount,body.expenseDate,body.service,body.supplier,body.document,body.unloading ? JSON.stringify({trip:body.unloading.trip,cte:body.unloading.cte}) : null]);
      if (duplicate.rows.length && !(body.acknowledgeRecentDuplicate && duplicate.rows.every(row=>row.recent_match))) return await reject(409,"Possível duplicidade: já existe um lançamento com a mesma placa, data, valor, serviço e fornecedor, ou com o mesmo comprovante e fornecedor. Confira o registro existente.");
      const fuelAmount = body.fuelAmount === undefined ? before?.valor_combustivel : body.fuelAmount;
      if (body.service === "Abastecimento" && fuelAmount != null && Number(fuelAmount) > body.amount) return await reject(400,"O valor do combustível não pode superar o total da despesa.");
      const arlaLiters=body.arlaLiters === undefined ? before?.arla_litros : body.arlaLiters;
      const arlaAmount=body.arlaAmount === undefined ? before?.arla_valor : body.arlaAmount;
      if (body.service === "Abastecimento") {
        if ((arlaLiters != null) !== (arlaAmount != null)) return await reject(400,"Informe os litros e o valor do ARLA.");
        if (Math.round((Number(fuelAmount || 0)+Number(arlaAmount || 0))*100)>Math.round(body.amount*100)) return await reject(400,"Combustível e ARLA não podem superar o total da despesa.");
      } else if (body.arlaLiters != null || body.arlaAmount != null) return await reject(400,"ARLA só pode ser informado no abastecimento.");
      const values = [before?.id || body.requestId || randomUUID(),body.plate,body.amount,body.service,body.note,body.supplier,body.supplierCode ?? null,body.supplierCode == null ? null : body.supplierCompany,req.user.id,req.user.login,body.expenseDate,body.document,body.paid ?? null,body.posted ?? null,subtype];
      after = (await client.query(action === "create" ? `INSERT INTO ${TABLE()}
        (id,placa,valor,servico,observacao,fornecedor,fornecedor_codigo,fornecedor_empresa,usuario_id,usuario_login,data_despesa,documento,pago,lancado,subtipo)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *` : `UPDATE ${TABLE()} SET placa=$2,valor=$3,servico=$4,observacao=$5,fornecedor=$6,fornecedor_codigo=$7,fornecedor_empresa=$8,
        data_despesa=$9,documento=$10,pago=$11,lancado=$12,subtipo=$13,revisao=revisao+1 WHERE id=$1 RETURNING *`,action === "create" ? values : [...values.slice(0,8),body.expenseDate,body.document,body.paid === undefined ? before.pago : body.paid,body.posted === undefined ? before.lancado : body.posted,subtype])).rows[0];
      after = (await client.query(`UPDATE ${TABLE()} SET origem=$2,litros=$3,hodometro=$4,local_despesa=$5,comprovante_foto=$6,painel_foto=$7,bomba_foto=$8,valor_combustivel=$9,arla_litros=$10,arla_valor=$11,combustivel_tipo=$12,cliente_nota=$13,hodometro_telemetria_em=$14,hora_despesa=$15,perfil_autor=$16,justificativa_sem_nota=$17 WHERE id=$1 RETURNING *`,[
        after.id,source,body.service === "Abastecimento" ? liters : null,odometer ?? null,
        body.location === undefined ? before?.local_despesa || "" : body.location,
        body.photos?.invoice !== undefined ? body.photos.invoice : body.receipt === undefined ? before?.comprovante_foto || null : body.receipt,
        body.photos?.odometer === undefined ? before?.painel_foto || null : body.photos.odometer,
        body.photos?.pump === undefined ? before?.bomba_foto || null : body.photos.pump,
        body.service === "Abastecimento" ? fuelAmount ?? null : null,
        body.service === "Abastecimento" ? arlaLiters ?? null : null,
        body.service === "Abastecimento" ? arlaAmount ?? null : null,
        body.fuelType === undefined ? before?.combustivel_tipo || "" : body.fuelType,
        body.customerName === undefined ? before?.cliente_nota || "" : body.customerName,
        body.withoutVehicle ? null : telemetry ? telemetry.date : before?.hodometro_telemetria_em || null,
        expenseTime,
        before ? before.perfil_autor : req.user.expenseProfile === "motorista" ? "motorista" : "colaborador",
        invoice ? "" : receiptReason,
      ])).rows[0];
      after = (await client.query(`UPDATE ${TABLE()} SET descarga=$2::jsonb,tipo_documento=$3,numero_fogo=$4,viagem_despesa=$5::jsonb,dados_pagamento=$6::jsonb,pneu_vinculado=$7::jsonb WHERE id=$1 RETURNING *`,
        [after.id,unloading ? JSON.stringify(unloading) : null,documentType,!body.withoutVehicle && ['Borracharia','Manutenção'].includes(body.service) ? (tire?.code ?? body.tireFireNumber ?? before?.numero_fogo ?? '') : '',expenseTrip ? JSON.stringify(expenseTrip) : null,JSON.stringify(body.paymentDetails === undefined ? before?.dados_pagamento ?? null : body.paymentDetails),JSON.stringify(tire)])).rows[0];
    } else if (action === "status") {
      let method = record(before).paymentMethod;
      if (body.paymentDate) {
        if (!body.paymentMethod) return await reject(400,"Selecione a forma de pagamento.");
        const {rows} = await clientPool.query(`SELECT codigofpg::text AS code,empresafpg::text AS company,TRIM(nomefpg) AS name
          FROM financeiro.formaspagamento WHERE codigofpg::text=$1 AND empresafpg::text=$2 AND ativofpg='S'`,
        [body.paymentMethod.code,body.paymentMethod.company]);
        if (!rows[0]) return await reject(400,"Forma de pagamento não encontrada ou inativa. Selecione uma opção atual do cadastro.");
        method=rows[0];
      } else if (body.paymentDate === null) method=null;
      after = (await client.query(`UPDATE ${TABLE()} SET pago=$2,lancado=$3,data_pagamento=$4,
        forma_pagamento_codigo=$5,forma_pagamento_empresa=$6,forma_pagamento_nome=$7,
        documento_erp=$8,revisao=revisao+1 WHERE id=$1 RETURNING *`,
      [before.id,body.paymentDate === undefined ? before.pago : Boolean(body.paymentDate),body.posted === undefined ? before.lancado : body.posted,body.paymentDate === undefined ? before.data_pagamento : body.paymentDate,
        method?.code ?? null,method?.company ?? null,method?.name ?? null,body.erpDocument === undefined ? before.documento_erp : body.erpDocument])).rows[0];
    } else if (action === "uncheck") {
      after = (await client.query(`UPDATE ${TABLE()} SET conferido_por=NULL,conferido_login=NULL,conferido_em=NULL,revisao=revisao+1 WHERE id=$1 RETURNING *`,[before.id])).rows[0];
    } else if (action === "delete") {
      after = (await client.query(`UPDATE ${TABLE()} SET excluido_em=NOW(),excluido_por=$2,motivo_exclusao=$3,revisao=revisao+1 WHERE id=$1 RETURNING *`,[before.id,req.user.login,body.reason])).rows[0];
    } else if (action === "check") {
      if (before.conferido_em) {await client.query("COMMIT"); return res.json({record:record(before)});}
      if (!before.comprovante_foto && (before.justificativa_sem_nota || "").trim().length<10) return await reject(400,"Anexe a nota ou registre a justificativa antes de conferir.");
      after = (await client.query(`UPDATE ${TABLE()} SET conferido_por=$2,conferido_login=$3,conferido_em=NOW(),documento_erp=$4,lancado=$5,revisao=revisao+1 WHERE id=$1 RETURNING *`,[before.id,req.user.id,req.user.login,body.erpDocument ?? before.documento_erp,body.posted ?? before.lancado])).rows[0];
    }
    if (body.portalTripId || (action === 'edit' && before.viagem_portal_id && before.placa !== body.plate)) {
      after = (await client.query(`UPDATE ${TABLE()} SET viagem_portal_id=$2 WHERE id=$1 RETURNING *`,[after.id,body.portalTripId || null])).rows[0];
    }
    if (action === "create" && body.reimbursementExpected !== undefined) {
      const reimbursement = {status:body.reimbursementExpected ? "a_cobrar" : "nao_aplicavel",customer:"",document:"",receivedDate:null,note:""};
      after = (await client.query(`UPDATE ${TABLE()} SET reembolso=$2::jsonb WHERE id=$1 RETURNING *`,[after.id,JSON.stringify(reimbursement)])).rows[0];
    }
    let reimbursementSync;
    if (action === "status" && body.reimbursement) {
      if(body.reimbursement.erpDocument) {
        const [document]=await reimbursementDocuments(before.placa,before.data_despesa,'',body.reimbursement.erpDocument);
        if(!document) return await reject(400,'CT-e ou orçamento não encontrado para esta placa e período. Consulte novamente.');
        body.reimbursement.document=`${document.type || 'CT-e'} ${document.number} · Série ${document.series} · Empresa ${document.company}`;
        body.reimbursement.customer=document.customerName;
        const projected=(await reimbursementReceipts([{id:before.id,reimbursement:body.reimbursement}]))[0];
        body.reimbursement=projected.reimbursement;
        reimbursementSync=projected.reimbursementSync;
      }
      const error = validateReimbursement(body.reimbursement, today());
      if (error) return await reject(400,error);
      after = (await client.query(`UPDATE ${TABLE()} SET reembolso=$2::jsonb WHERE id=$1 RETURNING *`,
        [before.id,JSON.stringify(body.reimbursement)])).rows[0];
    }
    if (documents !== null) {
      after = (await client.query(`UPDATE ${TABLE()} SET documentos_erp=$2::jsonb,documento_erp=$3 WHERE id=$1 RETURNING *`,
        [after.id,JSON.stringify(documents),documents.map(item=>item.number).join(', ')])).rows[0];
    }
    if (before?.portal_devolucao && ['edit','check'].includes(action)) {
      after=(await client.query(`UPDATE ${TABLE()} SET portal_devolucao=NULL WHERE id=$1 RETURNING *`,[before.id])).rows[0];
    }
    await audit(client,req,action,before,action === "correct_amount" ? {...after,justificativa_correcao:body.reason} : after);
    await client.query("COMMIT");
    res.status(action === "create" ? 201 : 200).json(action === "delete" ? {ok:true} : {record:{...record(after),...(reimbursementSync?{reimbursementSync}:{})}});
  } catch (error) {if (client) await client.query("ROLLBACK").catch(()=>{}); next(error);}
  finally {client?.release();}
}
manutencaoPlantaoRouter.get('/manutencao-plantao/motoristas-devolucao',canPay,async(req,res,next)=>{
  const filters=z.object({
    q:z.string().trim().max(150).default(''),
    plate:z.string().trim().toUpperCase().regex(/^([A-Z]{3}[0-9][A-Z0-9][0-9]{2})?$/).default('')
  }).safeParse(req.query);
  if(!filters.success)return res.status(400).json({error:'Confira o nome e a placa.'});
  const {q,plate}=filters.data;
  if(!q&&!plate)return res.json([]);
  try {
    const {rows}=await clientPool.query(`
      WITH drivers AS (
        SELECT m.codigomot::text AS code, trim(m.nomemot) AS name,
          EXISTS (SELECT 1 FROM frotas.veiculos v
            WHERE v.empresavei=m.empresamot AND v.motoristavei=m.codigomot
              AND $2<>'' AND regexp_replace(upper(v.placavei),'[^A-Z0-9]','','g')=$2
              AND coalesce(v.situacaovei::text,'')<>'I') AS linked
        FROM frotas.motoristas m WHERE nullif(trim(m.nomemot),'') IS NOT NULL
      )
      SELECT code,name,linked FROM drivers
      WHERE CASE WHEN $1='' THEN linked ELSE
        strpos(translate(upper(name),'ÁÀÃÂÉÊÍÓÔÕÚÜÇ','AAAAEEIOOOUUC'),
          translate(upper($1),'ÁÀÃÂÉÊÍÓÔÕÚÜÇ','AAAAEEIOOOUUC'))>0 OR code=$1 END
      ORDER BY linked DESC, (code=$1) DESC, name, code LIMIT 8`,[q,plate]);
    res.set('Cache-Control','no-store').json(rows);
  } catch(error){next(error);}
});

const repaymentPath = "/manutencao-plantao/lancamentos/:id/pendencia";
const repaymentVersion = z.number().int().positive();
manutencaoPlantaoRouter.post(repaymentPath,canPay,validateBody(z.object({
  version:repaymentVersion, driver:z.string().trim().min(1).max(150), reason:z.string().trim().min(5).max(500),
  paidAmount:schema.shape.amount, correctAmount:z.union([z.literal(0),schema.shape.amount])
}).strict()),(req,res,next)=>mutate(req,res,next,"open_repayment"));
manutencaoPlantaoRouter.patch(repaymentPath+"/baixa",canPay,validateBody(z.object({
  version:repaymentVersion, receivedDate:z.iso.date(), method:z.enum(["PIX","Transferência","Dinheiro","Outro"]),
  note:z.string().trim().max(500).optional()
}).strict()),(req,res,next)=>mutate(req,res,next,"settle_repayment"));
manutencaoPlantaoRouter.get("/manutencao-plantao/pendencias-devolucao",canPay,async(_req,res,next)=>{
  try {
    const {rows} = await pool.query(`SELECT count(*)::int AS total FROM ${TABLE()}
      WHERE excluido_em IS NULL AND pendencia_devolucao->>'status'='open'`);
    res.set("Cache-Control","no-store").json(rows[0]);
  } catch(error) { next(error); }
});
manutencaoPlantaoRouter.patch('/manutencao-plantao/conferencia/:id/devolver',canReview,
  validateBody(z.object({version:z.number().int().positive(),reason:z.string().trim().min(5).max(300)}).strict()),(req,res,next)=>mutate(req,res,next,'devolver'));
manutencaoPlantaoRouter.post("/manutencao-plantao/lancamentos",canRegister,validateBody(schema),(req,res,next)=>mutate(req,res,next,"create"));
for (const path of ["lancamentos","conferencia"]) {
  manutencaoPlantaoRouter.patch(`/manutencao-plantao/${path}/:id/corrigir-valor`,canRead,validateBody(z.object({version:z.number().int().positive(),amount:schema.shape.amount,reason:z.string().trim().min(5).max(500)}).strict()),(req,res,next)=>mutate(req,res,next,"correct_amount"));
  const permission = canRead;
  manutencaoPlantaoRouter.patch(`/manutencao-plantao/${path}/:id/controle`,canRead,validateBody(z.object({version:z.number().int().positive(),paymentDate:z.iso.date().nullable().optional(),paymentMethod:z.object({code:z.string().min(1).max(30),company:z.string().min(1).max(30)}).strict().optional(),posted:z.boolean().optional(),erpDocument:z.string().trim().max(80).optional(),erpDocuments:expenseErpDocumentsSchema.optional(),reimbursement:reimbursementSchema.optional()}).strict().refine(body => body.erpDocuments !== undefined || body.erpDocument !== undefined || body.posted !== undefined || body.paymentDate !== undefined || body.reimbursement !== undefined).refine(body => !body.paymentMethod || Boolean(body.paymentDate))),(req,res,next)=>mutate(req,res,next,"status"));
  manutencaoPlantaoRouter.put(`/manutencao-plantao/${path}/:id`,permission,validateBody(changeSchema),(req,res,next)=>mutate(req,res,next,"edit"));
  manutencaoPlantaoRouter.delete(`/manutencao-plantao/${path}/:id`,permission,validateBody(deleteSchema),(req,res,next)=>mutate(req,res,next,"delete"));
  manutencaoPlantaoRouter.get(`/manutencao-plantao/${path}/:id/comprovante`,permission,async(req,res,next)=>{
    if (!uuidValid(req,res)) return;
    try {
      const {rows} = await pool.query(`SELECT usuario_id,comprovante_foto,painel_foto,bomba_foto FROM ${TABLE()} WHERE id=$1 AND excluido_em IS NULL`,[req.params.id]);
      if (!rows[0]) return res.status(404).json({error:"Lançamento não encontrado."});
      if (isExpenseDriver(req.user) && String(rows[0].usuario_id) !== String(req.user.id)) return res.status(403).json({error:"Acesso restrito aos seus lançamentos."});
      res.set("Cache-Control","no-store").json({receipt:rows[0].comprovante_foto,photos:{odometer:rows[0].painel_foto,pump:rows[0].bomba_foto,invoice:rows[0].comprovante_foto}});
    } catch(error) {next(error);}
  });
  manutencaoPlantaoRouter.get(`/manutencao-plantao/${path}/:id/historico`,permission,async(req,res,next)=>{
    if (!uuidValid(req,res)) return;
    try {
      const {rows} = await pool.query(`SELECT usuario_id FROM ${TABLE()} WHERE id=$1`,[req.params.id]);
      if (!rows[0]) return res.status(404).json({error:"Lançamento não encontrado."});
      if (isExpenseDriver(req.user) && String(rows[0].usuario_id) !== String(req.user.id)) return res.status(403).json({error:"Acesso restrito aos seus lançamentos."});
      const history = await pool.query(`SELECT evento, usuario_login, ocorrido_em, antes, depois FROM ${historyTable()} WHERE lancamento_id=$1 ORDER BY ocorrido_em DESC,id DESC`,[req.params.id]);
      res.set('Cache-Control','no-store').json({history:history.rows});
    } catch(error) {next(error);}
  });
}
manutencaoPlantaoRouter.patch("/manutencao-plantao/conferencia/:id",canReview,validateBody(z.object({version:z.number().int().positive(),checked:z.boolean().optional(),erpDocument:z.string().trim().max(80).optional(),erpDocuments:expenseErpDocumentsSchema.optional(),posted:z.boolean().optional()}).strict().refine(body=>body.checked !== false || (body.erpDocuments === undefined && body.erpDocument === undefined && body.posted === undefined))),(req,res,next)=>mutate(req,res,next,req.body.checked === false ? "uncheck" : "check"));
