# Sincronização de troca de óleo da OS externa

Aplicar `092_manutencao_os_erp.sql` antes de iniciar a API. A API consulta o ERP
a cada cinco minutos e imediatamente antes do envio real dos alertas de manutenção.
A sincronização não envia mensagens. O agendamento de mensagens continua no n8n.
Falha de sincronização interrompe o envio, evitando usar vencimentos desatualizados.
Prévias de alertas não importam OS nem alteram dados.

A primeira execução cria uma linha de base de todas as OS já existentes, sem
alterar manutenções. Somente novas chaves de OS após essa execução são importadas.
Chave composta: empresa, série, número e fornecedor. OS antigas editadas não são
importadas; corrigir esses casos manualmente. OS novas incompletas são reavaliadas.

Exige serviço explicitamente descrito como troca de óleo (inclusive “TROCAR ÓLEO”),
placa, data não futura e KM positivo. Não considera compra de óleo, complemento,
filtro, óleo de câmbio/diferencial ou serviços genéricos de revisão como troca do motor.
Exige plano ativo por KM cujo título identifique troca de óleo na mesma placa.
Planos chamados apenas “Revisão Volvo”, por exemplo, precisam de identificação
explícita para entrar nesta rotina. OS com troca para múltiplas placas fica pendente,
pois o ERP fornece apenas um KM no cabeçalho. Não presume troca dos filtros.

Grava histórico com referência à OS e usuário de auditoria `integracao-os-erp`;
recalcula próximo KM como KM do serviço + intervalo cadastrado, mantendo o odômetro
atual e protegendo contra datas/KMs inferiores aos da última manutenção.
Registro e confirmação de importação estão na mesma transação; trava de banco
impede duplicação entre instâncias. Correções de OS já importadas exigem revisão
manual, para não substituir silenciosamente manutenção já registrada.

Consultar `manutencao_os_erp` para estados, motivos de pendência e IDs de histórico;
`manutencao_os_erp_estado` guarda início e última execução bem-sucedida. Erros ficam
no log da API. `MAINTENANCE_ERP_SYNC_ENABLED=false` desliga a varredura periódica;
a atualização antes dos alertas permanece obrigatória. Ambiente read-only não grava.

## Conferência de produtos da OS externa

A migração `096_manutencao_produtos_erp.sql` deve ser aplicada antes da versão
que inclui a conferência: `node scripts/apply-maintenance-products.mjs`.
O script aplica somente essa migração, com checksum e transação.

Em Manutenção preventiva → Lançamentos da OS externa, a consulta lê os 11
produtos mapeados para RXO6C18 (Cummins) e RXW7J14, RYI6H21, RAA8G18,
RAA8G58 (MAN). Usa placa do item, data de entrada/emissão e KM do cabeçalho.
OS com placas diferentes, quantidade não positiva, data inválida ou KM ausente
não podem ser confirmadas. Nenhuma escrita é feita no ERP.

Esta primeira fase exige conferência humana da substituição efetiva e da
conclusão do plano escolhido. Compra ou complemento de óleo não é troca.
Não há confirmação automática por código de produto. A consulta inclui antigos
lançamentos; eles nunca alteram referências sem confirmação. Sem plano adequado,
o item pode ir somente ao histórico; nenhum intervalo é criado por inferência.
Filtros de combustível/separador/óleo oferecem os planos intermediários da placa;
a confirmação exige que aquela troca conclua a manutenção do plano escolhido.

Cada item tem chave de empresa, série, OS, fornecedor e sequência. A confirmação
reconsulta o ERP, compara o snapshot, usa a mesma trava da sincronização de óleo,
registra autor e histórico e altera somente o plano escolhido em uma transação.
A OS não atualiza o mesmo plano duas vezes, mesmo cruzando importação por serviço
e por produto. Itens adicionais podem ser registrados somente no histórico.
Fontes alteradas após confirmação são sinalizadas para revisão, sem reimportação.
O odômetro atual não é alterado e as notificações continuam no fluxo existente.
