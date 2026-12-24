ALTER TABLE manutencao_plantao ADD COLUMN IF NOT EXISTS subtipo TEXT NOT NULL DEFAULT '';
ALTER TABLE manutencao_plantao DROP CONSTRAINT IF EXISTS manutencao_plantao_subtipo_check;
ALTER TABLE manutencao_plantao ADD CONSTRAINT manutencao_plantao_subtipo_check CHECK (
  subtipo = ''
  OR (servico = 'Outros' AND subtipo IN ('Agenciamento de carga', 'ICMS', 'Estacionamento', 'Pedágio'))
  OR (servico = 'Manutenção' AND subtipo IN ('Borracharia', 'Mecânica', 'Elétrica'))
);
