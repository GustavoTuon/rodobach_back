import { Router } from "express";
import { pool } from "../db/pool.js";
import { clientPool } from "../db/clientPool.js";
import { tableName } from "../config.js";
import { calcularSituacaoViagem, mapViagem, viagemParams } from "../mappers.js";

export const viagensRouter = Router();

const viagemColumns = `
  numero_viagem, placa_veiculo, situacao, data, cidade_origem, uf_origem,
  cidade_destino, uf_destino, cliente, cliente_final, valor_cliente, km_viagem,
  material, peso_kg, motorista, valor_motorista, vendedor, tomador_servico,
  condicao_pagamento, numero_motorista, cnh_motorista, antt_veiculo,
  conta_deposito, chave_pix, doc_placas, doc_antt, doc_conta_deposito,
  doc_chave_pix, doc_cnh_motorista, doc_consulta_motorista, doc_comprovante_residencia,
  doc_numero_motorista, rota_maps_url, observacoes
`;

const insertPlaceholders = Array.from(
  { length: 34 },
  (_, index) => `$${index + 1}`,
).join(", ");
const updateAssignments = viagemColumns
  .split(",")
  .map((column, index) => `${column.trim()} = $${index + 1}`)
  .join(", ");
const viagemParamCount = viagemColumns.split(",").length;
const AUDIT_TABLE = () => tableName("cadastro_cotacao_frete_auditoria");
const APPROVAL_STATUSES = new Set([
  "rascunho",
  "aguardando_aprovacao",
  "aprovada",
  "correcao_solicitada",
  "reprovada",
  "cancelada",
]);
const COMMERCIAL_FIELDS = [
  "cliente",
  "cliente_final",
  "cidade_origem",
  "uf_origem",
  "cidade_destino",
  "uf_destino",
  "valor_cliente",
  "valor_motorista",
  "material",
  "peso_kg",
  "vendedor",
  "tomador_servico",
  "condicao_pagamento",
  "km_viagem",
];
const SELLER_BY_LOGIN = {
  maicon: "MAICON STEINBACH",
  mauricio: "MAURICIO STEINBACK",
};
const COMMERCIAL_NUMERIC_FIELDS = new Set([
  "valor_cliente",
  "valor_motorista",
  "peso_kg",
  "km_viagem",
]);
const canApprove = (user) =>
  Boolean(user?.admin || user?.permissions?.["aprovar-viagens"]);

