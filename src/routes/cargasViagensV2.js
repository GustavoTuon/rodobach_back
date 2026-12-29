import {operationSnapshot,saveOperationAudit} from '../services/operacaoHistorico.js';
import {recordCargaValue} from '../services/cargaHistoricoValores.js';
import {assignPortal} from '../services/portalStops.js';
import {applyCargasListPeriod} from '../services/cargasListPeriod.js';
import { acompanhamentoRouter, saveForecast, saveTripForecasts, forecastAlert, forecastFilter } from '../services/cargasAcompanhamento.js';
import { createAsyncCache } from "../services/asyncCache.js";
import { extraCatalogName } from '../services/itineraryExtraCatalog.js';
import { parseItinerario } from '../services/viagemItinerario.js';
import { listResponsaveis, resolveResponsavel } from '../services/cargaResponsavel.js';
import { parseVolumes, validateCargaVolumes } from "../services/cargaVolumes.js";
import { searchTripDocuments, documentType } from "../services/viagemDocumentoErp.js";
import { resolveCargaDocumento, deliveredCargaIds, cargaDocumentosDelivery } from "../services/cargaDocumentosIdentity.js";
import { Router } from "express";
import { pool } from "../db/pool.js";
import { clientPool } from "../db/clientPool.js";
import jwt from "jsonwebtoken";
import { config, tableName } from "../config.js";

export const cargasViagensV2Router = Router();
const financialCache = createAsyncCache({ ttlMs: 60_000 });
const metadataCache = createAsyncCache({ ttlMs: 30_000, maxEntries: 2 });
cargasViagensV2Router.use((req, res, next) => {
  if (!["GET", "HEAD"].includes(req.method) && req.path.startsWith("/cargas-viagens-v2/")) {
    res.on("finish", () => {
      if (res.statusCode < 400) { financialCache.clear(); metadataCache.clear(); }
    });
  }
  next();
});
const historicalFinancial = carga => ({ ...EMPTY_FINANCIAL, status: "quitado", quitacaoHistorica: carga.quitacaoHistorica });
cargasViagensV2Router.use(acompanhamentoRouter);

for(const [path,entity] of [['cargas','carga'],['viagens','viagem']]){
  cargasViagensV2Router.get([`/cargas-viagens-v2/${path}/historico`,`/cargas-viagens-v2/${path}/:id/historico`],async(req,res,next)=>{
    try{
      const valid=value=>typeof value==='string' && /^[1-9]\d{0,17}$/.test(value);
      if((req.params.id!==undefined && !valid(req.params.id)) || (req.query.before!==undefined && !valid(req.query.before)))return res.status(400).json({error:'Registro ou página inválida.'});
      const {rows}=await pool.query(`SELECT h.id::text,registro_id::text,entidade,evento,usuario_login,ocorrido_em,antes,depois
        FROM ${tableName('operacao_historico')} h WHERE entidade=$1 AND ($2::bigint IS NULL OR registro_id=$2)
        AND ($3::bigint IS NULL OR h.id<$3::bigint) ORDER BY h.id DESC LIMIT 51`,[entity,req.params.id || null,req.query.before || null]);
      res.set('Cache-Control','no-store').json({history:rows.slice(0,50),next:rows.length>50?rows[49].id:null});
    }catch(error){next(error);}
  });
}

const CARGAS = () => tableName("cargas_v2");
const VIAGENS = () => tableName("viagens_v2");
const VINCULOS = () => tableName("viagem_cargas_v2");
const ROTAS = () => tableName("carga_rotas_v2");
const DOCUMENTOS = () => tableName("carga_documentos_v2");

// Lightweight operational queue: no ERP or financial enrichment on polling.
cargasViagensV2Router.get('/cargas-viagens-v2/pendencias-cte', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(`
      SELECT v.id::text, v.numero_viagem AS numero, v.placa_veiculo AS placa,
        v.criado_em AS "criadoEm", string_agg(DISTINCT c.cliente, ', ') AS clientes,
        COUNT(*)::int AS "cargasPendentes", COUNT(*) OVER()::int AS total
      FROM ${VIAGENS()} v
      JOIN ${VINCULOS()} vc ON vc.viagem_id=v.id
      JOIN ${CARGAS()} c ON c.id=vc.carga_id
      WHERE v.situacao='aguardando_cte' AND c.status='aguardando_cte'
        AND NOT COALESCE(c.bonificacao, false)
      GROUP BY v.id
      ORDER BY v.criado_em ASC, v.id ASC LIMIT 30`);
    res.json({ total: rows[0]?.total || 0, items: rows.map(({ total, ...item }) => item) });
  } catch (error) { next(error); }
});

const EMPTY_FINANCIAL = Object.freeze({
  status: "sem_cte",
  titulos: 0,
  valorTotal: 0,
  valorAberto: 0,
  ctes: 0,
  parcelas: [],
});

function text(value, fallback = null) {
  const normalized = String(value ?? "").trim();
  return normalized || fallback;
}

