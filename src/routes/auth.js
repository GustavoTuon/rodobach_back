import { z } from "zod";
import bcrypt from "bcryptjs";
import express from "express";
import jwt from "jsonwebtoken";
import { config, tableName } from "../config.js";
import { pool } from "../db/pool.js";
import { requireAuth } from "../middleware/auth.js";
import { publicUser, sessionVersion } from "../services/userSession.js";
import { loginSchema, validateBody } from "../middleware/validate.js";

export const authRouter = express.Router();

// POST /api/auth/login
authRouter.post("/auth/login", validateBody(loginSchema), async (req, res, next) => {
  try {
    const { login, senha } = req.body;
    if (!login || !senha) {
      return res.status(400).json({ error: "Login e senha são obrigatórios." });
    }

    const { rows } = await pool.query(
      `SELECT * FROM ${tableName("usuarios")} WHERE login = $1 AND ativo = true`,
      [String(login).trim().toLowerCase()]
    );

    const user = rows[0];
    if (!user || !(await bcrypt.compare(String(senha), user.senha))) {
      return res.status(401).json({ error: "Credenciais inválidas." });
    }

    const profile = publicUser(user);
    const token = jwt.sign({ id: user.id, sessionVersion: sessionVersion(user) }, config.jwtSecret, { expiresIn: config.jwtExpiresIn });
    res.json({ token, user: profile });
  } catch (error) { next(error); }
});

authRouter.get("/auth/me", requireAuth, (req, res) => {
  res.json({ user: req.user });
});

const passwordSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(8).max(72).refine(value => Buffer.byteLength(value, "utf8") <= 72),
}).strict();
authRouter.post("/auth/change-password", requireAuth, validateBody(passwordSchema), async (req,res,next) => {
  try {
    if (req.user.readOnly) return res.status(403).json({error:"Conta em modo consulta."});
    const {rows:[user]} = await pool.query(`SELECT * FROM ${tableName("usuarios")} WHERE id=$1 AND ativo=true`,[req.user.id]);
    if (!user || !(await bcrypt.compare(req.body.currentPassword,user.senha))) return res.status(400).json({error:"Senha atual incorreta."});
    if (await bcrypt.compare(req.body.newPassword,user.senha)) return res.status(400).json({error:"Escolha uma senha diferente da inicial."});
    const hash = await bcrypt.hash(req.body.newPassword,10);
    const {rows:[updated]} = await pool.query(`UPDATE ${tableName("usuarios")} SET senha=$2,trocar_senha=false,atualizado_em=NOW() WHERE id=$1 AND senha=$3 RETURNING *`,[user.id,hash,user.senha]);
    if (!updated) return res.status(409).json({error:"Senha alterada em outra sessão. Entre novamente."});
    const token=jwt.sign({id:updated.id,sessionVersion:sessionVersion(updated)},config.jwtSecret,{expiresIn:config.jwtExpiresIn});
    res.json({token,user:publicUser(updated)});
  } catch(error) {next(error);}
});