async function auditViagem(
  client,
  viagemId,
  action,
  before,
  after,
  user,
  reason = null,
) {
  const audit = userAudit(user);
  await client.query(
    `INSERT INTO ${AUDIT_TABLE()} (cotacao_id,acao,status_anterior,status_novo,dados_anteriores,dados_novos,motivo,usuario_id,usuario_login) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      viagemId,
      action,
      before?.status_aprovacao || null,
      after?.status_aprovacao || null,
      before || null,
      after || null,
      reason,
      audit.id,
      audit.login,
    ],
  );
}

async function getViagemById(client, id) {
  const { rows } = await client.query(
    `
    SELECT *
    FROM ${tableName("cadastro_cotacao_frete")}
    WHERE id = $1
  `,
    [id],
  );

  if (!rows.length) return null;

  const { rows: rotas } = await client.query(
    `
    SELECT *
    FROM ${tableName("cadastro_cotacao_frete_rotas")}
    WHERE cotacao_id = $1
    ORDER BY ordem, id
  `,
    [id],
  );

  const { rows: documentos } = await client.query(
    `
    SELECT *
    FROM ${tableName("cadastro_cotacao_frete_documentos")}
    WHERE cotacao_id = $1
    ORDER BY id
  `,
    [id],
  );

  return mapViagem(rows[0], rotas, documentos);
}

async function syncSituacaoAfterDocuments(client, viagemId, input = {}) {
  const viagem = await getViagemById(client, viagemId);
  if (!viagem) return null;
  const situacao = calcularSituacaoViagem({
    ...viagem,
    vehicleOwnershipType:
      input.vehicleOwnershipType ||
      input.ownershipType ||
      input.tipoPropriedade,
  });
  if (situacao !== viagem.situacao) {
    await client.query(
      `UPDATE ${tableName("cadastro_cotacao_frete")} SET situacao=$2, atualizado_em=CURRENT_TIMESTAMP WHERE id=$1`,
      [viagemId, situacao],
    );
  }
  return situacao;
}

async function replaceParadas(client, viagemId, paradas = []) {
  await client.query(
    `DELETE FROM ${tableName("cadastro_cotacao_frete_rotas")} WHERE cotacao_id = $1`,
    [viagemId],
  );

  for (const [index, parada] of paradas.entries()) {
    await client.query(
      `
      INSERT INTO ${tableName("cadastro_cotacao_frete_rotas")} (
        cotacao_id, ordem, tipo_parada, cidade, uf, cliente, endereco, numero_nota_fiscal, observacoes
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    `,
      [
        viagemId,
        Number(parada.ordem || index + 1),
        parada.tipo || "entrega",
        parada.cidade || null,
        (parada.uf || "").slice(0, 2).toUpperCase() || null,
        parada.cliente || null,
        parada.endereco || null,
        parada.nf || null,
        parada.obs || null,
      ],
    );
  }
}

function userAudit(user = {}) {
  return {
    id: Number.isFinite(Number(user.id)) ? Number(user.id) : null,
    login: user.login || user.email || null,
  };
}

function normalizeDocumentoFinanceiro(documento = {}) {
  return {
    id: Number(documento.id) || null,
    tipo:
      String(documento.tipo || documento.tipoDocumento || "CT-e").trim() ||
      "CT-e",
    numero: String(documento.numero || documento.numeroDocumento || "").trim(),
    chave: String(documento.chave || documento.chaveDocumento || "").trim(),
    link: String(documento.link || documento.linkDocumento || "").trim(),
    observacoes: String(documento.observacoes || documento.obs || "").trim(),
  };
}

async function replaceDocumentosFinanceiros(
  client,
  viagemId,
  documentos = [],
  user = {},
) {
  const normalized = (Array.isArray(documentos) ? documentos : [])
    .map(normalizeDocumentoFinanceiro)
    .filter(
      (doc) =>
        doc.tipo || doc.numero || doc.chave || doc.link || doc.observacoes,
    );
  const ids = normalized.map((doc) => doc.id).filter(Boolean);
  const audit = userAudit(user);

  if (ids.length) {
    await client.query(
      `
      DELETE FROM ${tableName("cadastro_cotacao_frete_documentos")}
      WHERE cotacao_id = $1 AND id <> ALL($2::int[])
    `,
      [viagemId, ids],
    );
  } else {
    await client.query(
      `DELETE FROM ${tableName("cadastro_cotacao_frete_documentos")} WHERE cotacao_id = $1`,
      [viagemId],
    );
  }

  for (const doc of normalized) {
    if (doc.id) {
      const { rowCount } = await client.query(
        `
        UPDATE ${tableName("cadastro_cotacao_frete_documentos")}
        SET tipo_documento = $3,
            numero_documento = $4,
            chave_documento = $5,
            link_documento = $6,
            observacoes = $7,
            atualizado_por_id = $8,
            atualizado_por_login = $9,
            atualizado_em = CURRENT_TIMESTAMP
        WHERE cotacao_id = $1 AND id = $2
      `,
        [
          viagemId,
          doc.id,
          doc.tipo,
          doc.numero || null,
          doc.chave || null,
          doc.link || null,
          doc.observacoes || null,
          audit.id,
          audit.login,
        ],
      );
      if (rowCount) continue;
    }

    await client.query(
      `
      INSERT INTO ${tableName("cadastro_cotacao_frete_documentos")} (
        cotacao_id, tipo_documento, numero_documento, chave_documento, link_documento, observacoes,
        criado_por_id, criado_por_login, atualizado_por_id, atualizado_por_login
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7, $8)
    `,
      [
        viagemId,
        doc.tipo,
        doc.numero || null,
        doc.chave || null,
        doc.link || null,
        doc.observacoes || null,
        audit.id,
        audit.login,
      ],
    );
  }
}

function uniq(values = []) {
  return [
    ...new Set(
      values.map((value) => String(value || "").trim()).filter(Boolean),
    ),
  ].sort((a, b) => a.localeCompare(b));
}

function accountText(row = {}) {
  const parts = [
    row.driver_bank ? `Banco ${row.driver_bank}` : "",
    row.driver_account_type,
    row.driver_agency
      ? `Ag ${row.driver_agency}${row.driver_agency_digit ? `-${row.driver_agency_digit}` : ""}`
      : "",
    row.driver_account
      ? `Conta ${row.driver_account}${row.driver_account_digit ? `-${row.driver_account_digit}` : ""}`
      : "",
    row.driver_account_operation ? `Op ${row.driver_account_operation}` : "",
  ].filter(Boolean);
  return parts.join(" · ");
}

function mapVehicleOption(row) {
  const propriedade = String(row.ownership_type || "")
    .trim()
    .toUpperCase();
  const ownershipType =
    propriedade === "T" || propriedade === "TERCEIRO" ? "TERCEIRO" : "FROTA";
  return {
    placa: row.plate || "",
    label: [row.plate, row.name].filter(Boolean).join(" · "),
    veiculo: row.name || "",
    tipoPropriedade: row.ownership_type || "",
    ownershipType,
    vehicleOwnershipType: ownershipType,
    cidadePlaca: row.plate_city || "",
    ufPlaca: row.plate_uf || "",
    motoristaCodigo: row.driver_code || null,
    motorista: row.driver_name || "",
    numeroMotorista: row.driver_cellphone || row.driver_phone || "",
    cnh: row.driver_license || "",
    antt: row.rntrc || "",
    contaDeposito: accountText(row),
    chavePix: row.driver_pix_key || "",
  };
}

function mapDriverOption(row) {
  return {
    codigo: row.code || null,
    nome: row.name || "",
    label: row.name || "",
    numeroMotorista: row.cellphone || row.phone || "",
    cnh: row.driver_license || "",
    antt: row.rntrc || "",
    contaDeposito: accountText(row),
    chavePix: row.driver_pix_key || "",
  };
}

function mapClientOption(row) {
  const nome = row.fantasy || row.name || "";
  return {
    codigo: row.code || null,
    nome,
    label: nome,
    razaoSocial: row.name || "",
    fantasia: row.fantasy || "",
    documento: row.document || "",
    contato: row.contact || "",
    condicaoPagamento: row.payment_condition || "",
    responsavel: row.owner_code == null ? null : {codigo:String(row.owner_code),empresa:String(row.owner_company),nome:row.owner_name},
    vendedorCodigo: row.seller_code || null,
    vendedor: row.seller_name || "",
    cidade: row.city || "",
    uf: row.state || "",
    endereco: [row.address, row.address_number, row.district]
      .filter(Boolean)
      .join(", "),
    cep: row.zip_code || "",
  };
}

function mapSellerOption(row) {
  const nome = row.name || row.fantasy || "";
  return {
    codigo: row.code || null,
    nome,
    label: nome,
    fantasia: row.fantasy || "",
  };
}

async function loadClientOptions(search = "") {
  const like = `%${String(search || "").trim()}%`;
  const digits = String(search || "").replace(/\D/g, "");
  const { rows } = await clientPool.query(
    `
    SELECT
      codigocli AS code,
      nomecli AS name,
      fantasiacli AS fantasy,
      cnpjcpfcli AS document,
      NULL::text AS contact,
      condicaopagamentocli AS payment_condition,
      responsavel.codigorep AS owner_code, responsavel.empresarep AS owner_company, TRIM(responsavel.nomerep) AS owner_name,
      clientes.vendedorcli AS seller_code,
      pessoas.nomepes AS seller_name,
      cidades.nomecid AS city,
      estados.abreviaturaest AS state,
      clientes.enderecocli AS address,
      clientes.numerocli AS address_number,
      clientes.bairrocli AS district,
      clientes.cepcli AS zip_code
    FROM gerais.clientes clientes
    LEFT JOIN financeiro.responsaveis responsavel ON responsavel.codigorep=clientes.responsavelcli AND responsavel.ativorep='S'
    LEFT JOIN gerais.pessoas pessoas
      ON pessoas.codigorepresentantepes = clientes.vendedorcli
     AND pessoas.ativopes::text = 'S'
    LEFT JOIN localidades.cep ceps
      ON ceps.codigocep::text = REGEXP_REPLACE(COALESCE(clientes.cepcli, ''), '\\D', '', 'g')
    LEFT JOIN localidades.cidades cidades
      ON cidades.codigocid = COALESCE(clientes.cidadecoletacli, ceps.cidadecep)
    LEFT JOIN localidades.estados estados
      ON estados.codigoest = cidades.estadocid
    WHERE NULLIF(TRIM(clientes.nomecli::text), '') IS NOT NULL
      AND (
        $1::text = '%%'
        OR CONCAT_WS(' ', clientes.nomecli, clientes.fantasiacli, clientes.cnpjcpfcli, clientes.codigocli::text) ILIKE $1
        OR ($2::text <> '' AND regexp_replace(COALESCE(clientes.cnpjcpfcli::text, ''), '[^0-9]', '', 'g') LIKE '%' || $2 || '%')
      )
    ORDER BY
      CASE WHEN $2::text <> '' AND regexp_replace(COALESCE(clientes.cnpjcpfcli::text, ''), '[^0-9]', '', 'g') = $2 THEN 0 ELSE 1 END,
      COALESCE(NULLIF(clientes.fantasiacli, ''), clientes.nomecli)
    LIMIT 80
  `,
    [like, digits],
  );
  return rows.map(mapClientOption);
}

async function loadSellerOptions(search = "") {
  const like = `%${String(search || "").trim()}%`;
  const { rows } = await clientPool.query(
    `
    SELECT DISTINCT
      representantes.codigorep AS code,
      pessoas.nomepes AS name,
      pessoas.fantasiapes AS fantasy
    FROM logistica.representantes representantes
    INNER JOIN gerais.pessoas pessoas
      ON pessoas.codigorepresentantepes = representantes.codigorep
    WHERE NULLIF(TRIM(pessoas.nomepes::text), '') IS NOT NULL
      AND pessoas.ativopes::text = 'S'
      AND ($1::text = '%%' OR CONCAT_WS(' ', pessoas.nomepes, pessoas.fantasiapes, representantes.codigorep::text) ILIKE $1)
    ORDER BY pessoas.nomepes
    LIMIT 80
  `,
    [like],
  );
  return rows.map(mapSellerOption);
}

async function loadVehicleOptions(search = "") {
  const like = `%${String(search || "").trim()}%`;
  const { rows } = await clientPool.query(
    `
    SELECT
      veiculos.placavei AS plate,
      veiculos.nomevei AS name,
      veiculos.tipopropriedadevei AS ownership_type,
      veiculos.municipioplacavei AS plate_city,
      veiculos.ufplacavei AS plate_uf,
      veiculos.motoristavei AS driver_code,
      motoristas.nomemot AS driver_name,
      CONCAT_WS('', NULLIF(motoristas.dddcelularmot::text, ''), NULLIF(motoristas.celularmot::text, '')) AS driver_cellphone,
      CONCAT_WS('', NULLIF(motoristas.dddmot::text, ''), NULLIF(motoristas.telefone1mot::text, '')) AS driver_phone,
      motoristas.cnhmot AS driver_license,
      COALESCE(NULLIF(TRIM(proprietario_veiculo.rntrcprp), ''), NULLIF(TRIM(proprietario_frota.rntrcprp), ''), NULLIF(TRIM(proprietario_motorista.rntrcprp), '')) AS rntrc,
      motoristas.bancomot AS driver_bank,
      motoristas.tipocontabancariamot AS driver_account_type,
      motoristas.agenciamot AS driver_agency,
      motoristas.dvagenciamot AS driver_agency_digit,
      motoristas.contabancariamot AS driver_account,
      motoristas.dvcontabancariamot AS driver_account_digit,
      motoristas.operacaocontabancariamot AS driver_account_operation,
      motoristas.chavepixmot AS driver_pix_key
    FROM frotas.veiculos veiculos
    LEFT JOIN frotas.motoristas motoristas
      ON motoristas.empresamot = veiculos.empresavei
     AND motoristas.codigomot = veiculos.motoristavei
    LEFT JOIN frotas.proprietarios proprietario_veiculo
      ON proprietario_veiculo.empresaprp = veiculos.empresavei
     AND proprietario_veiculo.codigoprp = veiculos.proprietarioveiculovei
    LEFT JOIN frotas.proprietarios proprietario_frota
      ON proprietario_frota.empresaprp = veiculos.empresavei
     AND proprietario_frota.codigoprp = veiculos.proprietariovei
    LEFT JOIN frotas.proprietarios proprietario_motorista
      ON proprietario_motorista.empresaprp = motoristas.empresamot
     AND proprietario_motorista.codigoprp = motoristas.proprietariomot
    WHERE veiculos.placavei IS NOT NULL
      AND COALESCE(veiculos.situacaovei::text, '') <> 'I'
      AND ($1::text = '%%' OR CONCAT_WS(' ', veiculos.placavei, veiculos.nomevei, motoristas.nomemot) ILIKE $1)
    ORDER BY veiculos.placavei
    LIMIT 80
  `,
    [like],
  );
  return rows.map(mapVehicleOption);
}

async function loadDriverOptions(search = "") {
  const like = `%${String(search || "").trim()}%`;
  const { rows } = await clientPool.query(
    `
    SELECT
      codigomot AS code,
      nomemot AS name,
      CONCAT_WS('', NULLIF(dddcelularmot::text, ''), NULLIF(celularmot::text, '')) AS cellphone,
      CONCAT_WS('', NULLIF(dddmot::text, ''), NULLIF(telefone1mot::text, '')) AS phone,
      cnhmot AS driver_license,
      COALESCE(NULLIF(TRIM(proprietario_motorista.rntrcprp), ''), veiculo_motorista.rntrc) AS rntrc,
      bancomot AS driver_bank,
      tipocontabancariamot AS driver_account_type,
      agenciamot AS driver_agency,
      dvagenciamot AS driver_agency_digit,
      contabancariamot AS driver_account,
      dvcontabancariamot AS driver_account_digit,
      operacaocontabancariamot AS driver_account_operation,
      chavepixmot AS driver_pix_key
    FROM frotas.motoristas motoristas
    LEFT JOIN frotas.proprietarios proprietario_motorista
      ON proprietario_motorista.empresaprp = motoristas.empresamot
     AND proprietario_motorista.codigoprp = motoristas.proprietariomot
    LEFT JOIN LATERAL (
      SELECT COALESCE(NULLIF(TRIM(pv.rntrcprp), ''), NULLIF(TRIM(pf.rntrcprp), '')) AS rntrc
      FROM frotas.veiculos v
      LEFT JOIN frotas.proprietarios pv
        ON pv.empresaprp = v.empresavei AND pv.codigoprp = v.proprietarioveiculovei
      LEFT JOIN frotas.proprietarios pf
        ON pf.empresaprp = v.empresavei AND pf.codigoprp = v.proprietariovei
      WHERE v.empresavei = motoristas.empresamot AND v.motoristavei = motoristas.codigomot
        AND COALESCE(v.situacaovei::text, '') <> 'I'
      ORDER BY v.placavei
      LIMIT 1
    ) veiculo_motorista ON TRUE
    WHERE motoristas.nomemot IS NOT NULL
      AND ($1::text = '%%' OR CONCAT_WS(' ', motoristas.nomemot, motoristas.cpfmot, motoristas.cnhmot) ILIKE $1)
    ORDER BY motoristas.nomemot
    LIMIT 80
  `,
    [like],
  );
  return rows.map(mapDriverOption);
}

async function loadLocationOptions(search = "") {
  const like = `%${String(search || "").trim()}%`;
  const { rows } = await clientPool.query(
    `
    SELECT DISTINCT
      NULLIF(TRIM(municipioplacavei::text), '') AS cidade,
      NULLIF(TRIM(ufplacavei::text), '') AS uf
    FROM frotas.veiculos
    WHERE NULLIF(TRIM(municipioplacavei::text), '') IS NOT NULL
      AND NULLIF(TRIM(ufplacavei::text), '') IS NOT NULL
      AND ($1::text = '%%' OR CONCAT_WS(' ', municipioplacavei, ufplacavei) ILIKE $1)
    ORDER BY cidade, uf
    LIMIT 80
  `,
    [like],
  );
  return rows.map(
    (row) =>
      `${row.cidade}/${String(row.uf || "")
        .toUpperCase()
        .slice(0, 2)}`,
  );
}

async function loadLocalOptions() {
  const { rows } = await pool.query(`
    WITH recentes AS (
      SELECT *
      FROM ${tableName("cadastro_cotacao_frete")}
      ORDER BY id DESC
      LIMIT 500
    ),
    rotas AS (
      SELECT *
      FROM ${tableName("cadastro_cotacao_frete_rotas")}
      ORDER BY id DESC
      LIMIT 500
    )
    SELECT
      ARRAY(SELECT DISTINCT NULLIF(TRIM(cliente), '') FROM recentes WHERE NULLIF(TRIM(cliente), '') IS NOT NULL ORDER BY 1) AS clientes,
      ARRAY(SELECT DISTINCT NULLIF(TRIM(cliente_final), '') FROM recentes WHERE NULLIF(TRIM(cliente_final), '') IS NOT NULL ORDER BY 1) AS clientes_finais,
      ARRAY(SELECT DISTINCT NULLIF(TRIM(tomador_servico), '') FROM recentes WHERE NULLIF(TRIM(tomador_servico), '') IS NOT NULL ORDER BY 1) AS tomadores,
      ARRAY(SELECT DISTINCT NULLIF(TRIM(placa_veiculo), '') FROM recentes WHERE NULLIF(TRIM(placa_veiculo), '') IS NOT NULL ORDER BY 1) AS placas,
      ARRAY(SELECT DISTINCT NULLIF(TRIM(motorista), '') FROM recentes WHERE NULLIF(TRIM(motorista), '') IS NOT NULL ORDER BY 1) AS motoristas,
      ARRAY(SELECT DISTINCT NULLIF(TRIM(vendedor), '') FROM recentes WHERE NULLIF(TRIM(vendedor), '') IS NOT NULL ORDER BY 1) AS vendedores,
      ARRAY(SELECT DISTINCT NULLIF(TRIM(material), '') FROM recentes WHERE NULLIF(TRIM(material), '') IS NOT NULL ORDER BY 1) AS materiais,
      ARRAY(SELECT DISTINCT TRIM(cidade_origem) || '/' || UPPER(TRIM(uf_origem))
            FROM recentes
            WHERE NULLIF(TRIM(cidade_origem), '') IS NOT NULL AND NULLIF(TRIM(uf_origem), '') IS NOT NULL
            ORDER BY 1) AS origens,
      ARRAY(SELECT DISTINCT TRIM(cidade_destino) || '/' || UPPER(TRIM(uf_destino))
            FROM recentes
            WHERE NULLIF(TRIM(cidade_destino), '') IS NOT NULL AND NULLIF(TRIM(uf_destino), '') IS NOT NULL
            ORDER BY 1) AS destinos,
      ARRAY(SELECT DISTINCT TRIM(cidade) || '/' || UPPER(TRIM(uf))
            FROM rotas
            WHERE NULLIF(TRIM(cidade), '') IS NOT NULL AND NULLIF(TRIM(uf), '') IS NOT NULL
            ORDER BY 1) AS paradas
  `);
  return rows[0] || {};
}

// ── GET /api/viagens/opcoes — deve vir antes de /:id ─────────────────────────
viagensRouter.get("/viagens/opcoes", async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim();
    const local = await loadLocalOptions();
    const [clientes, placas, motoristas, locais, vendedores] =
      await Promise.all([
        loadClientOptions(q).catch(() => []),
        loadVehicleOptions(q).catch(() => []),
        loadDriverOptions(q).catch(() => []),
        loadLocationOptions(q).catch(() => []),
        loadSellerOptions(q).catch(() => []),
      ]);

    res.json({
      clientes: uniq([
        ...clientes.map((c) => c.nome),
        ...(local.clientes ?? []),
      ]),
      clientesFinais: uniq([
        ...clientes.map((c) => c.nome),
        ...(local.clientes_finais ?? []),
      ]),
      tomadores: uniq([
        ...clientes.map((c) => c.nome),
        ...(local.tomadores ?? []),
      ]),
      placas: uniq([...placas.map((p) => p.placa), ...(local.placas ?? [])]),
      motoristas: uniq([
        ...motoristas.map((m) => m.nome),
        ...(local.motoristas ?? []),
      ]),
      vendedores: uniq(vendedores.map((v) => v.nome)),
      origens: uniq([...(local.origens ?? []), ...locais]),
      destinos: uniq([...(local.destinos ?? []), ...locais]),
      paradas: uniq([
        ...(local.paradas ?? []),
        ...(local.destinos ?? []),
        ...locais,
      ]),
      materiais: local.materiais ?? [],
      detalhes: { clientes, placas, motoristas, vendedores },
    });
  } catch (error) {
    next(error);
  }
});

viagensRouter.get("/viagens/opcoes/placas", async (req, res, next) => {
  try {
    res.json(await loadVehicleOptions(req.query.q || ""));
  } catch (error) {
    next(error);
  }
});

viagensRouter.get("/viagens/opcoes/motoristas", async (req, res, next) => {
  try {
    res.json(await loadDriverOptions(req.query.q || ""));
  } catch (error) {
    next(error);
  }
});

viagensRouter.get("/viagens/opcoes/clientes", async (req, res, next) => {
  try {
    res.json(await loadClientOptions(req.query.q || ""));
  } catch (error) {
    next(error);
  }
});

viagensRouter.get("/viagens/opcoes/vendedores", async (req, res, next) => {
  try {
    res.json(await loadSellerOptions(req.query.q || ""));
  } catch (error) {
    next(error);
  }
});

viagensRouter.get("/viagens/documentos-financeiros", async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim();
    const digits = q.replace(/\D/g, "");
    const batch = req.query.placa !== undefined || req.query.data !== undefined;
    const placa = String(req.query.placa || "").toUpperCase().replace(/[-\s]/g, "");
    const data = String(req.query.data || "");
    const page = Number(req.query.page || 1);
    if (batch && (!/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(placa)
      || !/^\d{4}-\d{2}-\d{2}$/.test(data)
      || !Number.isFinite(Date.parse(`${data}T00:00:00Z`))
      || new Date(`${data}T00:00:00Z`).toISOString().slice(0, 10) !== data
      || !Number.isSafeInteger(page) || page < 1 || page > 10000)) {
      return res.status(400).json({ error: "Informe uma placa, uma data de emissão e uma página válidas." });
    }
    if (!batch && !digits) return res.json([]);
    const { rows } = await clientPool.query(
      `
      SELECT
        con.empresacon AS empresa,
        con.seriecon AS serie,
        CASE WHEN UPPER(TRIM(con.seriecon)) IN ('O','OC') OR NULLIF(TRIM(con.chaveorcamentocon),'') IS NOT NULL THEN 'Orçamento' ELSE 'CT-e' END AS tipo,
        con.codigocon AS numero,
        con.dataemissaocon AS emissao,
        NULLIF(TRIM(con.chavectecon), '') AS chave,
        NULLIF(TRIM(con.veiculocon), '') AS placa,
        COALESCE(NULLIF(TRIM(cli.nomecli), ''), NULLIF(TRIM(cli.fantasiacli), ''), 'Tomador nao informado') AS cliente,
        ARRAY_REMOVE(ARRAY_AGG(DISTINCT nf.notafiscalcnf::integer ORDER BY nf.notafiscalcnf::integer), NULL) AS notas,
        ARRAY_REMOVE(ARRAY_AGG(DISTINCT NULLIF(TRIM(nf.chavenfecnf::text), '')), NULL) AS chaves_nfe,
        jsonb_agg(DISTINCT jsonb_build_object('numero', nf.notafiscalcnf, 'chave', NULLIF(TRIM(nf.chavenfecnf::text), '')))
          FILTER (WHERE nf.notafiscalcnf IS NOT NULL) AS notas_documentos
      FROM logistica.conhecimentos con
      LEFT JOIN logistica.conhecimentosnotasfiscais nf
        ON nf.empresacnf=con.empresacon AND nf.seriecnf=con.seriecon AND nf.codigocnf=con.codigocon
      LEFT JOIN LATERAL (
        SELECT c.fantasiacli,c.nomecli FROM gerais.clientes c
        WHERE c.codigocli = CASE con.tomadorservicoctecon
          WHEN 0 THEN con.clientecon
          WHEN 1 THEN con.expedidorcon
          WHEN 2 THEN con.recebedorcon
          WHEN 3 THEN con.destinatariocon
          WHEN 4 THEN con.tomadorservicooutroscon
          ELSE NULL
        END
        ORDER BY (c.empresacli=con.empresacon) DESC,c.empresacli LIMIT 1
      ) cli ON TRUE
      WHERE COALESCE(con.statuscon, 0) <> 3
        AND ${batch ? `REGEXP_REPLACE(UPPER(TRIM(con.veiculocon)), '[-[:space:]]', '', 'g') = $1
          AND con.dataemissaocon >= $2::date AND con.dataemissaocon < $2::date + INTERVAL '1 day'`
          : `(($2::boolean AND TRIM(con.chavectecon)=$1)
          OR (NOT $2::boolean AND con.codigocon::text = LTRIM($1, '0')))`}
      GROUP BY con.empresacon,con.seriecon,con.codigocon,con.dataemissaocon,con.chavectecon,con.chaveorcamentocon,con.veiculocon,cli.fantasiacli,cli.nomecli
      ORDER BY con.dataemissaocon DESC, con.codigocon DESC, con.empresacon, con.seriecon
      LIMIT $3 OFFSET $4
    `,
      batch ? [placa, data, 101, (page - 1) * 100] : [digits, digits.length === 44, 30, 0],
    );
    const items = (batch ? rows.slice(0, 100) : rows).map((row) => ({
        tipo: row.tipo,
        numero: String(row.numero),
        chave: row.chave || "",
        emissao: row.emissao,
        serie: String(row.serie ?? ""),
        empresa: String(row.empresa ?? ""),
        placa: row.placa || "",
        cliente: row.cliente,
        notas: row.notas || [],
        chavesNfe: row.chaves_nfe || [],
        notasDocumentos: row.notas_documentos || [],
        observacoes: `ERP - ${row.tipo} ${row.serie || ""}-${row.numero}${row.notas?.length ? ` | NF ${row.notas.join(", ")}` : ""}`,
      }));
    res.json(batch ? { items, page, hasMore: rows.length > 100 } : items);
  } catch (error) {
    next(error);
  }
});

viagensRouter.get("/viagens", async (req, res, next) => {
  try {
    const params = [];
    const where = [];

    if (req.query.situacao && req.query.situacao !== "todos") {
      params.push(req.query.situacao);
      where.push(`situacao = $${params.length}`);
    }

    if (req.query.cliente) {
      params.push(`%${String(req.query.cliente).trim().toLowerCase()}%`);
      where.push(`lower(coalesce(cliente, '')) LIKE $${params.length}`);
    }

    if (req.query.origem) {
      params.push(
        `%${String(req.query.origem).trim().toLowerCase().split("/")[0]}%`,
      );
      where.push(`lower(coalesce(cidade_origem, '')) LIKE $${params.length}`);
    }

    if (req.query.ufOrigem) {
      params.push(String(req.query.ufOrigem).trim().toUpperCase().slice(0, 2));
      where.push(`upper(trim(coalesce(uf_origem, ''))) = $${params.length}`);
    }

    if (req.query.destino) {
      params.push(
        `%${String(req.query.destino).trim().toLowerCase().split("/")[0]}%`,
      );
      where.push(`lower(coalesce(cidade_destino, '')) LIKE $${params.length}`);
    }

    if (req.query.ufDestino) {
      params.push(String(req.query.ufDestino).trim().toUpperCase().slice(0, 2));
      where.push(`upper(trim(coalesce(uf_destino, ''))) = $${params.length}`);
    }

    if (req.query.material) {
      params.push(`%${String(req.query.material).trim().toLowerCase()}%`);
      where.push(`lower(coalesce(material, '')) LIKE $${params.length}`);
    }

    if (req.query.vendedor) {
      params.push(`%${String(req.query.vendedor).trim().toLowerCase()}%`);
      where.push(`lower(coalesce(vendedor, '')) LIKE $${params.length}`);
    }

    if (req.query.dataInicio) {
      params.push(String(req.query.dataInicio).slice(0, 10));
      where.push(`data >= $${params.length}`);
    }

    if (req.query.dataFim) {
      params.push(String(req.query.dataFim).slice(0, 10));
      where.push(`data <= $${params.length}`);
    }

    if (req.query.search) {
      params.push(`%${String(req.query.search).toLowerCase()}%`);
      where.push(`(
        lower(coalesce(numero_viagem, '')) LIKE $${params.length}
        OR lower(coalesce(cliente, '')) LIKE $${params.length}
        OR lower(coalesce(cliente_final, '')) LIKE $${params.length}
        OR lower(coalesce(tomador_servico, '')) LIKE $${params.length}
        OR lower(coalesce(motorista, '')) LIKE $${params.length}
        OR lower(coalesce(material, '')) LIKE $${params.length}
        OR lower(coalesce(cidade_origem, '')) LIKE $${params.length}
        OR lower(coalesce(cidade_destino, '')) LIKE $${params.length}
        OR lower(coalesce(placa_veiculo, '')) LIKE $${params.length}
        OR EXISTS (
          SELECT 1
          FROM ${tableName("cadastro_cotacao_frete_rotas")} r
          WHERE r.cotacao_id = cf.id
            AND (
              lower(coalesce(r.numero_nota_fiscal, '')) LIKE $${params.length}
              OR lower(coalesce(r.cliente, '')) LIKE $${params.length}
              OR lower(coalesce(r.cidade, '')) LIKE $${params.length}
              OR lower(coalesce(r.observacoes, '')) LIKE $${params.length}
            )
        )
      )`);
    }

    params.push(Math.min(Number(req.query.limit || 300), 1000));

    const { rows } = await pool.query(
      `
      SELECT *
      FROM ${tableName("cadastro_cotacao_frete")} cf
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY data DESC, id DESC
      LIMIT $${params.length}
    `,
      params,
    );

    const ids = rows.map((row) => row.id);
    const rotasByViagem = new Map(ids.map((id) => [id, []]));
    const documentosByViagem = new Map(ids.map((id) => [id, []]));

    if (ids.length) {
      const { rows: rotas } = await pool.query(
        `
        SELECT *
        FROM ${tableName("cadastro_cotacao_frete_rotas")}
        WHERE cotacao_id = ANY($1::int[])
        ORDER BY cotacao_id, ordem, id
      `,
        [ids],
      );

      for (const rota of rotas) {
        rotasByViagem.get(rota.cotacao_id)?.push(rota);
      }

      const { rows: documentos } = await pool.query(
        `
        SELECT *
        FROM ${tableName("cadastro_cotacao_frete_documentos")}
        WHERE cotacao_id = ANY($1::int[])
        ORDER BY cotacao_id, id
      `,
        [ids],
      );

      for (const documento of documentos) {
        documentosByViagem.get(documento.cotacao_id)?.push(documento);
      }
    }

    res.json(
      rows.map((row) =>
        mapViagem(
          row,
          rotasByViagem.get(row.id) || [],
          documentosByViagem.get(row.id) || [],
        ),
      ),
    );
  } catch (error) {
    next(error);
  }
});

viagensRouter.get("/viagens/:id", async (req, res, next) => {
  const client = await pool.connect();

  try {
    const viagem = await getViagemById(client, Number(req.params.id));
    if (!viagem) {
      res.status(404).json({ error: "Viagem nao encontrada." });
      return;
    }
    res.json(viagem);
  } catch (error) {
    next(error);
  } finally {
    client.release();
  }
});

viagensRouter.get("/viagens/:id/auditoria", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id,acao,status_anterior,status_novo,dados_anteriores,dados_novos,motivo,usuario_id,usuario_login,criado_em FROM ${AUDIT_TABLE()} WHERE cotacao_id=$1 ORDER BY criado_em DESC,id DESC`,
      [Number(req.params.id)],
    );
    res.json({ auditoria: rows });
  } catch (error) {
    next(error);
  }
});