function number(value, fallback = 0) {
  if (value === null || value === undefined || String(value).trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function date(value) {
  return text(value, new Date().toISOString().slice(0, 10));
}

function pagination(query = {}) {
  const requestedPage = Number.parseInt(query.page, 10);
  const requestedSize = Number.parseInt(query.pageSize, 10);
  const page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const pageSize = Number.isInteger(requestedSize) ? Math.min(100, Math.max(10, requestedSize)) : 25;
  return { page, pageSize, offset: (page - 1) * pageSize };
}

function auditUser(user = {}) {
  return {
    id: Number.isFinite(Number(user.id)) ? Number(user.id) : null,
    login: text(user.login || user.email),
  };
}

function isoDate(value) {
  if (!value) return "";
  return value.toISOString?.().slice(0, 10) || String(value).slice(0, 10);
}

function isCte(documento = {}) {
  return ["CTE", "ORCAMENTO"].includes(String(documento.tipo || documento.tipoDocumento || documento.tipo_documento || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase()
    .replace(/[^A-Z]/g, ""));
}

function roundMoney(value) {
  return Math.round((number(value) + Number.EPSILON) * 100) / 100;
}

export function aggregateFinancialStatuses(statuses = [], cteCount = 0) {
  const bonuses = statuses.filter(item => item?.status === 'bonificacao').length;
  if (bonuses > 0) {
    const remaining = statuses.filter(item => item?.status !== 'bonificacao');
    if (bonuses === cteCount) return { ...EMPTY_FINANCIAL, status: 'bonificacao', bonificacoes: bonuses };
    return { ...aggregateFinancialStatuses(remaining, Math.max(0, cteCount - bonuses)), bonificacoes: bonuses };
  }
  if (!cteCount) return { ...EMPTY_FINANCIAL };
  const valid = statuses.filter(Boolean);
  if (!valid.length) return { ...EMPTY_FINANCIAL, status: "sem_titulo", ctes: cteCount };

  let titulos = valid.reduce((sum, item) => sum + number(item.titulos), 0);
  let valorTotal = roundMoney(valid.reduce((sum, item) => sum + number(item.valorTotal), 0));
  let valorAberto = roundMoney(valid.reduce((sum, item) => sum + number(item.valorAberto), 0));
  const parcelasMap = new Map();
  for (const parcela of valid.flatMap((item) => item.parcelas || [])) {
    const key = parcela.id || `${parcela.empresa}:${parcela.serie}:${parcela.duplicata}:${parcela.parcela}`;
    parcelasMap.set(key, parcela);
  }
  const parcelas = [...parcelasMap.values()].sort((a, b) =>
    String(a.vencimento || "9999-12-31").localeCompare(String(b.vencimento || "9999-12-31")),
  );
  const parcelasAtivas = parcelas.filter((parcela) => parcela.status !== "cancelado");
  if (parcelas.length) {
    titulos = parcelasAtivas.length;
    valorTotal = roundMoney(parcelasAtivas.reduce((sum, parcela) => sum + number(parcela.valorTotal), 0));
    valorAberto = roundMoney(parcelasAtivas.reduce((sum, parcela) => sum + number(parcela.valorAberto), 0));
  }
  const statusSet = new Set(valid.map((item) => item.status));
  let status;
  if (statusSet.has("revisar")) status = "revisar";
  else if (valid.length < cteCount || statusSet.has("sem_titulo")) status = titulos > 0 ? "parcial" : "sem_titulo";
  else if ([...statusSet].every((item) => item === "quitado")) status = "quitado";
  else if (statusSet.has("parcial") || (statusSet.has("quitado") && statusSet.size > 1)) status = "parcial";
  else if (statusSet.has("em_aberto")) status = "em_aberto";
  else status = "sem_titulo";

  return { status, titulos, valorTotal, valorAberto, ctes: cteCount, parcelas };
}

function mapDocumento(row) {
  return {
    id: Number(row.id),
    tipo: row.tipo_documento || "CT-e",
    numero: row.numero_documento || "",
    chave: row.chave_documento || "",
    empresa: row.empresa_documento || "",
    serie: row.serie_documento || "",
    link: row.link_documento || "",
    observacoes: row.observacoes || "",
  };
}

function mapParada(row) {
  return {
    id: Number(row.id),
    ordem: Number(row.ordem || 0),
    tipo: row.tipo_parada || "entrega",
    volumes: row.volumes == null ? null : Number(row.volumes),
    cidade: row.cidade || "",
    uf: row.uf || "",
    cliente: row.cliente || "",
    endereco: row.endereco || "",
    nf: row.numero_nota_fiscal || "",
    observacoes: row.observacoes || "",
  };
}

function mapCarga(row) {
  const documentos = Array.isArray(row.documentos) ? row.documentos.filter(Boolean) : [];
  const paradas = Array.isArray(row.paradas) ? row.paradas.filter(Boolean) : [];
  return {
    id: Number(row.id),
    acompanhamento: row.acompanhamento || {},
    previsao: row.acompanhamento?.previsao || null,
    alerta: forecastAlert(row, "carga"),
    bonificacao: row.bonificacao === true,
    quitacaoHistorica: row.dados_legados?.quitacao_historica || null,
    legadoId: row.legado_id ? Number(row.legado_id) : null,
    codigo: row.codigo_carga || `C-${String(row.id).padStart(6, "0")}`,
    data: isoDate(row.data),
    cliente: row.cliente || "",
    clienteFinal: row.cliente_final || "",
    tomadorServico: row.tomador_servico || "",
    vendedor: row.vendedor || "",
    responsavel: row.responsavel_erp || null,
    origem: row.cidade_origem || "",
    ufOrigem: row.uf_origem || "",
    destino: row.cidade_destino || "",
    ufDestino: row.uf_destino || "",
    material: row.material || "",
    peso: Number(row.peso_kg || 0),
    volumes: row.volumes == null ? null : Number(row.volumes),
    valorCliente: Number(row.valor_cliente || 0),
    valorTon: Number(row.peso_kg || 0) > 0
      ? Number(row.valor_cliente || 0) / (Number(row.peso_kg) / 1000)
      : 0,
    condicaoPagamento: row.condicao_pagamento || "",
    custoEstimado: row.custo_estimado === null ? null : Number(row.custo_estimado),
    precoMinimo: row.preco_minimo_calculado === null ? null : Number(row.preco_minimo_calculado),
    precoSugerido: row.preco_sugerido_calculado === null ? null : Number(row.preco_sugerido_calculado),
    margemEstimada: row.margem_estimada === null ? null : Number(row.margem_estimada),
    calculoPreco: row.calculo_preco || {},
    observacoes: row.observacoes || "",
    status: row.status || "aguardando_viagem",
    statusAprovacao: row.status_aprovacao || "rascunho",
    motivoAprovacao: row.motivo_aprovacao || "",
    aprovadoPor: row.aprovado_por_login || "",
    aprovadoEm: row.aprovado_em || null,
    viagemId: row.viagem_id ? Number(row.viagem_id) : null,
    numeroViagem: row.numero_viagem || "",
    documentoErp: row.documento_erp || null,
    placa: row.placa_veiculo || "",
    motorista: row.motorista || "",
    documentos: documentos.map(mapDocumento),
    paradas: paradas.map(mapParada),
    financeiro: row.financeiro || { ...EMPTY_FINANCIAL },
    criadoPor: row.criado_por_login || "",
    atualizadoPor: row.atualizado_por_login || "",
    criadoEm: row.criado_em,
    atualizadoEm: row.atualizado_em,
  };
}

function mapViagem(row) {
  const cargas = Array.isArray(row.cargas) ? row.cargas.filter(Boolean) : [];
  return {
    id: Number(row.id),
    numero: row.numero_viagem,
    portalUserId: row.motorista_usuario_id ?? null,
    itinerario: row.itinerario || [],
    acompanhamento: row.acompanhamento || {},
    previsao: row.acompanhamento?.previsao || null,
    alerta: forecastAlert(row, "viagem"),
    previsaoCarregamento: row.acompanhamento?.previsaoCarregamento || null,
    alertaCarregamento: forecastAlert(row,"carregamento"),
    data: isoDate(row.data),
    placa: row.placa_veiculo || "",
    tipoPropriedade: row.tipo_propriedade || "",
    documentoErp: row.documento_erp || null,
    motorista: row.motorista || "",
    km: row.km_viagem === null ? null : Number(row.km_viagem),
    numeroMotorista: row.numero_motorista || "",
    cnh: row.cnh_motorista || "",
    antt: row.antt_veiculo || "",
    contaDeposito: row.conta_deposito || "",
    chavePix: row.chave_pix || "",
    valorMotorista: Number(row.valor_motorista || 0),
    rotaMapsUrl: row.rota_maps_url || "",
    observacoes: row.observacoes || "",
    situacao: row.situacao || "aguardando_cte",
    docs: {
      placas: Boolean(row.doc_placas),
      antt: Boolean(row.doc_antt),
      contaDeposito: Boolean(row.doc_conta_deposito),
      chavePix: Boolean(row.doc_chave_pix),
      cnh: Boolean(row.doc_cnh_motorista),
      consultaMotorista: Boolean(row.doc_consulta_motorista),
      comprovanteResidencia: Boolean(row.doc_comprovante_residencia),
      numeroMotorista: Boolean(row.doc_numero_motorista),
    },
    cargas: cargas.map((carga) => ({
      id: Number(carga.id),
      bonificacao: carga.bonificacao === true,
      quitacaoHistorica: carga.quitacaoHistorica || null,
      codigo: carga.codigo || "",
      cliente: carga.cliente || "",
      clienteFinal: carga.clienteFinal || "",
      tomadorServico: carga.tomadorServico || "",
      origem: carga.origem || "",
      ufOrigem: carga.ufOrigem || "",
      destino: carga.destino || "",
      ufDestino: carga.ufDestino || "",
      material: carga.material || "",
      peso: Number(carga.peso || 0),
      volumes: carga.volumes == null ? null : Number(carga.volumes),
      valorCliente: Number(carga.valorCliente || 0),
      status: carga.status || "",
      documentos: Array.isArray(carga.documentos) ? carga.documentos : [],
      financeiro: carga.financeiro || { ...EMPTY_FINANCIAL },
    })),
    criadoPor: row.criado_por_login || "",
    atualizadoPor: row.atualizado_por_login || "",
    criadoEm: row.criado_em,
    atualizadoEm: row.atualizado_em,
    financeiro: row.financeiro || { ...EMPTY_FINANCIAL },
  };
}

async function savePricingFields(client, cargaId, input = {}) {
  const calculo = input.calculoPreco && typeof input.calculoPreco === "object" ? input.calculoPreco : {};
  await client.query(
    `UPDATE ${CARGAS()} SET custo_estimado=$2,preco_minimo_calculado=$3,preco_sugerido_calculado=$4,
     margem_estimada=$5,calculo_preco=$6::jsonb
     WHERE id=$1`,
    [cargaId, number(calculo.custoEstimado, null), number(calculo.precoMinimo, null),
      number(calculo.precoSugerido, null), number(calculo.margemEstimada, null), JSON.stringify(calculo)],
  );
}

const cargaSelect = () => `
  SELECT c.*, v.id AS viagem_id, v.numero_viagem, v.placa_veiculo, v.motorista, v.documento_erp,
    COALESCE((
      SELECT JSONB_AGG(TO_JSONB(r) ORDER BY r.ordem, r.id)
       FROM ${ROTAS()} r WHERE r.carga_id = c.id
    ), '[]'::jsonb) AS paradas,
    COALESCE((
      SELECT JSONB_AGG(TO_JSONB(d) ORDER BY d.id)
       FROM ${DOCUMENTOS()} d WHERE d.carga_id = c.id
    ), '[]'::jsonb) AS documentos
  FROM ${CARGAS()} c
   LEFT JOIN ${VINCULOS()} vc ON vc.carga_id = c.id
   LEFT JOIN ${VIAGENS()} v ON v.id = vc.viagem_id
`;

export const viagemSelect = (financialOnly = false) => `
  SELECT ${financialOnly ? "v.id" : "v.*"},
    COALESCE((
      SELECT JSONB_AGG(JSONB_BUILD_OBJECT(
        'id', c.id, 'bonificacao', c.bonificacao,
        'quitacaoHistorica', c.dados_legados->'quitacao_historica',
        ${financialOnly ? "" : `
        'codigo', c.codigo_carga, 'cliente', c.cliente,
        'clienteFinal', c.cliente_final, 'tomadorServico', c.tomador_servico,
        'origem', c.cidade_origem, 'ufOrigem', c.uf_origem,
        'destino', c.cidade_destino, 'ufDestino', c.uf_destino,
         'material', c.material, 'peso', c.peso_kg, 'volumes', c.volumes, 'valorCliente', c.valor_cliente, 'status', c.status,`}
        'documentos', COALESCE((
          SELECT JSONB_AGG(JSONB_BUILD_OBJECT(
            'id', d.id, 'tipo', d.tipo_documento, 'numero', d.numero_documento,
            'chave', d.chave_documento,
            'empresa', d.empresa_documento, 'serie', d.serie_documento
            ${financialOnly ? "" : ", 'link', d.link_documento, 'observacoes', d.observacoes"}
          ) ORDER BY d.id) FROM ${DOCUMENTOS()} d WHERE d.carga_id = c.id
        ), '[]'::jsonb)
      ) ORDER BY c.id)
       FROM ${VINCULOS()} vc
       JOIN ${CARGAS()} c ON c.id = vc.carga_id
       WHERE vc.viagem_id = v.id
    ), '[]'::jsonb) AS cargas
  FROM ${VIAGENS()} v
`;

async function financialByCteDocuments(cargas = []) {
  const references = cargas.flatMap((carga) => (carga.documentos || []).filter(isCte));
  const keys = [...new Set(references.map((item) => text(item.chave)).filter(Boolean))];
  const numbers = [...new Set(references.map((item) => text(item.numero)).filter(Boolean).map((value) => String(Number(value))))];
  if (!keys.length && !numbers.length) return [];

  const { rows } = await financialCache.get(JSON.stringify([keys.sort(), numbers.sort()]), () => clientPool.query(`
    WITH cte_documentos AS (
      SELECT DISTINCT
        con.empresacon,
        con.seriecon,
        con.codigocon,
        con.codigocon::text AS numero,
        NULLIF(TRIM(con.chavectecon), '') AS chave
      FROM logistica.conhecimentos con
      WHERE COALESCE(con.statuscon, 0) <> 3
        AND (
          (CARDINALITY($1::text[]) > 0 AND TRIM(COALESCE(con.chavectecon, '')) = ANY($1::text[]))
          OR (CARDINALITY($2::text[]) > 0 AND con.codigocon::text = ANY($2::text[]))
        )
    ),
    vinculos AS (
      SELECT DISTINCT
        cd.empresacon, cd.seriecon, cd.codigocon, cd.numero, cd.chave,
        rec.empresarec, rec.serierec, rec.duplicatarec, rec.parcelarec,
        rec.statusrec, COALESCE(rec.valorduplicatarec, 0)::numeric AS valor_total,
        COALESCE(rec.valorabertorec, 0)::numeric AS valor_aberto,
        rec.dataemissaorec::date AS data_emissao,
        rec.datavencimentorec::date AS data_vencimento,
        COALESCE(NULLIF(TRIM(rec.documentorec::text), ''), rec.duplicatarec::text) AS documento,
        rcb.data_recebimento,
        COALESCE(rcb.valor_recebido, GREATEST(COALESCE(rec.valorduplicatarec, 0) - COALESCE(rec.valorabertorec, 0), 0))::numeric AS valor_recebido
      FROM cte_documentos cd
      JOIN financeiro.receberconhecimentosvinculados rcv
        ON rcv.empresa = cd.empresacon
       AND ((rcv.serieconhecimento = cd.seriecon AND rcv.codigoconhecimento = cd.codigocon)
         OR (rcv.serieorcamento = cd.seriecon AND rcv.codigoorcamento = cd.codigocon))
      JOIN financeiro.receber rec
        ON rec.empresarec = rcv.empresa
       AND rec.serierec = rcv.serie
       AND rec.duplicatarec = rcv.duplicata
      LEFT JOIN LATERAL (
        SELECT MAX(datarecebimentorcb)::date AS data_recebimento,
          CASE WHEN COUNT(*) > 0 THEN COALESCE(SUM(valorrecebidorcb), 0)::numeric END AS valor_recebido
        FROM financeiro.receberrecebimentos
        WHERE empresarcb = rec.empresarec AND seriercb = rec.serierec
          AND duplicatarcb = rec.duplicatarec AND parcelarcb = rec.parcelarec
      ) rcb ON TRUE

      UNION

      SELECT DISTINCT
        cd.empresacon, cd.seriecon, cd.codigocon, cd.numero, cd.chave,
        rec.empresarec, rec.serierec, rec.duplicatarec, rec.parcelarec,
        rec.statusrec, COALESCE(rec.valorduplicatarec, 0)::numeric AS valor_total,
        COALESCE(rec.valorabertorec, 0)::numeric AS valor_aberto,
        rec.dataemissaorec::date AS data_emissao,
        rec.datavencimentorec::date AS data_vencimento,
        COALESCE(NULLIF(TRIM(rec.documentorec::text), ''), rec.duplicatarec::text) AS documento,
        rcb.data_recebimento,
        COALESCE(rcb.valor_recebido, GREATEST(COALESCE(rec.valorduplicatarec, 0) - COALESCE(rec.valorabertorec, 0), 0))::numeric AS valor_recebido
      FROM cte_documentos cd
      JOIN financeiro.receberconhecimentos rcc
        ON rcc.empresarcc = cd.empresacon
       AND rcc.conhecimentorcc = cd.codigocon
       AND NOT EXISTS (
         SELECT 1 FROM logistica.conhecimentos other
         WHERE other.empresacon=cd.empresacon AND other.codigocon=cd.codigocon
           AND other.seriecon<>cd.seriecon AND COALESCE(other.statuscon,0)<>3
       )
      JOIN financeiro.receber rec
        ON rec.empresarec = rcc.empresarcc
       AND rec.serierec = rcc.seriercc
       AND rec.duplicatarec = rcc.duplicatarcc
       AND rec.parcelarec = rcc.parcelarcc
      LEFT JOIN LATERAL (
        SELECT MAX(datarecebimentorcb)::date AS data_recebimento,
          CASE WHEN COUNT(*) > 0 THEN COALESCE(SUM(valorrecebidorcb), 0)::numeric END AS valor_recebido
        FROM financeiro.receberrecebimentos
        WHERE empresarcb = rec.empresarec AND seriercb = rec.serierec
          AND duplicatarcb = rec.duplicatarec AND parcelarcb = rec.parcelarec
      ) rcb ON TRUE
    ),
    totais AS (
      SELECT
        cd.empresacon, cd.seriecon, cd.codigocon, cd.numero, cd.chave,
        COUNT(v.duplicatarec) FILTER (WHERE v.statusrec IN (1, 2, 5, 6))::int AS titulos,
        COALESCE(SUM(v.valor_total) FILTER (WHERE v.statusrec IN (1, 2, 5, 6)), 0)::numeric AS valor_total,
        COALESCE(SUM(v.valor_aberto) FILTER (WHERE v.statusrec IN (1, 2, 5, 6)), 0)::numeric AS valor_aberto,
        COUNT(v.duplicatarec) FILTER (WHERE v.statusrec = 2)::int AS quitados,
        COUNT(v.duplicatarec) FILTER (WHERE v.statusrec IN (5, 6))::int AS revisar,
        COALESCE(SUM(GREATEST(v.valor_total - v.valor_aberto, 0)) FILTER (WHERE v.statusrec IN (1, 2, 5, 6)), 0)::numeric AS recebido,
        COALESCE(JSONB_AGG(DISTINCT JSONB_BUILD_OBJECT(
          'id', v.empresarec || ':' || v.serierec || ':' || v.duplicatarec || ':' || v.parcelarec,
          'empresa', v.empresarec,
          'serie', v.serierec,
          'duplicata', v.duplicatarec,
          'parcela', v.parcelarec,
          'documento', v.documento,
          'emissao', v.data_emissao,
          'vencimento', v.data_vencimento,
          'dataRecebimento', v.data_recebimento,
          'valorTotal', v.valor_total,
          'valorRecebido', v.valor_recebido,
          'valorAberto', v.valor_aberto,
          'status', CASE
            WHEN v.statusrec = 3 THEN 'cancelado'
            WHEN v.statusrec IN (5, 6) THEN 'revisar'
            WHEN v.statusrec = 2 AND v.valor_aberto <= 0.009 THEN 'quitado'
            WHEN v.valor_recebido > 0.009 AND v.valor_aberto > 0.009 THEN 'parcial'
            ELSE 'em_aberto'
          END
        )) FILTER (WHERE v.duplicatarec IS NOT NULL), '[]'::jsonb) AS parcelas
      FROM cte_documentos cd
      LEFT JOIN vinculos v
        ON v.empresacon = cd.empresacon
       AND v.seriecon = cd.seriecon
       AND v.codigocon = cd.codigocon
      GROUP BY cd.empresacon, cd.seriecon, cd.codigocon, cd.numero, cd.chave
    )
    SELECT *, CASE
      WHEN titulos = 0 THEN 'sem_titulo'
      WHEN revisar > 0 THEN 'revisar'
      WHEN valor_aberto <= 0.009 AND quitados = titulos THEN 'quitado'
      WHEN recebido > 0.009 THEN 'parcial'
      ELSE 'em_aberto'
    END AS status_financeiro
    FROM totais
  `, [keys, numbers]));

  return rows.map(row => {
    const item = {
      status: row.status_financeiro,
      titulos: number(row.titulos),
      valorTotal: roundMoney(row.valor_total),
      valorAberto: roundMoney(row.valor_aberto),
      ctes: 1,
      parcelas: Array.isArray(row.parcelas) ? row.parcelas.map((parcela) => ({
        ...parcela,
        valorTotal: roundMoney(parcela.valorTotal),
        valorRecebido: roundMoney(parcela.valorRecebido),
        valorAberto: roundMoney(parcela.valorAberto),
      })) : [],
    };
    return { empresa: row.empresacon, serie: row.seriecon, numero: row.numero, chave: row.chave, financial: item };
  });
}

export async function enrichCargasFinancial(cargas = [], logger = null) {
  try {
    const lookup = await financialByCteDocuments(cargas.filter(carga => !carga.quitacaoHistorica && !carga.bonificacao));
    return cargas.map((carga) => {
      if (carga.bonificacao) return { ...carga, financeiro: { ...EMPTY_FINANCIAL, status: 'bonificacao' } };
      if (carga.quitacaoHistorica) return { ...carga, financeiro: historicalFinancial(carga) };
      const ctes = (carga.documentos || []).filter(isCte);
      const statuses = ctes.map(documento => {
        const match = resolveCargaDocumento(documento, lookup);
        return match?.financial || { ...EMPTY_FINANCIAL, status: "revisar", ctes: 1 };
      });
      return { ...carga, financeiro: aggregateFinancialStatuses(statuses, ctes.length) };
    });
  } catch (error) {
    logger?.warn?.({ err: error }, "Falha ao consultar situacao financeira das cargas V2");
    return cargas.map((carga) => ({
      ...carga,
      financeiro: carga.bonificacao ? { ...EMPTY_FINANCIAL, status: 'bonificacao' } : carga.quitacaoHistorica ? historicalFinancial(carga) : { ...EMPTY_FINANCIAL, status: "indisponivel" },
    }));
  }
}

async function enrichViagensFinancial(viagens = [], logger = null) {
  const flat = viagens.flatMap((viagem) => viagem.cargas || []);
  const enriched = await enrichCargasFinancial(flat, logger);
  const queues = new Map();
  for (const carga of enriched) {
    if (!queues.has(carga.id)) queues.set(carga.id, []);
    queues.get(carga.id).push(carga);
  }
  return viagens.map((viagem) => {
    const cargas = (viagem.cargas || []).map((carga) => queues.get(carga.id)?.shift() || carga);
    const statuses = cargas.filter((carga) => carga.financeiro?.ctes > 0 || carga.quitacaoHistorica || carga.bonificacao).map((carga) => carga.financeiro);
    const financeiro = aggregateFinancialStatuses(statuses, cargas.length);
    financeiro.ctes = cargas.reduce((sum, carga) => sum + number(carga.financeiro?.ctes), 0);
    if (cargas.length && cargas.every(carga => carga.quitacaoHistorica)) financeiro.quitacaoHistorica = cargas[0].quitacaoHistorica;
    return { ...viagem, cargas, financeiro };
  });
}

async function replaceRotas(client, cargaId, paradas = []) {
  await client.query(`DELETE FROM ${ROTAS()} WHERE carga_id=$1`, [cargaId]);
  for (const [index, parada] of (Array.isArray(paradas) ? paradas : []).entries()) {
    await client.query(
      `INSERT INTO ${ROTAS()} (carga_id,ordem,tipo_parada,cidade,uf,cliente,endereco,numero_nota_fiscal,observacoes,volumes)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [cargaId, number(parada.ordem, index + 1), text(parada.tipo, "entrega"), text(parada.cidade),
        text(parada.uf, "").slice(0, 2).toUpperCase(), text(parada.cliente), text(parada.endereco),
        text(parada.nf || parada.numeroNotaFiscal), text(parada.observacoes || parada.obs),parseVolumes(parada.volumes)],
    );
  }
}

async function syncViagemStatus(client, viagemId) {
  const current = await client.query(`SELECT situacao FROM ${VIAGENS()} WHERE id=$1`, [viagemId]);
  if (current.rows[0]?.situacao === "cancelado") return;
  const { rows } = await client.query(
    `SELECT COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE c.status IN ('em_transito','entregue'))::int AS com_cte,
       COUNT(*) FILTER (WHERE c.status='entregue')::int AS entregues
     FROM ${VINCULOS()} vc JOIN ${CARGAS()} c ON c.id=vc.carga_id WHERE vc.viagem_id=$1`,
    [viagemId],
  );
  const status = rows[0].total > 0 && rows[0].total === rows[0].entregues
    ? "entregue"
    : rows[0].total > 0 && rows[0].total === rows[0].com_cte ? "em_transito" : "aguardando_cte";
  await client.query(`UPDATE ${VIAGENS()} SET situacao=$2,atualizado_em=NOW() WHERE id=$1`, [viagemId, status]);
}

let deliverySyncPromise = null;
let lastDeliverySyncAt = 0;

export async function syncDeliveredCargasV2() {
  if (deliverySyncPromise) return deliverySyncPromise;
  if (Date.now() - lastDeliverySyncAt < 60_000) return { updated: 0 };
  deliverySyncPromise = (async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Document edits lock the same carga row. Hold it until delivery is saved.
      const locked = await client.query(`SELECT id FROM ${CARGAS()} c WHERE status IN ('em_transito','aguardando_cte','aguardando_viagem')
        AND EXISTS (SELECT 1 FROM ${DOCUMENTOS()} d WHERE d.carga_id=c.id
          AND REGEXP_REPLACE(UPPER(d.tipo_documento),'[^A-Z]','','g') IN ('CTE','ORAMENTO','ORCAMENTO'))
        ORDER BY id FOR UPDATE`);
      // Separate statement gets a fresh snapshot after any concurrent edit.
      const pending = await client.query(`
        SELECT c.id AS carga_id, UPPER(REGEXP_REPLACE(COALESCE(v.placa_veiculo,''),'[^A-Z0-9]','','g')) AS placa,
          NULLIF(TRIM(d.numero_documento),'') AS numero, NULLIF(TRIM(d.chave_documento),'') AS chave,
          d.empresa_documento AS empresa, d.serie_documento AS serie, d.tipo_documento AS tipo
        FROM ${CARGAS()} c
        LEFT JOIN ${VINCULOS()} vc ON vc.carga_id=c.id
        LEFT JOIN ${VIAGENS()} v ON v.id=vc.viagem_id
        JOIN ${DOCUMENTOS()} d ON d.carga_id=c.id
        WHERE c.status IN ('em_transito','aguardando_cte','aguardando_viagem')
          AND c.id=ANY($1::bigint[])
          AND REGEXP_REPLACE(UPPER(COALESCE(d.tipo_documento,'')),'[^A-Z]','','g') IN ('CTE','ORAMENTO','ORCAMENTO')
        ORDER BY c.id, d.id
      `, [locked.rows.map(row => row.id)]);
      let cargaIds = [];
      if (pending.rowCount) {
        const keys = [...new Set(pending.rows.map(row => row.chave).filter(Boolean))];
        const numbers = [...new Set(pending.rows.map(row => row.numero).filter(Boolean).map(value => String(Number(value))))];
        // Closed manifests or full financial settlement confirm delivery.
        // Forecast dates and partial payments cannot close a carga.
        // Fetch pending documents too, so ambiguity cannot look like delivery.
        const candidates = await clientPool.query(`
          SELECT con.codigocon::text AS numero, NULLIF(TRIM(con.chavectecon),'') AS chave,
            con.empresacon::text AS empresa, con.seriecon::text AS serie,
            UPPER(REGEXP_REPLACE(COALESCE(con.veiculocon::text,''),'[^A-Z0-9]','','g')) AS placa,
            con.dataemissaocon AS "emissaoAt"
          FROM logistica.conhecimentos con
          WHERE COALESCE(con.statuscon,0) <> 3
            AND ((CARDINALITY($1::text[]) > 0 AND TRIM(COALESCE(con.chavectecon,'')) = ANY($1::text[]))
              OR (CARDINALITY($2::text[]) > 0 AND con.codigocon::text = ANY($2::text[])))
        `, [keys, numbers]);
        const groups = new Map();
        for (const doc of pending.rows) {
          if (!groups.has(doc.carga_id)) groups.set(doc.carga_id, { id: Number(doc.carga_id), documentos: [] });
          groups.get(doc.carga_id).documentos.push({ ...doc, tipo: doc.tipo || "CT-e" });
        }
        const finances = await enrichCargasFinancial([...groups.values()]);
        const paidIds = finances.filter(carga => carga.financeiro.status === "quitado").map(carga => carga.id);
        cargaIds = [...new Set([...paidIds, ...deliveredCargaIds(pending.rows, await cargaDocumentosDelivery(candidates.rows))])];
        if (cargaIds.length) {
          await client.query(`UPDATE ${CARGAS()} SET status='entregue',atualizado_em=NOW() WHERE id=ANY($1::bigint[]) AND status IN ('em_transito','aguardando_cte','aguardando_viagem')`, [cargaIds]);
          const trips = await client.query(`SELECT DISTINCT viagem_id FROM ${VINCULOS()} WHERE carga_id=ANY($1::bigint[])`, [cargaIds]);
          for (const row of trips.rows) await syncViagemStatus(client, row.viagem_id);
        }
      }
      await client.query("COMMIT");
      if (cargaIds.length) metadataCache.clear();
      lastDeliverySyncAt = Date.now();
      return { updated: cargaIds.length };
    } catch (error) { lastDeliverySyncAt = Date.now(); await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  })();
  try { return await deliverySyncPromise; }
  catch (error) { lastDeliverySyncAt = Date.now(); throw error; }
  finally { deliverySyncPromise = null; }
}

cargasViagensV2Router.get("/cargas-viagens-v2/resumo", async (req, res, next) => {
  try {
    void syncDeliveredCargasV2().catch((error) => req.log?.warn({ err: error }, "Falha ao sincronizar entregas V2"));
    const result = await metadataCache.get("resumo", async () => {
    const [localResult, financialRows] = await Promise.all([
      pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM ${CARGAS()}) AS cargas,
        (SELECT COUNT(*)::int FROM ${CARGAS()} WHERE status='aguardando_viagem') AS aguardando_veiculo,
        (SELECT COUNT(DISTINCT carga_id)::int FROM ${VINCULOS()}) AS cargas_vinculadas,
        (SELECT COUNT(*)::int FROM ${CARGAS()} WHERE status='aguardando_cte') AS aguardando_cte,
        (SELECT COUNT(*)::int FROM ${CARGAS()} WHERE status='em_transito') AS cargas_em_transito,
        (SELECT COUNT(*)::int FROM ${CARGAS()} WHERE status='entregue') AS cargas_entregues,
        (SELECT COUNT(*)::int FROM ${VIAGENS()}) AS viagens,
        (SELECT COUNT(*)::int FROM ${VIAGENS()} WHERE situacao='aguardando_cte') AS viagens_aguardando_cte,
        (SELECT COUNT(*)::int FROM ${VIAGENS()} WHERE situacao='em_transito') AS viagens_em_transito,
        (SELECT COUNT(*)::int FROM ${VIAGENS()} WHERE situacao='entregue') AS viagens_entregues
      `),
      pool.query(`
        SELECT c.id, c.status, c.dados_legados, c.bonificacao, vc.viagem_id,
          COALESCE(JSONB_AGG(JSONB_BUILD_OBJECT(
            'tipo', d.tipo_documento, 'numero', d.numero_documento, 'chave', d.chave_documento,
            'empresa', d.empresa_documento, 'serie', d.serie_documento
          )) FILTER (WHERE d.id IS NOT NULL), '[]'::jsonb) AS documentos
        FROM ${CARGAS()} c
        LEFT JOIN ${VINCULOS()} vc ON vc.carga_id = c.id
        LEFT JOIN ${DOCUMENTOS()} d ON d.carga_id = c.id
          AND REGEXP_REPLACE(UPPER(COALESCE(d.tipo_documento, '')), '[^A-Z]', '', 'g') IN ('CTE','ORAMENTO','ORCAMENTO')
        GROUP BY c.id, c.status, vc.viagem_id
      `),
    ]);
    const financialLoads = await enrichCargasFinancial(financialRows.rows.map((row) => ({
      id: Number(row.id),
      status: row.status,
      bonificacao: row.bonificacao === true,
      quitacaoHistorica: row.dados_legados?.quitacao_historica || null,
      viagemId: row.viagem_id ? Number(row.viagem_id) : null,
      documentos: row.documentos || [],
    })), req.log);
    const cargaQuitadas = financialLoads.filter((carga) => carga.financeiro.status === "quitado").length;
    const byTrip = new Map();
    for (const carga of financialLoads.filter((item) => item.viagemId)) {
      if (!byTrip.has(carga.viagemId)) byTrip.set(carga.viagemId, []);
      byTrip.get(carga.viagemId).push(carga);
    }
    const viagensQuitadas = [...byTrip.values()].filter((cargas) =>
      cargas.some(carga => carga.financeiro.status === 'quitado') && cargas.every((carga) => ['quitado','bonificacao'].includes(carga.financeiro.status)),
    ).length;
    return {
      ...localResult.rows[0],
      em_transito: localResult.rows[0].cargas_em_transito,
      quitadas: cargaQuitadas,
      viagens_quitadas: viagensQuitadas,
    };
    });
    res.json(result);
  } catch (error) { next(error); }
});

