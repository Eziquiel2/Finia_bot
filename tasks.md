# Plano de Execução Sequencial — FINIA

**Objetivo:** Roteiro passo a passo para implementação do MVP do FINIA por um agente de desenvolvimento, seguindo a arquitetura definida em `design.md` e os requisitos de `specs.md`.

**Diretrizes para o Agente Executor:**
1. Execute as tarefas **estritamente na ordem listada** (cada fase depende da estabilidade da anterior).
2. Não avance de fase sem validar o **Critério de Aceite** da tarefa atual.
3. Nunca exponha segredos reais em código ou commits; utilize `.env.example`.
4. Toda regra financeira deve manipular valores inteiros em centavos (`amount_minor`).

---

## Fase 1: Fundação, Monorepo e Infraestrutura Local

- [x] **T-01: Inicializar estrutura do Monorepo**
  - **Ação:** Criar estrutura de pastas `apps/api`, `apps/worker`, `packages/domain`, `packages/database`, `packages/ai`, `packages/integrations`, `infrastructure` e `tests`. Configurar `pnpm-workspace.yaml`, `tsconfig.base.json` (strict mode) e scripts globais (`build`, `test`, `lint`, `dev`).
  - **Critério de Aceite:** `pnpm install` e `pnpm -r build` executam sem erros.

- [x] **T-02: Configurar Docker Compose e Variáveis de Ambiente**
  - **Ação:** Criar `infrastructure/docker-compose.yml` com serviço `postgres:16-alpine` (porta 5432, volume persistente e healthcheck). Criar `.env.example` documentando `DATABASE_URL`, `TELEGRAM_BOT_TOKEN`, `OPENAI_API_KEY`, `NODE_ENV` e `DEFAULT_TIMEZONE`.
  - **Critério de Aceite:** `docker compose -f infrastructure/docker-compose.yml up -d` sobe o banco saudável e acessível localmente.

- [x] **T-03: Configurar Logger Estruturado e Utilitários Base**
  - **Ação:** Criar módulo compartilhado de logging (ex.: `pino`) com sanitização de campos sensíveis (`token`, `apiKey`, `password`) e geração de `correlation_id`.
  - **Critério de Aceite:** Logs são emitidos em formato JSON legível sem vazar variáveis de ambiente.

---

## Fase 2: Camada de Dados (`packages/database`)

- [x] **T-04: Definir Schemas do Banco de Dados no Drizzle ORM**
  - **Ação:** Implementar as tabelas e enums conforme `design.md`: `users`, `telegram_identities`, `spaces`, `memberships`, `invitations`, `accounts`, `categories`, `financial_events`, `account_postings`, `expense_allocations`, `import_batches`, `import_rows`, `reconciliation_matches`, `telegram_updates`, `budgets` e `audit_logs`.
  - **Critério de Aceite:** Tipos TypeScript inferidos exportados corretamente; chaves estrangeiras, índices de unicidade (`telegram_user_id`, `update_id`) e constraints aplicados.

- [x] **T-05: Gerar Migrations e Script de Seed Inicial**
  - **Ação:** Configurar `drizzle.config.ts`, gerar a migration inicial SQL e criar script de seed (`pnpm db:seed`) populando categorias globais padrão (`Alimentação`, `Transporte`, `Mercado`, `Moradia`, `Lazer`, `Saúde`, `Salário`, `Outros`).
  - **Critério de Aceite:** `pnpm db:migrate` e `pnpm db:seed` rodam de forma idempotente em banco limpo.

---

## Fase 3: Domínio Central, Identidade e RBAC (`packages/domain`)

- [x] **T-06: Implementar Serviço de Identidade e Onboarding (`RF-01`, `RF-02`)**
  - **Ação:** Criar caso de uso `ensureUserOnboarded(telegramProfile)` que verifica `telegram_user_id`; se inexistente, cria em transação única o registro em `users`, `telegram_identities`, o espaço pessoal (`type: 'PERSONAL'`) e uma conta padrão (`Carteira`).
  - **Critério de Aceite:** Teste unitário/integração confirma criação automática no primeiro acesso e retorno idempotente nos acessos seguintes.

- [x] **T-07: Implementar Gestão de Espaços Compartilhados e Convites (`RF-03`, `RN-04`)**
  - **Ação:** Criar casos de uso para: criar espaço compartilhado (definindo criador como `ADMIN`), gerar convite com token único e expiração, aceitar convite (adicionando como `MEMBER`), listar espaços do usuário e revogar/remover membros.
  - **Critério de Aceite:** Convites expirados ou já utilizados são rejeitados; membros removidos perdem acesso imediatamente.

