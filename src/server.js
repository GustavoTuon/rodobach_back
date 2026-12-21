import {maintenanceProductsRouter} from './routes/maintenanceProducts.js';
import { startAnttMonitor } from "./services/anttMonitor.js";
import { minhaViagemRouter } from './routes/minhaViagem.js';
import {driverAdvancesRouter} from './routes/driverAdvances.js';
import cors from "cors";
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import pinoHttp from "pino-http";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { runMigrations } from "./db/migrate.js";
import { pool } from "./db/pool.js";
import { requireAuth } from "./middleware/auth.js";
import { requireRoutePermission } from "./middleware/permissions.js";
import { requireAdmin } from "./middleware/requireAdmin.js";
import { enforceReadOnly } from "./middleware/readOnly.js";
import {startMaintenanceErpSync} from './services/maintenanceErpSync.js';
import { errorHandler } from "./middleware/errorHandler.js";
import { auditMutation } from "./services/auditService.js";
import { logger, loggerOptions } from "./logger.js";
import { authRouter } from "./routes/auth.js";
import { financeiroRouter } from "./routes/financeiro.js";
import { freteRouter } from "./routes/frete.js";
import { localidadesRouter } from "./routes/localidades.js";
import { usuariosRouter } from "./routes/usuarios.js";
import {colaboradoresRouter} from './routes/colaboradores.js';
import {notasRouter} from './routes/notas.js';
import { viagensRouter } from "./routes/viagens.js";
import { cargasViagensV2Router } from "./routes/cargasViagensV2.js";
import { precoCargaErpV2Router } from "./routes/precoCargaErpV2.js";
import { pneusRouter } from "./routes/pneus.js";
import { manutencaoRouter } from "./routes/manutencao.js";
import { manutencaoPlantaoRouter } from "./routes/manutencaoPlantao.js";
import { consultaViagensRouter } from "./routes/consultaViagens.js";
import { tripControlRouter } from "./routes/tripControl.js";
import { whatsappRouter } from "./routes/whatsapp.js";
import { conducaoRouter } from "./routes/conducao.js";
import { automacoesRouter } from "./routes/automacoes.js";
import { abastecimentoAcordosRouter } from "./routes/abastecimentoAcordos.js";
import { statusCargaRouter } from "./routes/statusCarga.js";
import { trafegusRouter } from "./routes/trafegus.js";
import { oportunidadesRetornoRouter } from "./routes/oportunidadesRetorno.js";
import { folgasMotoristasRouter } from "./routes/folgasMotoristas.js";
import { consultaCteRouter } from "./routes/consultaCte.js";
import { canhotosRouter } from "./routes/canhotos.js";
import { multasFrotaRouter } from "./routes/multasFrota.js";
import { maintenanceIntegrationRouter } from './routes/maintenanceIntegration.js';
import { startEmptyVehicleAlertScheduler } from "./services/statusCargaAlertaService.js";
import { startDailyOdometerCollector } from "./services/dailyOdometer.js";

import { comprasRouter, comprasPublicRouter } from './routes/compras.js';

export const app = express();
app.set("trust proxy", config.trustProxyHops);

app.disable("x-powered-by");
app.use(pinoHttp({ logger, serializers: loggerOptions.serializers, genReqId: () => randomUUID() }));
app.use(helmet({ contentSecurityPolicy: false }));
// Includes authentication, downloads and error responses.
app.use("/api", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    if ((!config.isProduction && isLocalhost) || config.frontendOrigins.includes(origin)) {
      return callback(null, true);
    }
    callback(new Error(`Origin not allowed: ${origin}`));
  },
}));
app.use("/api/manutencao-plantao", express.json({ limit: "6mb" }));
app.use("/api/frota/colaboradores", express.json({ limit: "5mb" }));
app.use(express.json({ limit: "2mb" }));
app.use(["/api/auth/login", "/api/auth/change-password"], rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Muitas tentativas de login. Tente novamente mais tarde." },
}));

// ── Rotas públicas ────────────────────────────────────────────────────────────
app.get("/", (_req, res) => {
  res.json({ ok: true, service: "rodobach-api" });
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "rodobach-api" });
});

