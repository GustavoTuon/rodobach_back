import { z } from "zod";
import { driverLogin } from "../services/driverProvisioning.js";
import bcrypt from "bcryptjs";
import express from "express";
import { tableName } from "../config.js";
import { pool } from "../db/pool.js";
import { createUserSchema, updateUserSchema, validateBody } from "../middleware/validate.js";
import { requireAdmin } from "../middleware/requireAdmin.js";
import { EXTRA_PERMISSION_COLUMNS } from "../services/screenPermissions.js";
import { telemetryDrivers, driverAssignment } from "../services/expenseDriverAccess.js";

export const usuariosRouter = express.Router();

const COLS_RETORNO = `
  id, login, email, numero, admin, ativo, perfil_despesas, telemetria_motorista_id,
  perm_diretoria, perm_simulador, perm_viagens, perm_dre_empresarial, perm_analise_frota,
  perm_abastecimentos, perm_precos_combustivel,
  perm_faturamento_diario, perm_comparativo_faturamento, perm_lucro_viagens,
  perm_custos_veiculos, perm_manutencoes_veiculos, perm_clientes, perm_clientes_lucro,
  perm_status_carga, perm_pneus, perm_multas_frota, perm_settings, perm_manutencao, perm_automacoes_n8n,
  perm_folgas_motoristas, perm_trafegus, perm_oportunidades_retorno, perm_consulta_nfe,
  perm_manutencao_posicoes, perm_controle_canhotos, perm_aprovar_viagens,
  ${EXTRA_PERMISSION_COLUMNS.join(", ")}, criado_em
`;

usuariosRouter.get("/usuarios/motoristas-telemetria", requireAdmin, async (_req, res, next) => {
  try {
    const rows = await telemetryDrivers();
    res.json({motoristas: rows.map(row => ({id: row.id, nome: row.nome || `Motorista ${row.id}`,
      ...driverAssignment(rows.filter(item => item.id === row.id), row.id)}))});
  } catch (error) { next(error); }
});

async function validateDriverLink(req, res, next) {
  try {
    if (req.body.telemetria_motorista_id && !(await telemetryDrivers(req.body.telemetria_motorista_id)).length) {
      return res.status(400).json({error: "Selecione um motorista identificado pela telemetria."});
    }
    next();
  } catch (error) { next(error); }
}

