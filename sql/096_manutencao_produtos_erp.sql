CREATE TABLE manutencao_produtos_erp (
  chave text PRIMARY KEY,
  origem jsonb NOT NULL,
  fingerprint text NOT NULL,
  automacao_id integer REFERENCES automacao_mensagem_manutencao(id),
  registro_id bigint NOT NULL REFERENCES historico_manutencao_veiculo(id),
  confirmado_por integer REFERENCES usuarios(id),
  confirmado_em timestamptz NOT NULL DEFAULT now()
);