cargasViagensV2Router.get('/cargas-viagens-v2/volumes-extras', async (_req,res,next) => {
  try {
    const {rows}=await pool.query(`SELECT id::text, description FROM ${tableName('itinerary_extra_catalog')} ORDER BY description`);
    res.json(rows);
  } catch(error) { next(error); }
});
cargasViagensV2Router.post('/cargas-viagens-v2/volumes-extras', async (req,res,next) => {
  try {
    const {description,key}=extraCatalogName(req.body.description);
    const {rows}=await pool.query(`INSERT INTO ${tableName('itinerary_extra_catalog')} AS catalog (description,normalized_name)
      VALUES ($1,$2) ON CONFLICT (normalized_name) DO UPDATE SET normalized_name=EXCLUDED.normalized_name
      RETURNING id::text, description`,[description,key]);
    res.json(rows[0]);
  } catch(error) { next(error); }
});
cargasViagensV2Router.get('/cargas-viagens-v2/responsaveis', async (req,res,next) => {
  try { res.json(await listResponsaveis(req.query.q)); } catch(error) { next(error); }
});
cargasViagensV2Router.get("/cargas-viagens-v2/filtros", async (_req, res, next) => {
  try {
    const result = await metadataCache.get("filtros", async () => {
    const [{ rows }, activeSellers] = await Promise.all([pool.query(`
      SELECT
        ARRAY(SELECT DISTINCT cliente FROM ${CARGAS()} WHERE NULLIF(TRIM(cliente),'') IS NOT NULL ORDER BY cliente) AS empresas,
        ARRAY(SELECT DISTINCT cidade_origem FROM ${CARGAS()} WHERE NULLIF(TRIM(cidade_origem),'') IS NOT NULL ORDER BY cidade_origem) AS origens,
        ARRAY(SELECT DISTINCT uf_origem FROM ${CARGAS()} WHERE NULLIF(TRIM(uf_origem),'') IS NOT NULL ORDER BY uf_origem) AS ufs_origem,
        ARRAY(SELECT DISTINCT cidade_destino FROM ${CARGAS()} WHERE NULLIF(TRIM(cidade_destino),'') IS NOT NULL ORDER BY cidade_destino) AS destinos,
        ARRAY(SELECT DISTINCT uf_destino FROM ${CARGAS()} WHERE NULLIF(TRIM(uf_destino),'') IS NOT NULL ORDER BY uf_destino) AS ufs_destino,
        ARRAY(SELECT DISTINCT material FROM ${CARGAS()} WHERE NULLIF(TRIM(material),'') IS NOT NULL ORDER BY material) AS materiais
    `), clientPool.query(`
      SELECT DISTINCT TRIM(p.nomepes::text) AS nome
      FROM logistica.representantes r
      INNER JOIN gerais.pessoas p ON p.codigorepresentantepes = r.codigorep
      WHERE NULLIF(TRIM(p.nomepes::text), '') IS NOT NULL
        AND p.ativopes::text = 'S'
        AND UPPER(TRIM(p.nomepes::text)) IN ('MAICON STEINBACH', 'MAURICIO STEINBACK')
      ORDER BY nome
    `)]);
    return {
      empresas: rows[0].empresas || [],
      origens: rows[0].origens || [],
      ufsOrigem: rows[0].ufs_origem || [],
      destinos: rows[0].destinos || [],
      ufsDestino: rows[0].ufs_destino || [],
      materiais: rows[0].materiais || [],
      vendedores: activeSellers.rows.map((row) => row.nome),
      responsaveis: await listResponsaveis(),
    };
    });
    res.json(result);
  } catch (error) { next(error); }
});