viagensRouter.post("/viagens", async (req, res, next) => {
  const client = await pool.connect();
  const authenticatedSeller =
    SELLER_BY_LOGIN[
      String(req.user?.login || "")
        .trim()
        .toLowerCase()
    ];
  const payload = authenticatedSeller
    ? { ...req.body, vendedor: authenticatedSeller }
    : req.body;

  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `
      INSERT INTO ${tableName("cadastro_cotacao_frete")} (${viagemColumns})
      VALUES (${insertPlaceholders})
      RETURNING id
    `,
      viagemParams(payload),
    );

    const audit = userAudit(req.user);
    await client.query(
      `UPDATE ${tableName("cadastro_cotacao_frete")} SET status_aprovacao='rascunho',criado_por_id=$2,criado_por_login=$3,atualizado_por_id=$2,atualizado_por_login=$3 WHERE id=$1`,
      [rows[0].id, audit.id, audit.login],
    );

    await replaceParadas(client, rows[0].id, payload.paradas);
    await replaceDocumentosFinanceiros(
      client,
      rows[0].id,
      payload.documentosFinanceiros,
      req.user,
    );
    await syncSituacaoAfterDocuments(client, rows[0].id, payload);
    const viagem = await getViagemById(client, rows[0].id);
    const raw = await client.query(
      `SELECT * FROM ${tableName("cadastro_cotacao_frete")} WHERE id=$1`,
      [rows[0].id],
    );
    await auditViagem(
      client,
      rows[0].id,
      "criacao",
      null,
      raw.rows[0],
      req.user,
    );
    await client.query("COMMIT");
    res.status(201).json(viagem);
  } catch (error) {
    await client.query("ROLLBACK");
    next(error);
  } finally {
    client.release();
  }
});

