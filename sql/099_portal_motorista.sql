ALTER TABLE usuarios DROP CONSTRAINT usuarios_perfil_despesas_check;
ALTER TABLE usuarios ADD CONSTRAINT usuarios_perfil_despesas_check CHECK (
  (perfil_despesas='colaborador' AND telemetria_motorista_id IS NULL)
  OR (perfil_despesas='motorista' AND telemetria_motorista_id ~ '^[1-9][0-9]{0,18}$'
    AND telemetria_motorista_id IS NOT NULL AND admin IS FALSE AND perm_conferencia_manutencao IS FALSE)
  OR (perfil_despesas='terceiro' AND telemetria_motorista_id IS NULL AND admin IS FALSE AND perm_conferencia_manutencao IS FALSE)
);
ALTER TABLE viagens_v2 ADD COLUMN motorista_usuario_id INTEGER REFERENCES usuarios(id);
CREATE INDEX viagens_v2_motorista_usuario_idx ON viagens_v2(motorista_usuario_id);
ALTER TABLE manutencao_plantao ADD COLUMN viagem_portal_id BIGINT REFERENCES viagens_v2(id) ON DELETE SET NULL;
CREATE INDEX manutencao_plantao_viagem_portal_idx ON manutencao_plantao(viagem_portal_id, usuario_id);
CREATE TABLE viagem_portal_vinculo_historico (
  id BIGSERIAL PRIMARY KEY, viagem_id BIGINT NOT NULL REFERENCES viagens_v2(id) ON DELETE CASCADE,
  usuario_anterior_id INTEGER, usuario_novo_id INTEGER, alterado_por INTEGER NOT NULL REFERENCES usuarios(id),
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