app.get("/api/health", async (_req, res) => {
  try {
    const { rows } = await pool.query("SELECT NOW() AS now");
    res.json({ ok: true, database: true, now: rows[0].now });
  } catch (error) {
    logger.warn({ code: error.code }, "Falha no health check do banco");
    res.status(503).json({ ok: false, database: false });
  }
});

app.get("/api/health/viagens", requireAuth, requireAdmin, async (_req, res) => {
  try {
    const { rows: dbTime } = await pool.query("SELECT NOW() AS now");
    const { rows: tables } = await pool.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = $1
        AND table_name IN ('cadastro_cotacao_frete', 'cadastro_cotacao_frete_rotas')
    `, [config.db.schema]);
    const tableNames = tables.map(r => r.table_name);
    const allTables = tableNames.includes("cadastro_cotacao_frete") && tableNames.includes("cadastro_cotacao_frete_rotas");
    res.json({
      ok: allTables,
      database: true,
      now: dbTime[0].now,
      tablesFound: tableNames,
      hint: allTables ? null : "Execute POST /api/admin/migrate para criar as tabelas.",
    });
  } catch (error) {
    res.status(503).json({ ok: false, database: false, ...(config.isProduction ? {} : { error: error.message }) });
  }
});

// Autenticação (login não requer token)
app.use("/api", authRouter);
app.use("/api", comprasPublicRouter);
// Dedicated machine credential, limited to maintenance; no user session required.
app.use('/api/integracoes/n8n/manutencao', rateLimit({windowMs:60000,limit:6,standardHeaders:true,legacyHeaders:false}));
app.use('/api', maintenanceIntegrationRouter);

// ── Rotas protegidas (JWT obrigatório a partir daqui) ─────────────────────────
app.use("/api", requireAuth);
app.use("/api", auditMutation);
app.use("/api", requireRoutePermission);
app.use("/api", enforceReadOnly);
app.use("/api", rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  keyGenerator: req => String(req.user.id),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  skip: req => !["GET", "HEAD"].includes(req.method),
  message: { error: "Muitas consultas. Aguarde um minuto antes de tentar novamente." },
}));

app.post("/api/admin/migrate", requireAdmin, async (_req, res, next) => {
  try {
    await runMigrations();
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.use("/api", comprasRouter);
app.use("/api", freteRouter);
app.use("/api", localidadesRouter);
app.use("/api", financeiroRouter);
app.use('/api',driverAdvancesRouter);
app.use("/api", viagensRouter);
app.use("/api", cargasViagensV2Router);
app.use('/api', minhaViagemRouter);
app.use("/api", precoCargaErpV2Router);
app.use("/api", usuariosRouter);
app.use('/api',notasRouter);
app.use('/api',colaboradoresRouter);
app.use("/api", pneusRouter);
app.use("/api", maintenanceProductsRouter);
app.use("/api", manutencaoRouter);
app.use("/api", manutencaoPlantaoRouter);
app.use("/api", consultaViagensRouter);
app.use("/api", tripControlRouter);
app.use("/api", whatsappRouter);
app.use("/api", conducaoRouter);
app.use("/api", automacoesRouter);
app.use("/api", abastecimentoAcordosRouter);
app.use("/api", statusCargaRouter);
app.use("/api", trafegusRouter);
app.use("/api", oportunidadesRetornoRouter);
app.use("/api", folgasMotoristasRouter);
app.use("/api", consultaCteRouter);
app.use("/api", canhotosRouter);
app.use("/api", multasFrotaRouter);

// ── Handlers de erro ─────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: `Rota nao encontrada: ${req.method} ${req.path}` });
});

app.use(errorHandler);

export function startServer() {
  return app.listen(config.port, config.host, () => {
    startAnttMonitor();
    logger.info({ port: config.port }, "Rodobach API iniciada");
    startMaintenanceErpSync();
    if (!config.readOnly && process.env.KM_DIARIO_ENABLED !== 'false') startDailyOdometerCollector();
    if (config.runSchedulers && !config.readOnly) {
      startEmptyVehicleAlertScheduler();
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const server = startServer();
  // Let active requests finish before the container is removed.
  process.once("SIGTERM", () => {
    const deadline = setTimeout(() => process.exit(1), 30000);
    deadline.unref();
    server.close(() => process.exit(0));
  });
}