viagensRouter.put("/viagens/:id", async (req, res, next) => {
  const client = await pool.connect();
  const id = Number(req.params.id);

  try {
    await client.query("BEGIN");
    const previousResult = await client.query(
      `SELECT * FROM ${tableName("cadastro_cotacao_frete")} WHERE id=$1 FOR UPDATE`,
      [id],
    );
    const previous = previousResult.rows[0];
    if (!previous) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Viagem nao encontrada." });
    }
    if (previous.status_aprovacao === "aprovada" && !canApprove(req.user)) {
      const incoming = Object.fromEntries(
        viagemColumns
          .split(",")
          .map((column, index) => [
            column.trim(),
            viagemParams(req.body)[index],
          ]),
      );
      const changed = COMMERCIAL_FIELDS.filter((field) =>
        COMMERCIAL_NUMERIC_FIELDS.has(field)
          ? Number(previous[field] || 0) !== Number(incoming[field] || 0)
          : String(previous[field] ?? "").trim() !==
            String(incoming[field] ?? "").trim(),
      );
      if (changed.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error:
            "A viagem está aprovada. Solicite ao Comercial a reabertura antes de alterar dados comerciais.",
        });
      }
    }
    const editAudit = userAudit(req.user);
    const { rowCount } = await client.query(
      `
      UPDATE ${tableName("cadastro_cotacao_frete")}
      SET ${updateAssignments}, atualizado_por_id = $${viagemParamCount + 2}, atualizado_por_login = $${viagemParamCount + 3}, atualizado_em = CURRENT_TIMESTAMP
      WHERE id = $${viagemParamCount + 1}
    `,
      [...viagemParams(req.body), id, editAudit.id, editAudit.login],
    );

    if (!rowCount) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "Viagem nao encontrada." });
      return;
    }

    await replaceParadas(client, id, req.body.paradas);
    await replaceDocumentosFinanceiros(
      client,
      id,
      req.body.documentosFinanceiros,
      req.user,
    );
    await syncSituacaoAfterDocuments(client, id, req.body);
    const viagem = await getViagemById(client, id);
    const current = await client.query(
      `SELECT * FROM ${tableName("cadastro_cotacao_frete")} WHERE id=$1`,
      [id],
    );
    await auditViagem(
      client,
      id,
      "edicao",
      previous,
      current.rows[0],
      req.user,
    );
    await client.query("COMMIT");
    res.json(viagem);
  } catch (error) {
    await client.query("ROLLBACK");
    next(error);
  } finally {
    client.release();
  }
});

