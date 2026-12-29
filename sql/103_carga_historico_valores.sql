-- No backfill: earlier values and authors cannot be reconstructed reliably.
CREATE TABLE IF NOT EXISTS carga_historico_valores (
  id BIGSERIAL PRIMARY KEY,
  carga_id BIGINT NOT NULL,
  valor_anterior NUMERIC(18,2),
  valor_novo NUMERIC(18,2) NOT NULL,
  usuario_id BIGINT,
  usuario_login TEXT,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS carga_historico_valores_carga_idx
  ON carga_historico_valores (carga_id, id DESC);
