# Subtipos de despesa

A API aceita `subtype` nos lançamentos. As categorias principais e os serviços de manutenção legados permanecem compatíveis.

- `Outros`: Agenciamento de carga, ICMS, Estacionamento e Pedágio.
- `Manutenção`: Borracharia, Mecânica e Elétrica.
- `subtype: ""`: descrição livre em `note`.

O campo é persistido em `manutencao_plantao.subtipo` e incluído no histórico de auditoria. Clientes antigos que omitem `subtype` preservam o valor existente ao editar a mesma categoria; trocar a categoria limpa o subtipo anterior.

## Publicação

Aplicar `sql/102_despesa_subtipo.sql` pelo processo de migração do backend antes de disponibilizar a nova versão da API. A migração adiciona a coluna com valor vazio para registros existentes e valida as combinações de categoria e subtipo. Publicar o frontend depois do backend, pois a API anterior não aceita o novo campo.

As verificações automatizadas cobrem envio, edição, auditoria com banco simulado, rascunhos, descrição livre, listagem, busca, exportação e navegação após salvar CT-e. A migração ainda precisa ser validada no banco do ambiente de publicação; os testes locais não alteram esse banco.
