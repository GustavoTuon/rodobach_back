import { Router } from "express";
import { getRentabilidadeClientes } from "../services/rentabilidadeClientesService.js";
import { clientPool } from "../db/clientPool.js";

export const precoCargaErpV2Router = Router();

const CACHE_MS = 10 * 60 * 1000;
const cache = new Map();

function num(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function round(value, decimals = 2) {
  const factor = 10 ** decimals;
  return Math.round((num(value) + Number.EPSILON) * factor) / factor;
}

function normalize(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toUpperCase();
}

function routePart(value) {
  const normalized = normalize(value);
  const match = normalized.match(/^(.*)\/([A-Z]{2})$/);
  return match ? { cidade: match[1].trim(), uf: match[2] } : { cidade: normalized, uf: "" };
}

function average(rows, selector) {
  if (!rows.length) return 0;
  return rows.reduce((sum, row) => sum + num(selector(row)), 0) / rows.length;
}

export function quotationPeriod(months, inicio, fim) {
  if (inicio || fim) {
    const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
    if (!valid(inicio) || !valid(fim) || inicio > fim) {
      const error = new Error('Informe data inicial e final válidas, em ordem cronológica.');
      error.status = 400;
      throw error;
    }
    return { startDate: inicio, endDate: fim, months: null };
  }
  const amount = Math.min(36, Math.max(3, Number.parseInt(months, 10) || 24));
  const endDate = new Date().toISOString().slice(0, 10);
  const start = new Date(`${endDate}T12:00:00`);
  start.setMonth(start.getMonth() - amount);
  return { startDate: start.toISOString().slice(0, 10), endDate, months: amount };
}

const QUOTE_COLUMNS = { motorista: 'motorista', data: 'data', origem: 'origem', destino: 'destino', clienteInicial: 'cliente_inicial', clienteFinal: 'cliente_final', material: 'material', peso: 'peso', placa: 'placa', km: 'km', valor: 'valor', valorMotorista: 'valor_motorista', valorTonelada: 'valor_tonelada', ufOrigem: 'uf_origem', ufDestino: 'uf_destino' };
const NUMERIC_QUOTE_FIELDS = new Set(['peso', 'km', 'valor', 'valorMotorista', 'valorTonelada']);
const ENRICHED_QUOTE_FIELDS = new Set(['clienteInicial', 'clienteFinal', 'km', 'valorTonelada', 'motorista']);
const quoteValueSql = field => NUMERIC_QUOTE_FIELDS.has(field) ? `COALESCE(ROUND(${QUOTE_COLUMNS[field]}::numeric, 2)::text, '')` : `COALESCE(${QUOTE_COLUMNS[field]}::text, '')`;

export function quotationPaging(input = {}) {
  const page = Math.max(1, Math.min(100000, Number.parseInt(input.page, 10) || 1));
  const pageSize = Math.max(10, Math.min(100, Number.parseInt(input.pageSize, 10) || 25));
  const sort = Object.hasOwn(QUOTE_COLUMNS, input.sort?.field) ? input.sort.field : 'data';
  const direction = input.sort?.direction === 'asc' ? 'ASC' : 'DESC';
  const filters = Object.fromEntries(Object.keys(QUOTE_COLUMNS)
    .filter(key => Array.isArray(input.filters?.[key]) || (typeof input.filters?.[key] === 'string' && input.filters[key].trim()))
    .map(key => [key, Array.isArray(input.filters[key]) ? [...new Set(input.filters[key].filter(value => typeof value === 'string'))] : input.filters[key].trim().slice(0, 120)]));
  return { page, pageSize, sort, direction, filters };
}

async function getQuotationHistory({ startDate, endDate, ufOrigem, ufDestino, municipioOrigem, municipioDestino, placa, material, vendedor, paging, optionsField, optionsSearch = "", optionsPage = 1, summaryOnly = false }) {
  const values = [startDate, endDate, ufOrigem, ufDestino, placa, material, vendedor, municipioOrigem, municipioDestino];
  const baseConditions = [];
  const conditions = Object.entries(paging.filters).filter(([field, value]) => Array.isArray(value) || (field !== 'ufOrigem' && field !== 'ufDestino')).map(([field, value]) => {
    let condition;
    if (Array.isArray(value)) {
      values.push(value);
      condition = `${quoteValueSql(field)} = ANY($${values.length}::text[])`;
    } else {
      values.push(`%${normalize(value).replace(/[\\%_]/g, char => '\\' + char)}%`);
      condition = `TRANSLATE(UPPER(COALESCE(${QUOTE_COLUMNS[field]}::text,'')), 'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ', 'AAAAAEEEEIIIIOOOOOUUUUC') LIKE $${values.length}`;
    }
    if (ENRICHED_QUOTE_FIELDS.has(field)) return condition;
    baseConditions.push(condition);
    return null;
  }).filter(Boolean);
  if (optionsField && optionsSearch) {
    values.push('%' + normalize(optionsSearch).replace(/[\\%_]/g, char => '\\' + char) + '%');
    (ENRICHED_QUOTE_FIELDS.has(optionsField) ? conditions : baseConditions).push(`TRANSLATE(UPPER(${quoteValueSql(optionsField)}), 'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ', 'AAAAAEEEEIIIIOOOOOUUUUC') LIKE $${values.length}`);
  }
  if (!summaryOnly) values.push(optionsField ? 201 : paging.pageSize + 1, optionsField ? (optionsPage - 1) * 200 : (paging.page - 1) * paging.pageSize);
  const limit = `$${values.length - 1}`, offset = `$${values.length}`;
  // Apply route/material filters and pagination before the expensive per-row lookups.
  const earlyPage = !summaryOnly && !optionsField && !conditions.length && !vendedor && !ENRICHED_QUOTE_FIELDS.has(paging.sort);
  const baseOptions = (summaryOnly || optionsField) && !ENRICHED_QUOTE_FIELDS.has(optionsField) && !conditions.length && !vendedor;
  const needsField = field => (!summaryOnly && !optionsField) || optionsField === field || Object.hasOwn(paging.filters, field);
  const { rows } = await clientPool.query(`
    WITH base AS (
      SELECT
        ('cte:' || con.empresacon || ':' || con.seriecon || ':' || con.codigocon) AS id,
        con.dataemissaocon::date AS data,
        COALESCE(con.expedidorcon, con.clientecon) AS cliente_inicial_codigo,
        COALESCE(con.recebedorcon, con.destinatariocon) AS cliente_final_codigo,
        COALESCE(con.viagemcon, con.numeroviagemcon, con.cargacontroleviagemcon) AS viagem,
        COALESCE(NULLIF(TRIM(con.veiculocon::text), ''), '') AS placa,
        CONCAT_WS('/', origem.nomecid, TRIM(origem_uf.abreviaturaest)) AS origem,
        TRIM(origem_uf.abreviaturaest) AS uf_origem,
        TRIM(destino_uf.abreviaturaest) AS uf_destino,
        CONCAT_WS('/', destino.nomecid, TRIM(destino_uf.abreviaturaest)) AS destino,
        COALESCE(NULLIF(TRIM(natureza.nomenat), ''), NULLIF(con.tipocargacon::text, ''), 'Nao informado') AS material,
        COALESCE(con.pesocon, 0)::numeric AS peso,
        COALESCE(NULLIF(con.viagemvalorfretemotoristacon, 0), NULLIF(con.viagemvalorfretepesomotoristacon, 0), 0)::numeric AS valor_motorista,
        con.representantecon, con.motoristacon,
        COALESCE(NULLIF(con.totalcon, 0), NULLIF(con.valorfretecon, 0), 0)::numeric AS valor,
        con.empresacon
      FROM logistica.conhecimentos con
      JOIN localidades.cidades origem ON origem.codigocid=con.cidadecoletacon
      JOIN localidades.estados origem_uf ON origem_uf.codigoest=origem.estadocid
      JOIN localidades.cidades destino ON destino.codigocid=con.cidadeentregacon
      JOIN localidades.estados destino_uf ON destino_uf.codigoest=destino.estadocid
      LEFT JOIN LATERAL (
        SELECT n.nomenat
        FROM logistica.naturezascargas n
        WHERE n.codigonat=con.naturezacargacon
        ORDER BY (n.empresanat=con.empresacon) DESC, (n.empresanat=1) DESC, n.empresanat
        LIMIT 1
      ) natureza ON true
      WHERE con.dataemissaocon::date BETWEEN $1::date AND $2::date
        AND (con.statuscon = 2 OR UPPER(TRIM(con.seriecon)) IN ('O', 'OC') OR NULLIF(TRIM(con.chaveorcamentocon), '') IS NOT NULL)
        AND ($3::text='' OR UPPER(TRIM(origem_uf.abreviaturaest))=$3)
        AND ($4::text='' OR UPPER(TRIM(destino_uf.abreviaturaest))=$4)
        AND COALESCE(NULLIF(con.totalcon, 0), NULLIF(con.valorfretecon, 0), 0) > 1
        AND ($5::text='' OR REGEXP_REPLACE(UPPER(COALESCE(con.veiculocon::text, '')), '[^A-Z0-9]', '', 'g') ILIKE '%' || $5 || '%')
        AND ($6::text='' OR CONCAT_WS(' ', natureza.nomenat, con.naturezacargacon, con.tipocargacon, con.observacaonfcon) ILIKE '%' || $6 || '%')
        AND ($8::text='' OR TRANSLATE(UPPER(origem.nomecid), 'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ', 'AAAAAEEEEIIIIOOOOOUUUUC') ILIKE '%' || $8 || '%')
        AND ($9::text='' OR TRANSLATE(UPPER(destino.nomecid), 'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇ', 'AAAAAEEEEIIIIOOOOOUUUUC') ILIKE '%' || $9 || '%')
    ), page_base AS (
      SELECT * FROM base ${baseConditions.length ? `WHERE ${baseConditions.join(' AND ')} ` : ''}${earlyPage ? `ORDER BY ${QUOTE_COLUMNS[paging.sort]} ${paging.direction}, id ${paging.direction} LIMIT ${limit} OFFSET ${offset}` : ''}
    ), enriched AS (
      SELECT
        b.id, b.data, COALESCE(motorista.nomemot, '') AS motorista,
        b.placa, b.origem, b.destino, b.uf_origem, b.uf_destino, b.material, b.peso, b.valor_motorista,
        COALESCE(NULLIF(cliente_inicial.fantasiacli, ''), NULLIF(cliente_inicial.nomecli, ''), 'Nao informado') AS cliente_inicial,
        COALESCE(NULLIF(cliente_final.fantasiacli, ''), NULLIF(cliente_final.nomecli, ''), 'Nao informado') AS cliente_final,
        COALESCE(NULLIF(TRIM(comercial.nome), ''), NULLIF(TRIM(b.representantecon::text), ''), 'Nao informado') AS vendedor,
        b.valor,
        CASE WHEN b.peso > 0 THEN b.valor * 1000 / b.peso ELSE NULL END AS valor_tonelada,
        COALESCE(viagem.km, 0)::numeric AS km
      FROM page_base b
      LEFT JOIN LATERAL (
        SELECT m.nomemot FROM frotas.motoristas m WHERE m.codigomot=b.motoristacon
        ORDER BY (m.empresamot=b.empresacon) DESC, m.ativomot DESC NULLS LAST, m.empresamot LIMIT 1
      ) motorista ON ${needsField('motorista')}
      LEFT JOIN LATERAL (SELECT nomecli, fantasiacli FROM gerais.clientes WHERE codigocli=b.cliente_inicial_codigo ORDER BY (empresacli=b.empresacon) DESC LIMIT 1) cliente_inicial ON ${needsField('clienteInicial')}
      LEFT JOIN LATERAL (SELECT nomecli, fantasiacli FROM gerais.clientes WHERE codigocli=b.cliente_final_codigo ORDER BY (empresacli=b.empresacon) DESC LIMIT 1) cliente_final ON ${needsField('clienteFinal')}
      LEFT JOIN LATERAL (
        SELECT COALESCE(NULLIF(TRIM(p.nomepes), ''), NULLIF(TRIM(p.fantasiapes), ''), r.codigorep::text) AS nome
        FROM logistica.representantes r LEFT JOIN gerais.pessoas p ON p.codigorepresentantepes=r.codigorep
        WHERE r.codigorep=b.representantecon LIMIT 1
      ) comercial ON ${(!summaryOnly && !optionsField) || Boolean(vendedor)}
      LEFT JOIN LATERAL (
        SELECT COALESCE(NULLIF(cvg.kmdiferencacvg, 0), NULLIF(COALESCE(cvg.kmchegadacvg, 0)-COALESCE(cvg.kmsaidacvg, 0), 0), 0)::numeric AS km
        FROM logistica.controleviagens cvg WHERE cvg.codigocvg=b.viagem LIMIT 1
      ) viagem ON ${needsField('km')}
      WHERE ($7::text='' OR COALESCE(comercial.nome, '') ILIKE '%' || $7 || '%')
    )
    SELECT ${summaryOnly ? 'COUNT(*)::integer AS quantidade, COALESCE(SUM(valor), 0) AS total' : optionsField ? `DISTINCT ${quoteValueSql(optionsField)} AS value` : '*'} FROM ${baseOptions ? 'page_base' : 'enriched'} ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
    ${summaryOnly ? '' : `ORDER BY ${optionsField ? 'value ASC' : `${QUOTE_COLUMNS[paging.sort]} ${paging.direction}, id ${paging.direction}`} LIMIT ${limit} OFFSET ${earlyPage ? '0' : offset}`}
  `, values);
  return rows;
}

async function getErpRouteHistory(input) {
  const origem = normalize(input.origem);
  const destino = normalize(input.destino);
  const ufOrigem = normalize(input.ufOrigem).slice(0, 2);
  const ufDestino = normalize(input.ufDestino).slice(0, 2);
  const key = `${origem}/${ufOrigem}:${destino}/${ufDestino}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.rows;

  const endDate = new Date().toISOString().slice(0, 10);
  const start = new Date(`${endDate}T12:00:00`);
  start.setFullYear(start.getFullYear() - 2);
  const result = await getRentabilidadeClientes({
    startDate: start.toISOString().slice(0, 10),
    endDate,
    origem: input.origem,
    destino: input.destino,
  });
  const rows = result.clientes.flatMap((client) => client.viagens).filter((viagem) => {
    const from = routePart(viagem.origem);
    const to = routePart(viagem.destino);
    return from.cidade === origem && from.uf === ufOrigem && to.cidade === destino && to.uf === ufDestino;
  });
  cache.set(key, { at: Date.now(), rows });
  return rows;
}

// Consulta somente dados fiscais e operacionais do ERP. A carga comercial atual
// serve apenas como entrada da rota e do valor que o usuario deseja comparar.
precoCargaErpV2Router.post("/cargas-viagens-v2/gestao/preco", async (req, res, next) => {
  try {
    const input = req.body || {};
    if (!normalize(input.origem) || !normalize(input.destino) || !normalize(input.ufOrigem) || !normalize(input.ufDestino)) {
      return res.status(400).json({ error: "Informe origem e destino para consultar o ERP." });
    }
    const rows = await getErpRouteHistory(input);
    const withCost = rows.filter((row) => num(row.custo) > 0);
    const receitaMedia = average(rows, (row) => row.receita);
    const custoMedio = average(withCost, (row) => row.custo);
    const margemAlvo = 15;
    const recomendadoPorCusto = custoMedio > 0 ? custoMedio / (1 - margemAlvo / 100) : 0;
    const precoSugerido = Math.max(receitaMedia, recomendadoPorCusto);
    const valorInformado = Math.max(0, num(input.valorCliente));
    const lucroEstimado = valorInformado - custoMedio;
    const margemEstimada = valorInformado > 0 && custoMedio > 0 ? (lucroEstimado / valorInformado) * 100 : 0;
    const samples = rows.length;
    const coverage = samples > 0 ? withCost.length / samples : 0;
    const baseScore = samples >= 8 ? 55 : samples >= 4 ? 42 : samples >= 2 ? 28 : samples ? 14 : 0;
    const confidenceScore = Math.round(Math.min(100, baseScore + coverage * 45));
    const confianca = confidenceScore >= 75 ? "alta" : confidenceScore >= 45 ? "media" : "baixa";
    const values = rows.map((row) => num(row.receita)).filter((value) => value > 0);
    const lastDate = rows.map((row) => row.data).filter(Boolean).sort().at(-1) || null;
    const componentAverage = (key) => average(withCost, (row) => row.custos?.[key]);

    res.json({
      fonte: "ERP: CT-es, viagens, abastecimentos, despesas, pedagios, diarias, motorista e manutencao vinculada.",
      suficienteParaCusto: withCost.length > 0,
      custoEstimado: round(custoMedio),
      precoMinimo: round(custoMedio),
      precoSugerido: round(precoSugerido),
      lucroEstimado: round(lucroEstimado),
      margemEstimada: round(margemEstimada),
      margemAlvo,
      confianca,
      confiancaPontos: confidenceScore,
      historico: {
        quantidade: samples,
        comCusto: withCost.length,
        media: round(receitaMedia),
        menor: round(values.length ? Math.min(...values) : 0),
        maior: round(values.length ? Math.max(...values) : 0),
        ultimaData: lastDate,
        exata: true,
      },
      composicao: {
        motorista: round(componentAverage("motorista")),
        abastecimentos: round(componentAverage("abastecimentos")),
        despesas: round(componentAverage("despesas")),
        pedagio: round(componentAverage("pedagio")),
        diarias: round(componentAverage("diarias")),
        manutencao: round(componentAverage("manutencao")),
        outros: round(componentAverage("outros")),
      },
    });
  } catch (error) { next(error); }
});

// Consulta comercial para referencia de cotacao. Nao expoe custos, margens,
// motoristas ou nomes de outros clientes; retorna apenas o historico de fretes.
precoCargaErpV2Router.post("/cargas-viagens-v2/gestao/cotacao", async (req, res, next) => {
  try {
    const input = { ...(req.body || {}), filters: { ...(req.body?.filters || {}) } };
    const optionsField = input.optionsField;
    if (optionsField && !Object.hasOwn(QUOTE_COLUMNS, optionsField)) return res.status(400).json({ error: "Coluna inválida." });
    if (optionsField) delete input.filters[optionsField];
    const optionsSearch = String(input.optionsSearch || "").trim().slice(0, 120);
    const optionsPage = Math.max(1, Math.min(10000, Number.parseInt(input.optionsPage, 10) || 1));
    const ufOrigem = normalize(Array.isArray(input.filters?.ufOrigem) ? input.ufOrigem : input.filters?.ufOrigem ?? input.ufOrigem).slice(0, 2);
    const ufDestino = normalize(Array.isArray(input.filters?.ufDestino) ? input.ufDestino : input.filters?.ufDestino ?? input.ufDestino).slice(0, 2);
    const placa = normalize(input.placa).replace(/[^A-Z0-9]/g, "");
    const material = normalize(input.material);
    const vendedor = normalize(input.vendedor);
    const municipioOrigem = normalize(input.municipioOrigem);
    const municipioDestino = normalize(input.municipioDestino);
    if ((ufOrigem && !/^[A-Z]{2}$/.test(ufOrigem)) || (ufDestino && !/^[A-Z]{2}$/.test(ufDestino))) {
      return res.status(400).json({ error: "Informe UFs válidas." });
    }
    let period;
    try { period = quotationPeriod(input.meses, input.inicio, input.fim); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    const paging = quotationPaging(input);
    const key = JSON.stringify([paging, optionsField, optionsSearch, optionsPage]) + `cotacao:${ufOrigem}:${municipioOrigem}:${ufDestino}:${municipioDestino}:${placa}:${material}:${vendedor}:${period.startDate}:${period.endDate}:${input.includeSummary === true}`;
    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_MS) return res.json(cached.data);

    const fetched = await getQuotationHistory({
      startDate: period.startDate, endDate: period.endDate,
      ufOrigem, ufDestino, municipioOrigem, municipioDestino, placa, material, vendedor, paging, optionsField, optionsSearch, optionsPage,
    });
    if (optionsField) {
      const data = { options: fetched.slice(0, 200).map(row => row.value), hasMore: fetched.length > 200 };
      if (cache.size > 300) cache.delete(cache.keys().next().value);
      cache.set(key, { at: Date.now(), data });
      return res.json(data);
    }
    let totalFiltrado;
    if (input.includeSummary === true) {
      const summaryKey = JSON.stringify(['summary', paging.filters, ufOrigem, ufDestino, municipioOrigem, municipioDestino, placa, material, vendedor, period.startDate, period.endDate]);
      const saved = cache.get(summaryKey);
      if (saved && Date.now() - saved.at < CACHE_MS) totalFiltrado = saved.data;
      else {
        const [summary] = await getQuotationHistory({ startDate: period.startDate, endDate: period.endDate, ufOrigem, ufDestino, municipioOrigem, municipioDestino, placa, material, vendedor, paging, summaryOnly: true });
        totalFiltrado = { quantidade: num(summary?.quantidade), total: round(summary?.total) };
        if (cache.size >= 200) cache.delete(cache.keys().next().value);
        cache.set(summaryKey, { at: Date.now(), data: totalFiltrado });
      }
    }
    const rows = fetched.slice(0, paging.pageSize);
    const data = {
      filtros: { ufOrigem, ufDestino, municipioOrigem, municipioDestino, placa, material, vendedor, meses: period.months },
      periodo: { inicio: period.startDate, fim: period.endDate },
      page: paging.page, pageSize: paging.pageSize, hasMore: fetched.length > paging.pageSize,
      totalFiltrado,
      resumo: {
        quantidade: rows.length,
        media: round(average(rows, row => num(row.valor))),
        menor: rows.length ? Math.min(...rows.map(row => num(row.valor))) : 0,
        maior: rows.length ? Math.max(...rows.map(row => num(row.valor))) : 0,
        ultimaData: rows[0]?.data || null,
      },
      fretes: rows.map((row) => ({
        id: row.id,
        motorista: row.motorista,
        data: row.data,
        origem: row.origem,
        destino: row.destino,
        placa: row.placa,
        material: row.material,
        vendedor: row.vendedor,
        km: round(row.km),
        clienteInicial: row.cliente_inicial,
        clienteFinal: row.cliente_final,
        peso: round(row.peso),
        valorMotorista: round(row.valor_motorista),
        valor: round(row.valor),
        valorTonelada: num(row.peso) > 0 ? round(num(row.valor) * 1000 / num(row.peso)) : null,
      })),
      aviso: "Valores historicos para referencia comercial. A cotacao final deve considerar peso, material, pedagios e condicoes atuais.",
    };
    if (cache.size >= 200) cache.delete(cache.keys().next().value);
    cache.set(key, { at: Date.now(), data });
    res.json(data);
  } catch (error) { next(error); }
});