cargasViagensV2Router.get("/cargas-viagens-v2/cargas", async (req, res, next) => {
  try {
    void syncDeliveredCargasV2().catch((error) => req.log?.warn({ err: error }, "Falha ao sincronizar entregas V2"));
    const values = [];
    const where = [];
    applyCargasListPeriod(req.query,"c.data",values,where);
    const forecastWhere = forecastFilter("carga",req.query.alerta);
    if (forecastWhere) where.push(forecastWhere);
    if (req.query.status === "veiculo_vinculado") {
      where.push("vc.viagem_id IS NOT NULL");
    } else if (text(req.query.status)) {
      values.push(text(req.query.status));
      where.push(`c.status=$${values.length}`);
    }
    if (text(req.query.q)) {
      values.push(`%${text(req.query.q)}%`);
      where.push(`CONCAT_WS(' ',c.codigo_carga,c.cliente,c.cliente_final,c.cidade_origem,c.uf_origem,c.cidade_destino,c.uf_destino,c.material,v.numero_viagem,v.placa_veiculo,v.motorista) ILIKE $${values.length}`);
    }
    const partialFilters = [
      ["empresa", "c.cliente"],
      ["origem", "c.cidade_origem"],
      ["destino", "c.cidade_destino"],
      ["material", "c.material"],
      ["vendedor", "c.vendedor"],
      ["responsavel", "c.responsavel_erp->>'nome'"],
    ];
    for (const [queryKey, column] of partialFilters) {
      if (!text(req.query[queryKey])) continue;
      values.push(`%${text(req.query[queryKey])}%`);
      where.push(`${column} ILIKE $${values.length}`);
    }
    const exactFilters = [
      ["ufOrigem", "c.uf_origem"],
      ["ufDestino", "c.uf_destino"],
    ];
    for (const [queryKey, column] of exactFilters) {
      if (!text(req.query[queryKey])) continue;
      values.push(text(req.query[queryKey]).toUpperCase());
      where.push(`UPPER(${column})=$${values.length}`);
    }
    const financialFilter = text(req.query.financeiro, "").toLowerCase();
    if (financialFilter && financialFilter !== "sem_cte") {
      where.push(`(c.bonificacao OR c.dados_legados ? 'quitacao_historica' OR EXISTS (
        SELECT 1 FROM ${DOCUMENTOS()} fd
        WHERE fd.carga_id = c.id
          AND REGEXP_REPLACE(UPPER(COALESCE(fd.tipo_documento, '')), '[^A-Z]', '', 'g') IN ('CTE','ORAMENTO','ORCAMENTO')
      ))`);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const paged = req.query.page !== undefined || req.query.pageSize !== undefined;
    if (!paged) {
      const { rows } = await pool.query(`${cargaSelect()} ${whereSql} ORDER BY c.data DESC,c.id DESC LIMIT 500`, values);
      const items = await enrichCargasFinancial(rows.map(mapCarga), req.log);
      return res.json(financialFilter ? items.filter((item) => item.financeiro.status === financialFilter) : items);
    }
    const { page, pageSize, offset } = pagination(req.query);
    if (financialFilter) {
      // Determine financial membership with only IDs and documents; fetch full details for this page.
      const { rows } = await pool.query(`SELECT c.id, c.dados_legados, c.bonificacao,
        COALESCE((SELECT JSONB_AGG(TO_JSONB(d)) FROM ${DOCUMENTOS()} d WHERE d.carga_id=c.id), '[]'::jsonb) AS documentos
        FROM ${CARGAS()} c LEFT JOIN ${VINCULOS()} vc ON vc.carga_id=c.id
        LEFT JOIN ${VIAGENS()} v ON v.id=vc.viagem_id
        ${whereSql} ORDER BY c.data DESC,c.id DESC`, values);
      const enriched = await enrichCargasFinancial(rows.map(mapCarga), req.log);
      const filtered = enriched.filter((item) => item.financeiro.status === financialFilter);
      const pageLoads = filtered.slice(offset, offset + pageSize);
      const finances = new Map(pageLoads.map(item => [item.id, item.financeiro]));
      const details = pageLoads.length ? await pool.query(`${cargaSelect()} WHERE c.id=ANY($1::bigint[]) ORDER BY c.data DESC,c.id DESC`, [pageLoads.map(item => item.id)]) : { rows: [] };
      return res.json({
        items: details.rows.map(row => ({ ...mapCarga(row), financeiro: finances.get(Number(row.id)) })),
        total: filtered.length,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(filtered.length / pageSize)),
      });
    }
    const countResult = await pool.query(
      `SELECT COUNT(DISTINCT c.id)::int AS total FROM ${CARGAS()} c
       LEFT JOIN ${VINCULOS()} vc ON vc.carga_id=c.id
       LEFT JOIN ${VIAGENS()} v ON v.id=vc.viagem_id ${whereSql}`,
      values,
    );
    const total = Number(countResult.rows[0]?.total || 0);
    const pagedValues = [...values, pageSize, offset];
    const { rows } = await pool.query(
      `${cargaSelect()} ${whereSql} ORDER BY c.data DESC,c.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      pagedValues,
    );
    const items = await enrichCargasFinancial(rows.map(mapCarga), req.log);
    res.json({ items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) });
  } catch (error) { next(error); }
});

cargasViagensV2Router.get('/cargas-viagens-v2/cargas/:id/historico-valores', async (req,res,next) => {
  try {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({error:'Carga inválida.'});
    const before = req.query.before;
    if (before !== undefined && (typeof before !== 'string' || !/^\d+$/.test(before))) return res.status(400).json({error:'Página inválida.'});
    const {rows:[carga]} = await pool.query(`SELECT codigo_carga AS codigo,valor_cliente AS valor,
      criado_por_login AS "criadoPor",criado_em AS "criadoEm",
      atualizado_por_login AS "atualizadoPor",atualizado_em AS "atualizadoEm"
      FROM ${CARGAS()} WHERE id=$1`,[req.params.id]);
    if (!carga) return res.status(404).json({error:'Carga não encontrada.'});
    const {rows} = await pool.query(`SELECT h.id::text,valor_anterior AS "valorAnterior",valor_novo AS "valorNovo",
      usuario_login AS usuario,criado_em AS data FROM ${tableName('carga_historico_valores')} h
      WHERE carga_id=$1 AND ($2::bigint IS NULL OR h.id<$2::bigint) ORDER BY h.id DESC LIMIT 51`,[req.params.id,before || null]);
    res.set('Cache-Control','no-store').json({carga,items:rows.slice(0,50),next:rows.length>50?rows[49].id:null});
  } catch(error) {next(error);}
});

cargasViagensV2Router.get("/cargas-viagens-v2/cargas/:id", async (req, res, next) => {
  try {
    const { rows } = await pool.query(`${cargaSelect()} WHERE c.id=$1`, [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Carga nao encontrada." });
    const [item] = await enrichCargasFinancial([mapCarga(rows[0])], req.log);
    res.json(item);
  } catch (error) { next(error); }
});

cargasViagensV2Router.post("/cargas-viagens-v2/cargas", async (req, res, next) => {
  let client;
  try {
    const input = req.body || {};
    const responsavel = await resolveResponsavel(input.responsavel);
    client = await pool.connect();
    const user = auditUser(req.user);
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO ${CARGAS()} (data,cliente,cliente_final,tomador_servico,vendedor,cidade_origem,uf_origem,cidade_destino,uf_destino,material,peso_kg,valor_cliente,condicao_pagamento,observacoes,status,status_aprovacao,criado_por_id,criado_por_login,atualizado_por_id,atualizado_por_login)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'aguardando_viagem',$15,$16,$17,$16,$17) RETURNING id,valor_cliente`,
      [date(input.data), text(input.cliente, ""), text(input.clienteFinal), text(input.tomadorServico), text(input.vendedor),
        text(input.origem, ""), text(input.ufOrigem, "").slice(0, 2).toUpperCase(), text(input.destino, ""),
        text(input.ufDestino, "").slice(0, 2).toUpperCase(), text(input.material), number(input.peso),
        number(input.valorCliente), text(input.condicaoPagamento), text(input.observacoes), "rascunho",
        user.id, user.login],
    );
    const id = rows[0].id;
    await recordCargaValue(client,id,null,rows[0].valor_cliente,user);
    await saveForecast(client,"carga",id,input,user,true);
    await client.query(`UPDATE ${CARGAS()} SET responsavel_erp=$2::jsonb WHERE id=$1`,[id,JSON.stringify(responsavel)]);
    await client.query(`UPDATE ${CARGAS()} SET volumes=$2 WHERE id=$1`,[id,validateCargaVolumes(input)]);
    await client.query(`UPDATE ${CARGAS()} SET codigo_carga='C-'||LPAD(id::text,6,'0') WHERE id=$1`, [id]);
    await savePricingFields(client, id, input);
    await replaceRotas(client, id, input.paradas);
    const saved = await client.query(`${cargaSelect()} WHERE c.id=$1`, [id]);
    const [item] = await enrichCargasFinancial([mapCarga(saved.rows[0])], req.log);
    await saveOperationAudit(client,req,'carga',id,null,'create');
    await client.query("COMMIT");
    res.status(201).json(item);
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally { client?.release(); }
});

cargasViagensV2Router.put("/cargas-viagens-v2/cargas/:id", async (req, res, next) => {
  let client;
  try {
    const input = req.body || {};
    const responsavel = await resolveResponsavel(input.responsavel);
    client = await pool.connect();
    const user = auditUser(req.user);
    await client.query("BEGIN");
    const auditBefore=await operationSnapshot(client,'carga',req.params.id,true);
    const {rows:[previous]} = await client.query(`SELECT valor_cliente FROM ${CARGAS()} WHERE id=$1 FOR UPDATE`,[req.params.id]);
    if (!previous) {await client.query('ROLLBACK');return res.status(404).json({error:'Carga não encontrada.'});}
    await saveForecast(client,"carga",req.params.id,input,user);
    const { rowCount, rows:updated } = await client.query(
      `UPDATE ${CARGAS()} SET data=$2,cliente=$3,cliente_final=$4,tomador_servico=$5,vendedor=$6,cidade_origem=$7,uf_origem=$8,cidade_destino=$9,uf_destino=$10,material=$11,peso_kg=$12,valor_cliente=$13,condicao_pagamento=$14,observacoes=$15,atualizado_por_id=$16,atualizado_por_login=$17,atualizado_em=NOW() WHERE id=$1 RETURNING valor_cliente`,
      [req.params.id, date(input.data), text(input.cliente, ""), text(input.clienteFinal), text(input.tomadorServico), text(input.vendedor),
        text(input.origem, ""), text(input.ufOrigem, "").slice(0, 2).toUpperCase(), text(input.destino, ""),
        text(input.ufDestino, "").slice(0, 2).toUpperCase(), text(input.material), number(input.peso), number(input.valorCliente),
        text(input.condicaoPagamento), text(input.observacoes), user.id, user.login],
    );
    if (!rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Carga nao encontrada." }); }
    await client.query(`UPDATE ${CARGAS()} SET responsavel_erp=$2::jsonb WHERE id=$1`,[req.params.id,JSON.stringify(responsavel)]);
    await client.query(`UPDATE ${CARGAS()} SET volumes=$2 WHERE id=$1`,[req.params.id,validateCargaVolumes(input)]);
    await savePricingFields(client, req.params.id, input);
    await replaceRotas(client, req.params.id, input.paradas);
    await recordCargaValue(client,req.params.id,previous.valor_cliente,updated[0].valor_cliente,user);
    await saveOperationAudit(client,req,'carga',req.params.id,auditBefore,'edit');
    await client.query("COMMIT");
    const saved = await pool.query(`${cargaSelect()} WHERE c.id=$1`, [req.params.id]);
    const [item] = await enrichCargasFinancial([mapCarga(saved.rows[0])], req.log);
    res.json(item);
  } catch (error) { if (client) await client.query("ROLLBACK").catch(() => {}); next(error); }
  finally { client?.release(); }
});

// Historical approval records are retained, but no longer participate in this workflow.
cargasViagensV2Router.post("/cargas-viagens-v2/cargas/:id/aprovacao", (_req, res) => {
  res.status(410).json({ error: "O fluxo de aprovacao foi desativado. Edite e programe a carga diretamente." });
});

cargasViagensV2Router.delete("/cargas-viagens-v2/cargas/:id", async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const auditBefore=await operationSnapshot(client,'carga',req.params.id,true);
    const current = await client.query(`SELECT id,acompanhamento FROM ${CARGAS()} WHERE id=$1 FOR UPDATE`, [req.params.id]);
    if (!current.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Carga nao encontrada." });
    }
    if (current.rows[0]?.acompanhamento?.historico?.some(entry=>entry.tipo==='nao_carregada')) {
      await client.query('ROLLBACK');return res.status(409).json({error:'Esta carga possui histórico de não carregamento. Use Reabrir carga para preservar a justificativa.'});
    }
    const link = await client.query(`SELECT viagem_id FROM ${VINCULOS()} WHERE carga_id=$1`, [req.params.id]);
    if (link.rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Esta carga pertence a uma viagem. Exclua a viagem antes de excluir a carga." });
    }
    await client.query(`DELETE FROM ${CARGAS()} WHERE id=$1`, [req.params.id]);
    await saveOperationAudit(client,req,'carga',req.params.id,auditBefore,'delete');
    await client.query("COMMIT");
    res.status(204).end();
  } catch (error) { await client.query("ROLLBACK"); next(error); }
  finally { client.release(); }
});

