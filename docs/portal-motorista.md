# Minha viagem

Tela: `/#/minha-viagem`. Disponível para administradores, motoristas e terceiros.

## Testar

1. Como administrador, abra **Minha viagem**, escolha uma viagem ativa e alterne a prévia entre frota e terceiro. A prévia não grava despesas.
2. Em **Usuários**, importe/cadastre um motorista da telemetria ou cadastre uma conta com perfil **Terceiro — somente itinerário**. Contas novas desses perfis devem trocar a senha inicial.
3. Para a frota, a telemetria confirma a placa. A lista e a consulta individual buscam as viagens ativas de frota com essa placa. Sem confirmação, o sistema bloqueia o roteiro e os custos.
4. Para terceiros, o administrador vincula a conta a uma viagem ativa de terceiro. Enquanto ela estiver ativa, a conta também vê viagens de terceiro da mesma placa sem responsável definido. Viagens atribuídas a outra conta ficam excluídas.
5. O portal consulta as entregas no ERP ao carregar a lista e verifica novamente a cada dois minutos enquanto estiver visível e sem formulário aberto. A rotina existente considera manifesto encerrado ou quitação integral. A viagem sai da lista quando todas as cargas estão entregues.

Em **Custos**, o motorista vê até 50 lançamentos próprios da placa confirmada. Pode abrir abastecimento e manutenção mesmo sem roteiro ativo. O abastecimento exige viagem ERP e leitura de quilometragem pela telemetria. A tela usa o formulário de Despesas, com fotos, justificativa e rascunho por placa, viagem e categoria. A API valida a placa ao salvar e registra a viagem do portal quando selecionada.

Administradores podem abrir **Consultar e corrigir despesas** para pesquisar a placa em Despesas. Expanda o veículo e abra os detalhes para editar um lançamento pendente. Para corrigir valor, use a ação específica com justificativa. A prévia do portal não envia despesas.

## Operação

Na programação de viagem, selecione a conta após escolher o motorista e a placa. Se houver vínculo explícito, a conta da frota também deve coincidir com ele. Consulte **Acompanhar motoristas** em Cargas e Viagens para ver o andamento. O painel aberto atualiza a cada minuto.

O motorista pode confirmar chegada, descarga e conclusão ou informar um problema. A localização é opcional. As confirmações não encerram a viagem no ERP. Nas entregas, selecione o CT-e correspondente para enviar a foto. Em **Controle de canhotos**, abra **Fotos enviadas pelos motoristas** para aceitar a imagem ou solicitar outra. Localize as notas e faça a baixa separadamente.

Os avisos aparecem dentro do portal. Abra o roteiro com internet antes de sair. Com sessão válida, o aparelho pode reabrir roteiros consultados nas últimas 24 horas. Use um aparelho individual e sincronize antes de sair da conta. Ao sair, o sistema limpa os roteiros locais e preserva os envios pendentes para o próximo acesso da mesma conta. Limpar os dados do navegador remove os envios locais.

Mantenha o portal aberto ao reconectar e confira os itens pendentes. A API revalida os acessos e a viagem ativa. Se a viagem encerrar ou mudar antes do envio, fale com o escritório antes de descartar os dados. Para instalar em um celular, use HTTPS e a opção de instalação do navegador.

## Banco e localhost

Execute `node scripts/apply-driver-portal.mjs` para a migração 099 e depois `node scripts/apply-driver-portal.mjs --paradas` para a 100. Cada execução usa transação e verifica o checksum. Não cria contas, vínculos ou despesas de exemplo.

No ambiente de teste desta sessão, o frontend usa a porta 5173 e o backend a porta 3334, porque 3333 pertence a outro projeto. Inicie Vite com `VITE_API_PROXY=http://127.0.0.1:3334` e a API com `PORT=3334`. O padrão do Vite continua sendo a porta 3333 quando não há override.