// GET /api/usuarios
usuariosRouter.get("/usuarios", requireAdmin, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT ${COLS_RETORNO} FROM ${tableName("usuarios")} ORDER BY id`
    );
    res.json({ usuarios: rows });
  } catch (error) {
    next(error);
  }
});

// POST /api/usuarios
usuariosRouter.post("/usuarios", requireAdmin, validateBody(createUserSchema), validateDriverLink, async (req, res, next) => {
  try {
    const {
      login, senha, email, numero,
      admin = false, ativo = true,
      perm_diretoria = false, perm_simulador = false, perm_viagens = false,
      perm_dre_empresarial = false, perm_analise_frota = false, perm_abastecimentos = false, perm_precos_combustivel = false,
      perm_faturamento_diario = false, perm_comparativo_faturamento = false, perm_lucro_viagens = false,
      perm_custos_veiculos = false, perm_manutencoes_veiculos = false,
      perm_clientes = false, perm_clientes_lucro = false,
      perm_status_carga = false, perm_pneus = false, perm_multas_frota = false, perm_settings = false, perm_manutencao = false,
      perm_automacoes_n8n = false,
      perm_folgas_motoristas = false, perm_trafegus = false,
      perm_oportunidades_retorno = false, perm_consulta_nfe = false,
      perm_manutencao_posicoes = false, perm_controle_canhotos = false, perm_aprovar_viagens = false,
    } = req.body;

    if (!login || !senha) {
      return res.status(400).json({ error: "Login e senha são obrigatórios." });
    }

    const hash = await bcrypt.hash(String(senha), 10);

    const { rows } = await pool.query(
      `INSERT INTO ${tableName("usuarios")}
        (login, senha, email, numero, admin, ativo,
         perm_diretoria, perm_simulador, perm_viagens, perm_dre_empresarial, perm_analise_frota,
         perm_abastecimentos, perm_precos_combustivel,
         perm_faturamento_diario, perm_comparativo_faturamento, perm_lucro_viagens,
         perm_custos_veiculos, perm_manutencoes_veiculos, perm_clientes, perm_clientes_lucro,
         perm_status_carga, perm_pneus, perm_multas_frota, perm_settings, perm_manutencao, perm_automacoes_n8n,
         perm_folgas_motoristas, perm_trafegus, perm_oportunidades_retorno, perm_consulta_nfe,
         perm_manutencao_posicoes, perm_controle_canhotos, perm_aprovar_viagens, ${EXTRA_PERMISSION_COLUMNS.join(", ")}, perfil_despesas, telemetria_motorista_id, trocar_senha)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,${EXTRA_PERMISSION_COLUMNS.map((_,index) => `$${34+index}`).join(",")},$${34+EXTRA_PERMISSION_COLUMNS.length},$${35+EXTRA_PERMISSION_COLUMNS.length},($${34+EXTRA_PERMISSION_COLUMNS.length} IN ('motorista','terceiro')))
       RETURNING ${COLS_RETORNO}`,
      [
        String(login).trim().toLowerCase(), hash, email || null, numero || null,
        Boolean(admin), Boolean(ativo),
        Boolean(perm_diretoria), Boolean(perm_simulador), Boolean(perm_viagens), Boolean(perm_dre_empresarial),
        Boolean(perm_analise_frota), Boolean(perm_abastecimentos), Boolean(perm_precos_combustivel), Boolean(perm_faturamento_diario), Boolean(perm_comparativo_faturamento),
        Boolean(perm_lucro_viagens), Boolean(perm_custos_veiculos), Boolean(perm_manutencoes_veiculos),
        Boolean(perm_clientes), Boolean(perm_clientes_lucro),
        Boolean(perm_status_carga),
        Boolean(perm_pneus),
        Boolean(perm_multas_frota),
        Boolean(perm_settings),
        Boolean(perm_manutencao),
        Boolean(perm_automacoes_n8n),
        Boolean(perm_folgas_motoristas),
        Boolean(perm_trafegus),
        Boolean(perm_oportunidades_retorno),
        Boolean(perm_consulta_nfe),
        Boolean(perm_manutencao_posicoes),
        Boolean(perm_controle_canhotos),
        Boolean(perm_aprovar_viagens),
        ...EXTRA_PERMISSION_COLUMNS.map(column => req.body[column] === true),
        req.body.perfil_despesas || "colaborador", req.body.telemetria_motorista_id || null,
      ]
    );

    res.status(201).json({ usuario: rows[0] });
  } catch (error) {
    if (error.constraint === "usuarios_perfil_despesas_check") {
      return res.status(400).json({error: "Perfil motorista exige um motorista vinculado, sem acesso de administrador ou conferencia."});
    }
    if (error.constraint === "usuarios_motorista_telemetria_unique") {
      return res.status(409).json({error: "Este motorista ja esta vinculado a outro usuario."});
    }
    if (error.code === "23505") {
      return res.status(409).json({ error: "Login já está em uso." });
    }
    next(error);
  }
});

// PUT /api/usuarios/:id
usuariosRouter.put("/usuarios/:id", requireAdmin, validateBody(updateUserSchema), validateDriverLink, async (req, res, next) => {
  try {
    const { id } = req.params;
    const body = req.body;

    const FIELDS = [
      ...EXTRA_PERMISSION_COLUMNS,
      "perfil_despesas", "telemetria_motorista_id",
      "email", "numero", "admin", "ativo",
      "perm_diretoria", "perm_simulador", "perm_viagens", "perm_dre_empresarial", "perm_analise_frota",
      "perm_abastecimentos", "perm_precos_combustivel",
      "perm_faturamento_diario", "perm_comparativo_faturamento", "perm_lucro_viagens",
      "perm_custos_veiculos", "perm_manutencoes_veiculos", "perm_clientes",
      "perm_clientes_lucro", "perm_status_carga", "perm_pneus", "perm_multas_frota", "perm_settings", "perm_manutencao",
      "perm_automacoes_n8n",
      "perm_folgas_motoristas", "perm_trafegus", "perm_oportunidades_retorno", "perm_consulta_nfe",
      "perm_manutencao_posicoes", "perm_controle_canhotos", "perm_aprovar_viagens",
    ];
    const BOOL_FIELDS = new Set([
      ...EXTRA_PERMISSION_COLUMNS,
      "admin", "ativo",
      "perm_diretoria", "perm_simulador", "perm_viagens", "perm_dre_empresarial", "perm_analise_frota",
      "perm_abastecimentos", "perm_precos_combustivel",
      "perm_faturamento_diario", "perm_comparativo_faturamento", "perm_lucro_viagens",
      "perm_custos_veiculos", "perm_manutencoes_veiculos", "perm_clientes",
      "perm_clientes_lucro", "perm_status_carga", "perm_pneus", "perm_multas_frota", "perm_settings", "perm_manutencao",
      "perm_automacoes_n8n",
      "perm_folgas_motoristas", "perm_trafegus", "perm_oportunidades_retorno", "perm_consulta_nfe",
      "perm_manutencao_posicoes", "perm_controle_canhotos", "perm_aprovar_viagens",
    ]);

    const sets = [];
    const vals = [];
    let i = 1;

    if (body.login !== undefined) {
      sets.push(`login = $${i++}`);
      vals.push(String(body.login).trim().toLowerCase());
    }
    if (body.senha) {
      sets.push("trocar_senha = (perfil_despesas IN ('motorista','terceiro'))");
      sets.push(`senha = $${i++}`);
      vals.push(await bcrypt.hash(String(body.senha), 10));
    }
    for (const f of FIELDS) {
      if (body[f] !== undefined) {
        sets.push(`${f} = $${i++}`);
        vals.push(BOOL_FIELDS.has(f) ? Boolean(body[f]) : (body[f] || null));
      }
    }
    sets.push(`atualizado_em = $${i++}`);
    vals.push(new Date());

    if (sets.length === 1) {
      return res.status(400).json({ error: "Nenhum campo para atualizar." });
    }

    vals.push(id);
    const { rows } = await pool.query(
      `UPDATE ${tableName("usuarios")} SET ${sets.join(", ")}
       WHERE id = $${i} RETURNING ${COLS_RETORNO}`,
      vals
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: "Usuário não encontrado." });
    }

    res.json({ usuario: rows[0] });
  } catch (error) {
    if (error.constraint === "usuarios_perfil_despesas_check") {
      return res.status(400).json({error: "Perfil motorista exige um motorista vinculado, sem acesso de administrador ou conferencia."});
    }
    if (error.constraint === "usuarios_motorista_telemetria_unique") {
      return res.status(409).json({error: "Este motorista ja esta vinculado a outro usuario."});
    }
    if (error.code === "23505") {
      return res.status(409).json({ error: "Login já está em uso." });
    }
    next(error);
  }
});

// DELETE /api/usuarios/:id
usuariosRouter.delete("/usuarios/:id", requireAdmin, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (Number(id) === req.user.id) {
      return res.status(400).json({ error: "Não é possível excluir sua própria conta." });
    }
    const { rowCount } = await pool.query(
      `DELETE FROM ${tableName("usuarios")} WHERE id = $1`, [id]
    );
    if (rowCount === 0) {
      return res.status(404).json({ error: "Usuário não encontrado." });
    }
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

// Explicit selection, one transaction, never reset an existing driver's password.
usuariosRouter.post("/usuarios/importar-motoristas", requireAdmin, validateBody(z.object({
  driverIds:z.array(z.string().regex(/^[1-9][0-9]{0,18}$/)).min(1).max(500),
  initialPassword:z.string().min(8).max(72).refine(value=>Buffer.byteLength(value,"utf8")<=72),
}).strict()), async(req,res,next)=>{
  let client;
  try {
    const telemetry=await telemetryDrivers();
    const ids=[...new Set(req.body.driverIds)];
    const selected=ids.map(id=>telemetry.find(row=>row.id===id));
    if(selected.some(row=>!row?.nome?.trim())) return res.status(400).json({error:"Selecione motoristas com nome na telemetria."});
    const hash=await bcrypt.hash(req.body.initialPassword,10);
    client=await pool.connect(); await client.query("BEGIN");
    await client.query(`LOCK TABLE ${tableName("usuarios")} IN SHARE ROW EXCLUSIVE MODE`);
    const {rows:existing}=await client.query(`SELECT login,telemetria_motorista_id FROM ${tableName("usuarios")}`);
    const occupied=new Set(existing.map(row=>row.login.toLowerCase()));
    const linked=new Set(existing.map(row=>row.telemetria_motorista_id));
    const created=[], skipped=[];
    for(const row of selected) {
      if(linked.has(row.id)) {skipped.push(row.id);continue;}
      const login=driverLogin(row.nome,occupied);
      await client.query(`INSERT INTO ${tableName("usuarios")} (login,senha,admin,ativo,perfil_despesas,telemetria_motorista_id,perm_manutencao_plantao,perm_conferencia_manutencao,trocar_senha) VALUES ($1,$2,false,true,'motorista',$3,true,false,true)`,[login,hash,row.id]);
      created.push({id:row.id,nome:row.nome,login}); linked.add(row.id);
    }
    await client.query("COMMIT"); res.status(201).json({created,skipped});
  } catch(error) {if(client) await client.query("ROLLBACK");next(error);}
  finally {client?.release();}
});