cargasViagensV2Router.get("/cargas-viagens-v2/viagens", async (req, res, next) => {
  try {
    void syncDeliveredCargasV2().catch((error) => req.log?.warn({ err: error }, "Falha ao sincronizar entregas V2"));
    const values = [];
    const where = [];
    applyCargasListPeriod(req.query,"v.data",values,where);
    const forecastWhere = forecastFilter(req.query.etapa === "carregamento" ? "carregamento" : "viagem",req.query.alerta);
    if (forecastWhere) where.push(forecastWhere);
    if (text(req.query.status)) { values.push(text(req.query.status)); where.push(`v.situacao=$${values.length}`); }
    if (text(req.query.q)) {
      values.push(`%${text(req.query.q)}%`);
      where.push(`(CONCAT_WS(' ',v.numero_viagem,v.placa_veiculo,v.motorista) ILIKE $${values.length}
        OR EXISTS (SELECT 1 FROM ${VINCULOS()} qvc JOIN ${DOCUMENTOS()} qd ON qd.carga_id=qvc.carga_id
          WHERE qvc.viagem_id=v.id AND CONCAT_WS(' ',qd.numero_documento,qd.chave_documento) ILIKE $${values.length}))`);
    }
    if (text(req.query.responsavel)) {
      values.push(`%${text(req.query.responsavel)}%`);
      where.push(`EXISTS (SELECT 1 FROM ${VINCULOS()} fvc JOIN ${CARGAS()} fc ON fc.id=fvc.carga_id
        WHERE fvc.viagem_id=v.id AND fc.responsavel_erp->>'nome' ILIKE $${values.length})`);
    }
    if (text(req.query.vendedor)) {
      values.push(`%${text(req.query.vendedor)}%`);
      where.push(`EXISTS (
        SELECT 1 FROM ${VINCULOS()} fvc
        JOIN ${CARGAS()} fc ON fc.id = fvc.carga_id
        WHERE fvc.viagem_id = v.id AND fc.vendedor ILIKE $${values.length}
      )`);
    }
    const financialFilter = text(req.query.financeiro, "").toLowerCase();
    if (financialFilter && financialFilter !== "sem_cte") {
      where.push(`(EXISTS (SELECT 1 FROM ${VINCULOS()} hvc JOIN ${CARGAS()} hc ON hc.id=hvc.carga_id WHERE hvc.viagem_id=v.id AND (hc.bonificacao OR hc.dados_legados ? 'quitacao_historica')) OR EXISTS (
        SELECT 1 FROM ${VINCULOS()} fvc
        JOIN ${DOCUMENTOS()} fd ON fd.carga_id = fvc.carga_id
        WHERE fvc.viagem_id = v.id
          AND REGEXP_REPLACE(UPPER(COALESCE(fd.tipo_documento, '')), '[^A-Z]', '', 'g') IN ('CTE','ORAMENTO','ORCAMENTO')
      ))`);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const paged = req.query.page !== undefined || req.query.pageSize !== undefined;
    if (!paged) {
      const { rows } = await pool.query(`${viagemSelect()} ${whereSql} ORDER BY v.data DESC,v.id DESC LIMIT 500`, values);
      const items = await enrichViagensFinancial(rows.map(mapViagem), req.log);
      return res.json(financialFilter ? items.filter((item) => item.financeiro.status === financialFilter) : items);
    }
    const { page, pageSize, offset } = pagination(req.query);
    if (financialFilter) {
      const { rows } = await pool.query(`${viagemSelect(true)} ${whereSql} ORDER BY v.data DESC,v.id DESC`, values);
      const enriched = await enrichViagensFinancial(rows, req.log);
      const filtered = enriched.filter((item) => item.financeiro.status === financialFilter);
      const pageItems = filtered.slice(offset, offset + pageSize);
      const financialById = new Map(pageItems.map(item => [String(item.id), item]));
      const details = pageItems.length ? await pool.query(
        `${viagemSelect()} WHERE v.id=ANY($1::bigint[]) ORDER BY v.data DESC,v.id DESC`,
        [pageItems.map(item => item.id)],
      ) : { rows: [] };
      const items = details.rows.map(mapViagem).map(item => {
        const financial = financialById.get(String(item.id));
        const byCarga = new Map(financial.cargas.map(carga => [String(carga.id), carga.financeiro]));
        return { ...item, financeiro: financial.financeiro,
          cargas: item.cargas.map(carga => ({ ...carga, financeiro: byCarga.get(String(carga.id)) })) };
      });
      return res.json({
        items,
        total: filtered.length,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(filtered.length / pageSize)),
      });
    }
    const countResult = await pool.query(`SELECT COUNT(*)::int AS total FROM ${VIAGENS()} v ${whereSql}`, values);
    const total = Number(countResult.rows[0]?.total || 0);
    const pagedValues = [...values, pageSize, offset];
    const { rows } = await pool.query(
      `${viagemSelect()} ${whereSql} ORDER BY v.data DESC,v.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      pagedValues,
    );
    const items = await enrichViagensFinancial(rows.map(mapViagem), req.log);
    res.json({ items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) });
  } catch (error) { next(error); }
});

cargasViagensV2Router.get("/cargas-viagens-v2/viagens/:id/documentos-erp", async (req, res, next) => {
  try {
    const {rows} = await pool.query(`SELECT placa_veiculo,tipo_propriedade FROM ${VIAGENS()} WHERE id=$1`,[req.params.id]);
    if (!rows.length) return res.status(404).json({error:'Viagem não encontrada.'});
    res.json(await searchTripDocuments(rows[0],req.query));
  } catch(error) { next(error); }
});

cargasViagensV2Router.put("/cargas-viagens-v2/viagens/:id/documento-erp", async (req, res, next) => {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const auditBefore=await operationSnapshot(client,'viagem',req.params.id,true);
    const {rows} = await client.query(`SELECT placa_veiculo,tipo_propriedade FROM ${VIAGENS()} WHERE id=$1 FOR UPDATE`,[req.params.id]);
    if (!rows.length) { await client.query('ROLLBACK'); return res.status(404).json({error:'Viagem não encontrada.'}); }
    const input = req.body?.documento;
    let documento = null;
    if (input !== null) {
      if (!input?.numero || !input?.empresa || input.tipo !== documentType(rows[0].tipo_propriedade)
        || (input.tipo === 'carta_frete' && typeof input.serie !== 'string')) {
        await client.query('ROLLBACK'); return res.status(400).json({error:'Selecione um documento válido da consulta.'});
      }
      const result = await searchTripDocuments(rows[0],{numero:input.numero,empresa:input.empresa,serie:input.serie});
      documento = result.items[0];
      if (!documento) { await client.query('ROLLBACK'); return res.status(409).json({error:'Documento não disponível para esta placa. Pesquise novamente.'}); }
    }
    const user = auditUser(req.user);
    await client.query(`UPDATE ${VIAGENS()} SET documento_erp=$2::jsonb,atualizado_por_id=$3,atualizado_por_login=$4,atualizado_em=NOW() WHERE id=$1`,[req.params.id,documento ? JSON.stringify(documento) : null,user.id,user.login]);
    await saveOperationAudit(client,req,'viagem',req.params.id,auditBefore,'document');
    await client.query('COMMIT');
    res.json({documentoErp:documento});
  } catch(error) { if (client) await client.query('ROLLBACK'); next(error); }
  finally { client?.release(); }
});

cargasViagensV2Router.put('/cargas-viagens-v2/viagens/:id/itinerario', async (req, res, next) => {
  let client;
  try {
    const itinerario = parseItinerario(req.body?.itinerario);
    const user = auditUser(req.user);
    client=await pool.connect();await client.query('BEGIN');
    const before=await operationSnapshot(client,'viagem',req.params.id,true);
    const { rows } = await client.query(`UPDATE ${VIAGENS()} SET itinerario=$2::jsonb,
      atualizado_por_id=$3,atualizado_por_login=$4,atualizado_em=NOW() WHERE id=$1 RETURNING id`,
      [req.params.id, JSON.stringify(itinerario), user.id, user.login]);
    if (!rows.length) {await client.query('ROLLBACK');return res.status(404).json({ error: 'Viagem não encontrada.' });}
    await saveOperationAudit(client,req,'viagem',req.params.id,before,'itinerary');
    await client.query('COMMIT');
    res.json({ itinerario });
  } catch (error) { if(client)await client.query('ROLLBACK');next(error); }
  finally{client?.release();}
});

cargasViagensV2Router.get("/cargas-viagens-v2/viagens/:id", async (req, res, next) => {
  try {
    const { rows } = await pool.query(`${viagemSelect()} WHERE v.id=$1`, [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Viagem nao encontrada." });
    const [item] = await enrichViagensFinancial([mapViagem(rows[0])], req.log);
    res.json(item);
  } catch (error) { next(error); }
});

const tripNumber = id => `V-${new Date().getFullYear()}-${String(id).padStart(4, "0")}`;

cargasViagensV2Router.post("/cargas-viagens-v2/viagens/numero", async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT nextval(pg_get_serial_sequence('${VIAGENS().replaceAll('"', '')}','id')) AS id`);
    const reservedId = Number(rows[0].id);
    const numero = tripNumber(reservedId);
    const reservaNumero = jwt.sign({ reservedId, numero, userId: auditUser(req.user).id }, config.jwtSecret,
      { audience: "viagem-numero", expiresIn: "7d" });
    res.json({ numero, reservaNumero });
  } catch (error) { next(error); }
});

