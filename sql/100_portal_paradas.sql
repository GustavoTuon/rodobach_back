CREATE TABLE portal_parada_eventos (
  id uuid PRIMARY KEY,
  ordem bigserial UNIQUE NOT NULL,
  viagem_id bigint NOT NULL,
  carga_id bigint NOT NULL,
  parada text NOT NULL,
  usuario_id integer NOT NULL,
  usuario_login text NOT NULL,
  situacao text NOT NULL CHECK (situacao IN ('cheguei','descarga','concluida','problema','canhoto')),
  relato text,
  ocorrido_em timestamptz NOT NULL,
  recebido_em timestamptz DEFAULT now() NOT NULL,
  latitude double precision, longitude double precision,
  documento jsonb, foto text, viagem_numero text, placa text,
  revisao text CHECK (revisao IN ('aceito','devolvido')),
  revisado_por text, revisado_em timestamptz, motivo text,
  CHECK ((situacao='canhoto')=(foto IS NOT NULL AND documento IS NOT NULL))
);
CREATE INDEX portal_eventos_viagem ON portal_parada_eventos(viagem_id,parada,ordem DESC);
CREATE INDEX portal_eventos_fotos ON portal_parada_eventos(ordem DESC) WHERE situacao='canhoto';
ALTER TABLE manutencao_plantao ADD COLUMN portal_devolucao text;
