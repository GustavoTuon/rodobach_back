ALTER TABLE manutencao_plantao ADD COLUMN pendencia_devolucao jsonb;
CREATE INDEX manutencao_plantao_devolucao_aberta ON manutencao_plantao (id)
  WHERE excluido_em IS NULL AND pendencia_devolucao->>'status' = 'open';