- [x] **T-08: Implementar Camada de Autorização RBAC (`RF-10`, `RN-03`, `RN-05`)**
  - **Ação:** Criar guardas/políticas de permissão verificando `space_id` e `user_id` antes de qualquer leitura ou escrita, garantindo isolamento total de espaços pessoais e bloqueio de edição de lançamentos alheios por `MEMBER`.
  - **Critério de Aceite:** Teste automatizado valida `CT-02` (Usuário B bloqueado ao tentar acessar espaço pessoal de A) e matriz RBAC da `specs.md`.

- [x] **T-09: Implementar Gestão de Contas e Categorias (`RF-05`)**
  - **Ação:** Criar serviços para cadastrar/listar contas financeiras do usuário (com suporte a `initial_balance_minor` opcional) e listar categorias globais + personalizadas do espaço.
  - **Critério de Aceite:** Usuários conseguem criar contas (ex.: `Nubank`, `Itaú`) e consultá-las apenas dentro dos limites de autorização.

---

## Fase 4: Núcleo Financeiro e Consultas (`packages/domain`)

- [x] **T-10: Implementar Registro de Eventos Financeiros e Alocações (`RN-06`, `RN-07`, `RN-14`)**
  - **Ação:** Criar caso de uso `recordFinancialEvent` que, em uma única transação ACID, insere o registro em `financial_events`, cria os impactos monetários em `account_postings`, registra a atribuição orçamentária em `expense_allocations` (suportando pagamento com conta privada para espaço compartilhado) e grava o histórico em `audit_logs`.
  - **Critério de Aceite:** Valores armazenados estritamente em centavos; compra paga por A no espaço "Casa" debita conta de A sem duplicar o total consolidado.

- [x] **T-11: Implementar Edição, Cancelamento e Desfazer (`RF-07`, `RN-12`)**
  - **Ação:** Criar casos de uso `updateFinancialEvent` e `cancelFinancialEvent` (soft-cancel alterando status para `CANCELLED` e anulando efeitos nos cálculos de saldo), gravando estado anterior e posterior em `audit_logs`.
  - **Critério de Aceite:** Teste valida `CT-09` (cancelamento atualiza totais e preserva histórico de auditoria).

- [x] **T-12: Implementar Transferências entre Contas (`RF-13`, `RN-10`)**
  - **Ação:** Implementar fluxo para `type: 'TRANSFER'`, gerando dois `account_postings` opostos (débito na origem, crédito no destino) sem criar `expense_allocations` de despesa/receita.
  - **Critério de Aceite:** Teste valida `CT-08` (saldos das contas mudam, mas totais de despesa e receita do mês permanecem inalterados).

- [x] **T-13: Implementar Motor de Consultas, Relatórios e Saldo Estimado (`RF-06`, `RN-13`)**
  - **Ação:** Criar consultas agregadas por período, categoria, conta e espaço (respeitando RBAC). Implementar cálculo de saldo da conta sinalizando `isEstimated: true` sempre que `initial_balance_minor` for nulo.
  - **Critério de Aceite:** Teste valida `CT-10` (saldo incompleto retorna flag/aviso de estimativa) e agrupamentos por categoria batem exatamente com os eventos ativos.

---

## Fase 5: Bot do Telegram e Integração com IA (`apps/api` & `packages/ai`)

- [x] **T-14: Configurar Servidor Fastify, Bot grammY e Idempotência (`RN-01`, `RN-18`)**
  - **Ação:** Inicializar bot `grammY` em modo `Long Polling`. Criar middleware inicial que consulta/insere `update_id` na tabela `telegram_updates` (ignorando updates repetidos) e injeta o contexto do usuário autenticado via `ensureUserOnboarded`.
  - **Critério de Aceite:** Teste valida `CT-01` (envio duplicado do mesmo `update_id` é ignorado) e comando `/start` responde com boas-vindas.

- [x] **T-15: Implementar Fluxos Estruturados de Comandos e Botões Inline**
  - **Ação:** Implementar comandos básicos (`/start`, `/espacos`, `/contas`, `/resumo`, `/ajuda`) e gerenciamento de estado conversacional em memória/banco para fluxos de criação de espaço, geração/aceite de convite e seleção de espaço ativo.
  - **Critério de Aceite:** Dois usuários distintos conseguem criar um espaço compartilhado e ingressar nele via convite diretamente pelo Telegram.

- [x] **T-16: Implementar Extrator Semântico com OpenAI Structured Outputs (`RF-04`, `RN-09`)**
  - **Ação:** Em `packages/ai`, definir `AiExtractionSchema` com Zod e implementar cliente OpenAI (`gpt-4o-mini`) com prompt delimitando `<user_input>` contra *Prompt Injection*. Implementar fallback amigável caso a API falhe ou dê timeout (`RNF-03`).
  - **Critério de Aceite:** Frases de teste (*"Gastei 42 no almoço"*, *"Recebi 2000 de salário"*, *"Quanto gastei no mercado?"*) retornam JSON validado pelo Zod sem inventar dados ausentes.

