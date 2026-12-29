CREATE TABLE IF NOT EXISTS operacao_historico (
  id BIGSERIAL PRIMARY KEY,
  entidade TEXT NOT NULL CHECK (entidade IN ('carga','viagem')),
  registro_id BIGINT NOT NULL,
  evento TEXT NOT NULL,
  usuario_id BIGINT,
  usuario_login TEXT,
  ocorrido_em TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  antes JSONB,
  depois JSONB
);
CREATE INDEX IF NOT EXISTS operacao_historico_registro_idx
  ON operacao_historico (entidade,registro_id,id DESC);