cargasViagensV2Router.post("/cargas-viagens-v2/viagens", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const input = req.body || {};
    const cargaIds = [...new Set((Array.isArray(input.cargaIds) ? input.cargaIds : []).map(Number).filter(Number.isInteger))];
    const frota = String(input.tipoPropriedade || "").trim().toUpperCase() === "FROTA";
    const user = auditUser(req.user);
    let reservation;
    if (input.reservaNumero) {
      try {
        reservation = jwt.verify(input.reservaNumero, config.jwtSecret, { audience: "viagem-numero", algorithms: ["HS256"] });
        if (reservation.userId !== user.id || !Number.isSafeInteger(reservation.reservedId) || reservation.reservedId <= 0) throw new Error("Invalid reservation");
      } catch { return res.status(400).json({ error: "O número reservado expirou ou é inválido. Reabra o cadastro da viagem." }); }
    }
    await client.query("BEGIN");
    const available = await client.query(
      `SELECT c.id FROM ${CARGAS()} c LEFT JOIN ${VINCULOS()} vc ON vc.carga_id=c.id WHERE c.id=ANY($1::bigint[]) AND vc.carga_id IS NULL AND c.status <> 'nao_carregada' FOR UPDATE OF c`,
      [cargaIds],
    );
    if (available.rowCount !== cargaIds.length) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Uma ou mais cargas ja foram programadas. Atualize a lista e tente novamente." });
    }
    const sequence = reservation ? null : await client.query(`SELECT nextval(pg_get_serial_sequence('${VIAGENS().replaceAll('"', '')}','id')) AS id`);
    const id = reservation?.reservedId || Number(sequence.rows[0].id);
    const numero = reservation?.numero || tripNumber(id);
    const docs = input.docs || {};
    await client.query(
      `INSERT INTO ${VIAGENS()} (id,numero_viagem,data,placa_veiculo,tipo_propriedade,motorista,km_viagem,numero_motorista,cnh_motorista,antt_veiculo,conta_deposito,chave_pix,valor_motorista,doc_placas,doc_antt,doc_conta_deposito,doc_chave_pix,doc_cnh_motorista,doc_consulta_motorista,doc_comprovante_residencia,doc_numero_motorista,rota_maps_url,observacoes,situacao,criado_por_id,criado_por_login,atualizado_por_id,atualizado_por_login)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,'aguardando_cte',$24,$25,$24,$25)`,
      [id, numero, date(input.data), text(input.placa), text(input.tipoPropriedade), text(input.motorista), number(input.km, null),
        text(input.numeroMotorista), text(input.cnh), text(input.antt), text(input.contaDeposito), text(input.chavePix),
        frota ? 0 : number(input.valorMotorista), Boolean(docs.placas), Boolean(docs.antt), Boolean(docs.contaDeposito),
        Boolean(docs.chavePix), Boolean(docs.cnh), Boolean(docs.consultaMotorista), Boolean(docs.comprovanteResidencia),
        Boolean(docs.numeroMotorista), text(input.rotaMapsUrl), text(input.observacoes), user.id, user.login],
    );
    await saveTripForecasts(client,id,input,user,true);
    for (const cargaId of cargaIds) {
      await client.query(`INSERT INTO ${VINCULOS()} (viagem_id,carga_id) VALUES($1,$2)`, [id, cargaId]);
      await client.query(`UPDATE ${CARGAS()} SET status=CASE
        WHEN status IN ('entregue','cancelado','nao_carregada') THEN status
        WHEN bonificacao OR EXISTS (SELECT 1 FROM ${DOCUMENTOS()} d WHERE d.carga_id=$1
          AND REGEXP_REPLACE(UPPER(d.tipo_documento),'[^A-Z]','','g') IN ('CTE','ORAMENTO','ORCAMENTO'))
        THEN 'em_transito' ELSE 'aguardando_cte' END,
        atualizado_por_id=$2,atualizado_por_login=$3,atualizado_em=NOW() WHERE id=$1`, [cargaId, user.id, user.login]);
    }
    await assignPortal(client,id,input,user.id);
    await syncViagemStatus(client, id);
    await saveOperationAudit(client,req,'viagem',id,null,'create');
    await client.query("COMMIT");
    const saved = await pool.query(`${viagemSelect()} WHERE v.id=$1`, [id]);
    const [item] = await enrichViagensFinancial([mapViagem(saved.rows[0])], req.log);
    res.status(201).json(item);
  } catch (error) { await client.query("ROLLBACK"); next(error); }
  finally { client.release(); }
});