viagensRouter.post("/viagens/:id/aprovacao", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    const action = String(req.body.acao || "")
      .trim()
      .toLowerCase();
    const reason = String(req.body.motivo || "").trim();
    const transitions = {
      enviar: "aguardando_aprovacao",
      aprovar: "aprovada",
      corrigir: "correcao_solicitada",
      reprovar: "reprovada",
      reabrir: "correcao_solicitada",
      cancelar: "cancelada",
    };
    const nextStatus = transitions[action];
    if (!APPROVAL_STATUSES.has(nextStatus))
      return res.status(400).json({ error: "Ação de aprovação inválida." });
    if (
      ["aprovar", "corrigir", "reprovar", "reabrir"].includes(action) &&
      !canApprove(req.user)
    )
      return res.status(403).json({
        error: "Apenas Comercial ou administrador pode realizar esta ação.",
      });
    if (
      ["corrigir", "reprovar", "reabrir", "cancelar"].includes(action) &&
      !reason
    )
      return res.status(400).json({ error: "Informe uma justificativa." });
    await client.query("BEGIN");
    const previousResult = await client.query(
      `SELECT * FROM ${tableName("cadastro_cotacao_frete")} WHERE id=$1 FOR UPDATE`,
      [id],
    );
    const previous = previousResult.rows[0];
    if (!previous) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Viagem não encontrada." });
    }
    if (
      action === "enviar" &&
      !["rascunho", "correcao_solicitada", "reprovada"].includes(
        previous.status_aprovacao,
      )
    ) {
      await client.query("ROLLBACK");
      return res
        .status(409)
        .json({ error: "Esta viagem não pode ser enviada neste estado." });
    }
    if (action === "aprovar") {
      const missing = [
        ["cliente", previous.cliente],
        ["origem", previous.cidade_origem],
        ["destino", previous.cidade_destino],
        ["material", previous.material],
        ["valor do cliente", Number(previous.valor_cliente) > 0],
      ]
        .filter(([, value]) => !value)
        .map(([label]) => label);
      if (missing.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: `Não é possível aprovar. Faltam: ${missing.join(", ")}.`,
        });
      }
    }
    const audit = userAudit(req.user);
    const { rows } = await client.query(
      `UPDATE ${tableName("cadastro_cotacao_frete")} SET status_aprovacao=$2,motivo_aprovacao=$3,aprovado_por_id=CASE WHEN $2='aprovada' THEN $4 ELSE aprovado_por_id END,aprovado_por_login=CASE WHEN $2='aprovada' THEN $5 ELSE aprovado_por_login END,aprovado_em=CASE WHEN $2='aprovada' THEN NOW() ELSE aprovado_em END,atualizado_por_id=$4,atualizado_por_login=$5,atualizado_em=NOW() WHERE id=$1 RETURNING *`,
      [id, nextStatus, reason || null, audit.id, audit.login],
    );
    await auditViagem(
      client,
      id,
      action,
      previous,
      rows[0],
      req.user,
      reason || null,
    );
    const viagem = await getViagemById(client, id);
    await client.query("COMMIT");
    res.json(viagem);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

viagensRouter.delete("/viagens/:id", async (req, res, next) => {
  try {
    if (!req.user?.admin)
      return res.status(403).json({
        error:
          "Exclusão definitiva é restrita ao administrador. Use o cancelamento auditado.",
      });
    const { rowCount } = await pool.query(
      `
      DELETE FROM ${tableName("cadastro_cotacao_frete")}
      WHERE id = $1
    `,
      [Number(req.params.id)],
    );

    if (!rowCount) {
      res.status(404).json({ error: "Viagem nao encontrada." });
      return;
    }

    res.status(204).send();
  } catch (error) {
    next(error);
  }
});
