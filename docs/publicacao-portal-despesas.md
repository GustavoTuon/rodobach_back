# Publicação do portal e das despesas

## Antes de trocar a versão

1. Confirme a branch usada pelo Easypanel, a imagem anterior de cada serviço e o backup do banco da aplicação. Prepare as duas imagens mantendo a versão atual atendendo.
2. No ambiente da nova API, com a configuração do banco de destino, execute `node scripts/check-portal-release.mjs`. A verificação é somente leitura. Ela confere as cinco migrações, os checksums e as colunas usadas pela API.
3. Se houver divergência, investigue antes de prosseguir. Se houver uma migração ausente, confirme que os objetos também estão ausentes e execute somente o comando correspondente. A API não aplica migrações na inicialização.

| Ordem | Comando |
| --- | --- |
| 097 | `node scripts/apply-driver-onboarding.mjs` |
| 098 | `node scripts/apply-viagem-itinerario.mjs` |
| 099 | `node scripts/apply-driver-portal.mjs` |
| 100 | `node scripts/apply-driver-portal.mjs --paradas` |
| 101 | `node scripts/apply-driver-portal.mjs --devolucoes` |

As alterações de tabela e os índices podem aguardar ou bloquear gravações. Prefira um período de pouco movimento. Em caso de timeout, verifique o bloqueio antes de repetir o comando. Cada script usa uma transação e limita o tempo de espera. Repita a verificação e prossiga apenas com código de saída zero.

## Troca e validação

Publique primeiro a API. Se a infraestrutura permitir, inicie a nova instância antes de remover a antiga e aguarde a verificação de saúde antes de rotear o tráfego. Mantenha os agendadores em uma única instância. Configure tempo de encerramento superior a 30 segundos para permitir que as requisições em curso terminem.

Confira `/health` para o processo e `/api/health` para o banco da aplicação. Verifique login, listagem do Plantão e uma consulta de documento por placa. O ERP e a telemetria precisam de validação separada. Publique o frontend depois da API e confira filtros, portal e notificações.

Se houver erros, volte à imagem anterior do frontend e depois da API, preservando as tabelas, as colunas e os dados gravados. Antes de reativar uma API antiga, restrinja o acesso de contas novas que dependem dos controles de primeiro acesso e dos perfis do portal.