cargasViagensV2Router.put("/cargas-viagens-v2/viagens/:id", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const input = req.body || {};
    const viagemId = Number(req.params.id);
    const cargaIds = [...new Set((Array.isArray(input.cargaIds) ? input.cargaIds : []).map(Number).filter(Number.isInteger))];
    const frota = String(input.tipoPropriedade || "").trim().toUpperCase() === "FROTA";
    const user = auditUser(req.user);
    const docs = input.docs || {};
    await client.query("BEGIN");
    const auditBefore=await operationSnapshot(client,'viagem',req.params.id,true);
    const current = await client.query(`SELECT id,motorista_usuario_id,motorista,placa_veiculo,tipo_propriedade FROM ${VIAGENS()} WHERE id=$1 FOR UPDATE`, [viagemId]);
    if (!current.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Viagem nao encontrada." });
    }
    await assignPortal(client,viagemId,input,user.id,current.rows[0]);
    await saveTripForecasts(client,viagemId,input,user);
    const allowed = await client.query(
      `SELECT c.id FROM ${CARGAS()} c
       LEFT JOIN ${VINCULOS()} vc ON vc.carga_id=c.id
       WHERE c.id=ANY($1::bigint[]) AND (vc.viagem_id IS NULL OR vc.viagem_id=$2) AND c.status <> 'nao_carregada'
       FOR UPDATE OF c`,
      [cargaIds, viagemId],
    );
    if (allowed.rowCount !== cargaIds.length) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Uma ou mais cargas pertencem a outra viagem. Atualize a lista e tente novamente." });
    }
    const previous = await client.query(`SELECT carga_id FROM ${VINCULOS()} WHERE viagem_id=$1`, [viagemId]);
    const previousIds = previous.rows.map((row) => Number(row.carga_id));
    const removedIds = previousIds.filter((id) => !cargaIds.includes(id));
    await client.query(
      `UPDATE ${VIAGENS()} SET documento_erp=CASE WHEN
       REGEXP_REPLACE(UPPER(COALESCE(placa_veiculo,'')),'[^A-Z0-9]','','g') IS DISTINCT FROM REGEXP_REPLACE(UPPER(COALESCE($3,'')),'[^A-Z0-9]','','g')
       OR tipo_propriedade IS DISTINCT FROM $4 THEN NULL ELSE documento_erp END,
       data=$2,placa_veiculo=$3,tipo_propriedade=$4,motorista=$5,
       km_viagem=$6,numero_motorista=$7,cnh_motorista=$8,antt_veiculo=$9,conta_deposito=$10,chave_pix=$11,
       valor_motorista=$12,doc_placas=$13,doc_antt=$14,doc_conta_deposito=$15,doc_chave_pix=$16,
       doc_cnh_motorista=$17,doc_consulta_motorista=$18,doc_comprovante_residencia=$19,doc_numero_motorista=$20,
       rota_maps_url=$21,observacoes=$22,atualizado_por_id=$23,atualizado_por_login=$24,atualizado_em=NOW()
       WHERE id=$1`,
      [viagemId, date(input.data), text(input.placa), text(input.tipoPropriedade), text(input.motorista),
        number(input.km, null), text(input.numeroMotorista), text(input.cnh), text(input.antt), text(input.contaDeposito),
        text(input.chavePix), frota ? 0 : number(input.valorMotorista), Boolean(docs.placas), Boolean(docs.antt),
        Boolean(docs.contaDeposito), Boolean(docs.chavePix), Boolean(docs.cnh), Boolean(docs.consultaMotorista),
        Boolean(docs.comprovanteResidencia), Boolean(docs.numeroMotorista), text(input.rotaMapsUrl),
        text(input.observacoes), user.id, user.login],
    );
    await client.query(`DELETE FROM ${VINCULOS()} WHERE viagem_id=$1`, [viagemId]);
    for (const cargaId of cargaIds) {
      await client.query(`INSERT INTO ${VINCULOS()} (viagem_id,carga_id) VALUES($1,$2)`, [viagemId, cargaId]);
      await client.query(
        `UPDATE ${CARGAS()} SET status=CASE WHEN status IN ('entregue','cancelado','nao_carregada') THEN status WHEN bonificacao OR EXISTS (
          SELECT 1 FROM ${DOCUMENTOS()} d WHERE d.carga_id=$1 AND REGEXP_REPLACE(UPPER(d.tipo_documento),'[^A-Z]','','g') IN ('CTE','ORAMENTO','ORCAMENTO')
        ) THEN 'em_transito' ELSE 'aguardando_cte' END,atualizado_por_id=$2,atualizado_por_login=$3,atualizado_em=NOW() WHERE id=$1`,
        [cargaId, user.id, user.login],
      );
    }
    if (removedIds.length) {
      await client.query(
        `UPDATE ${CARGAS()} SET status=CASE WHEN status IN ('entregue','cancelado','nao_carregada') THEN status ELSE 'aguardando_viagem' END,atualizado_por_id=$2,atualizado_por_login=$3,atualizado_em=NOW()
         WHERE id=ANY($1::bigint[])`,
        [removedIds, user.id, user.login],
      );
    }
    await syncViagemStatus(client, viagemId);
    await saveOperationAudit(client,req,'viagem',req.params.id,auditBefore,'edit');
    await client.query("COMMIT");
    const saved = await pool.query(`${viagemSelect()} WHERE v.id=$1`, [viagemId]);
    const [item] = await enrichViagensFinancial([mapViagem(saved.rows[0])], req.log);
    res.json(item);
  } catch (error) { await client.query("ROLLBACK"); next(error); }
  finally { client.release(); }
});