- [x] **T-17: Conectar Orquestrador de Conversa, Ambiguidades e Botões de Ação (`CT-03`, `CT-04`)**
  - **Ação:** Integrar saída da IA ao domínio:
    - Se houver campos ausentes ou ambiguidade de espaço/conta (`CT-04`), armazenar rascunho na sessão e perguntar via botões inline antes de gravar.
    - Se dados estiverem completos (`CT-03`), persistir lançamento e responder com resumo + botões inline `[✏️ Editar]` e `[↩️ Desfazer]`.
    - Se intenção for `QUERY_SUMMARY`, executar consulta no domínio e formatar resposta.
  - **Critério de Aceite:** Fluxo ponta a ponta funciona no Telegram para registrar, consultar, editar e desfazer lançamentos por linguagem natural.

---

## Fase 6: Importação CSV/OFX e Conciliação (`packages/integrations` & `apps/worker`)

- [x] **T-18: Implementar Parsers e Normalizadores de OFX e CSV (`RF-08`, `RN-16`)**
  - **Ação:** Em `packages/integrations`, construir:
    - Parser OFX extraindo `<FITID>`, `<DTPOSTED>`, `<TRNAMT>` e `<MEMO>/<NAME>`.
    - Parser CSV flexível suportando `;` e `,`, datas `DD/MM/YYYY` ou `YYYY-MM-DD`, valores em centavos e geração de `fingerprint` SHA-256 contextual (incluindo índice de ocorrência no dia para não colidir compras iguais `RN-17`).
    - Marcação de linhas corrompidas como `INVALID` sem abortar o arquivo.
  - **Critério de Aceite:** Fixtures de `.ofx` e `.csv` (incluindo casos com linhas inválidas e compras duplicadas no mesmo dia) são parseadas corretamente.

- [x] **T-19: Implementar Motor de Staging, Deduplicação e Conciliação (`RF-09`, `RN-15`, `RN-19`)**
  - **Ação:** Criar serviço que salva o lote em `import_batches` (`status: 'STAGING'`) e classifica cada `import_row` em:
    - `DUPLICATE`: mesmo `FITID` ou `fingerprint` já importado na conta.
    - `AMBIGUOUS`: lançamento manual (`TELEGRAM_TEXT`) não conciliado na mesma conta/espaço com mesmo `amount_minor` e data dentro de $\pm 2$ dias.
    - `NEW`: demais linhas válidas.
  - **Critério de Aceite:** Testes validam `CT-05` (reimportação de OFX marcada como duplicada) e `CT-06` (match com gasto manual sugerido como ambíguo).

- [x] **T-20: Implementar Commit Atômico de Lote e Fluxo de Prévia no Telegram (`RN-20`, `CT-07`)**
  - **Ação:** Criar handler no bot para recebimento de documentos `.csv`/`.ofx` (validando tamanho $\le 5\text{ MB}$ e permissão RBAC), exibindo resumo da prévia com botões `[✅ Confirmar Novos]`, `[🔗 Revisar Conciliações]` e `[❌ Cancelar]`. Implementar transação atômica de efetivação gravando eventos, `reconciliation_matches` e `audit_logs`.
  - **Critério de Aceite:** Lotes pendentes não afetam saldos; confirmação persiste todos os itens aprovados atomicamente e exibe resumo final.

---

## Fase 7: Recursos P1, Testes de Aceitação e Documentação Final

- [x] **T-21: Implementar Requisitos P1 (Orçamentos e Exportação CSV) (`RF-11`, `RF-12`)**
  - **Ação:**
    - Criar cadastro de limite mensal por categoria (`budgets`) e verificação de alerta após cada nova despesa (emitindo aviso no chat se atingir 80% ou 100%).
    - Criar comando `/exportar` que gera arquivo `.csv` temporário com os lançamentos autorizados do espaço e envia como documento no Telegram.
  - **Critério de Aceite:** Alertas disparam ao ultrapassar o teto configurado; arquivo CSV exportado abre corretamente com valores formatados.

- [x] **T-22: Executar Suíte Completa de Testes de Aceitação (`CT-01` a `CT-10`)**
  - **Ação:** Escrever e rodar suíte automatizada (Vitest) cobrindo todos os 10 casos de teste obrigatórios da `specs.md`, usando fixtures de frases e arquivos CSV/OFX fictícios.
  - **Critério de Aceite:** 100% dos testes `CT-01` a `CT-10` passando sem falhas.

- [x] **T-23: Finalizar `README.md` e Roteiro de Demonstração**
  - **Ação:** Atualizar `README.md` na raiz com instruções claras de setup local (Docker, variáveis de ambiente, migrations, execução do bot), exemplos de comandos/frases e checklist para a apresentação acadêmica.
  - **Critério de Aceite:** Um desenvolvedor consegue clonar o repositório e executar o projeto do zero seguindo apenas o `README.md`.