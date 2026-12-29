# Auditoria e documentos de reembolso

Antes de publicar o backend, aplicar pelo processo de migrações, no schema da
aplicação, `103_carga_historico_valores.sql` e `104_auditoria_cargas_viagens.sql`.
Não aplicar no banco do ERP. As migrações não foram aplicadas em produção nesta tarefa.

- Reembolso aceita CT-e normal, complementar e orçamento ativo, mantendo placa,
  empresa, série e período. A baixa do documento vinculado continua vindo do ERP.
- Auditoria de cargas e viagens registra usuário, data, antes e depois na mesma
  transação. Inclui cadastro, edição, documentos, itinerário, vínculos e exclusão.
- Despesas aproveitam o histórico existente e passam a oferecer consulta geral
  paginada. Motoristas só consultam seus próprios lançamentos.
- O frontend mostra os campos alterados e os valores anteriores e novos. A consulta
  geral inclui registros excluídos; não há endpoint de edição/exclusão da auditoria.

O novo histórico não reconstrói alterações anteriores à ativação. Alterações
diretas no ERP e sincronizações automáticas de entrega não são registradas por
esta auditoria de ações de usuários.

Validação: testes de interface, permissões, paginação e persistência; fluxos SQL
em tabelas temporárias com rollback; build do frontend e lint dos arquivos alterados.