cargasViagensV2Router.delete("/cargas-viagens-v2/viagens/:id", async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const auditBefore=await operationSnapshot(client,'viagem',req.params.id,true);
    const current = await client.query(`SELECT id,motorista_usuario_id,motorista,placa_veiculo,tipo_propriedade FROM ${VIAGENS()} WHERE id=$1 FOR UPDATE`, [req.params.id]);
    if (!current.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Viagem nao encontrada." });
    }
    const links = await client.query(`SELECT carga_id FROM ${VINCULOS()} WHERE viagem_id=$1`, [req.params.id]);
    await client.query(`DELETE FROM ${VIAGENS()} WHERE id=$1`, [req.params.id]);
    const cargaIds = links.rows.map((row) => Number(row.carga_id));
    if (cargaIds.length) {
      await client.query(
        `UPDATE ${CARGAS()} SET status=CASE WHEN status IN ('entregue','cancelado','nao_carregada') THEN status ELSE 'aguardando_viagem' END,atualizado_por_id=$2,atualizado_por_login=$3,atualizado_em=NOW() WHERE id=ANY($1::bigint[])`,
        [cargaIds, auditUser(req.user).id, auditUser(req.user).login],
      );
    }
    await saveOperationAudit(client,req,'viagem',req.params.id,auditBefore,'delete');
    await client.query("COMMIT");
    res.status(204).end();
  } catch (error) { await client.query("ROLLBACK"); next(error); }
  finally { client.release(); }
});

cargasViagensV2Router.put("/cargas-viagens-v2/cargas/:id/documentos", async (req, res, next) => {
  if (req.body?.bonificacao !== undefined && typeof req.body.bonificacao !== 'boolean') return res.status(400).json({error:'Informe uma opção válida de bonificação.'});
  if (!Array.isArray(req.body?.documentos) || req.body.documentos.some(doc => !doc || typeof doc !== "object" || Array.isArray(doc))) {
    return res.status(400).json({ error: "Informe uma lista válida de documentos. Nenhum vínculo foi alterado." });
  }
  let client;
  let committed = false;
  try {
    client = await pool.connect();
    const documentos = Array.isArray(req.body?.documentos) ? req.body.documentos : [];
    const user = auditUser(req.user);
    await client.query("BEGIN");
    const auditBefore=await operationSnapshot(client,'carga',req.params.id,true);
    const carga = await client.query(`SELECT id,status,bonificacao FROM ${CARGAS()} WHERE id=$1 FOR UPDATE`, [req.params.id]);
    if (!carga.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Carga nao encontrada." }); }
    if (carga.rows[0].status === 'nao_carregada') { await client.query('ROLLBACK'); return res.status(409).json({error:'Reabra a carga antes de vincular documentos.'}); }
    const bonificacao = req.body.bonificacao ?? carga.rows[0].bonificacao ?? false;
    if (bonificacao && documentos.some(isCte)) {
      await client.query('ROLLBACK');
      return res.status(409).json({error:'Frete bonificado não pode ter CT-e ou orçamento vinculado. Desmarque a bonificação ou remova esses vínculos antes de salvar.'});
    }
    await client.query(`DELETE FROM ${DOCUMENTOS()} WHERE carga_id=$1`, [req.params.id]);
    for (const documento of documentos) {
      await client.query(
        `INSERT INTO ${DOCUMENTOS()} (carga_id,tipo_documento,numero_documento,chave_documento,link_documento,observacoes,criado_por_id,criado_por_login,atualizado_por_id,atualizado_por_login,empresa_documento,serie_documento)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$7,$8,$9,$10)`,
        [req.params.id, text(documento.tipo || documento.tipoDocumento, "CT-e"), text(documento.numero || documento.numeroDocumento),
          text(documento.chave || documento.chaveDocumento), text(documento.link || documento.linkDocumento),
          text(documento.observacoes), user.id, user.login, text(documento.empresa), text(documento.serie)],
      );
    }
    const hasCte = documentos.some((documento) => {
      return isCte(documento) && Boolean(text(documento.numero || documento.numeroDocumento || documento.chave || documento.chaveDocumento));
    });
    const trip = await client.query(`SELECT viagem_id FROM ${VINCULOS()} WHERE carga_id=$1`, [req.params.id]);
    const nextStatus = ["entregue", "cancelado", "nao_carregada"].includes(carga.rows[0].status)
      ? carga.rows[0].status
      : !trip.rows[0] ? "aguardando_viagem" : hasCte || bonificacao ? "em_transito" : "aguardando_cte";
    await client.query(`UPDATE ${CARGAS()} SET status=$2,atualizado_por_id=$3,atualizado_por_login=$4,bonificacao=$5,atualizado_em=NOW() WHERE id=$1`,
      [req.params.id, nextStatus, user.id, user.login, bonificacao]);
    if (trip.rows[0]) await syncViagemStatus(client, trip.rows[0].viagem_id);
    const saved = await client.query(`${cargaSelect()} WHERE c.id=$1`, [req.params.id]);
    const mapped = mapCarga(saved.rows[0]);
    await saveOperationAudit(client,req,'carga',req.params.id,auditBefore,'document');
    await client.query("COMMIT");
    committed = true;
    client.release();
    client = null;
    const [item] = await enrichCargasFinancial([mapped], req.log);
    res.json(item);
  } catch (error) {
    if (client && !committed) await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally { client?.release(); }
});
