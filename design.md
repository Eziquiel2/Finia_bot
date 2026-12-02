# Documento de Arquitetura e Design Técnico — FINIA

**Versão:** 1.0  
**Estilo Arquitetural:** Monólito Modular (TypeScript)  
**Infraestrutura Alvo:** Execução Local (Docker Compose) com suporte opcional a VM + Coolify  

---

## 1. Visão Geral da Arquitetura

O **FINIA** adota uma arquitetura de **Monólito Modular** em Node.js com TypeScript. Essa escolha minimiza a complexidade operacional para o escopo acadêmico, mantendo separação rigorosa de responsabilidades entre a camada de transporte (Telegram), orquestração de estado, interpretação por IA, regras de domínio financeiro e persistência relacional.

### 1.1 Diagrama de Componentes (Alto Nível)

```text
+-------------------------------------------------------------------+
|                        TELEGRAM BOT API                           |
|                 (Mensagens de Texto e Arquivos)                   |
+---------------------------------+---------------------------------+
                                  | Long Polling (Dev) / Webhook (Prod)
                                  v
+-------------------------------------------------------------------+
|                    APPS/API (Fastify + grammY)                    |
|  - Autenticação por telegram_user_id                              |
|  - Deduplicação de updates (telegram_updates)                     |
|  - Gerenciamento de sessão e estado conversacional                |
+----------------+---------------------------------+----------------+
                 |                                 |
                 v                                 v
+---------------------------------+ +-------------------------------+
|       PACKAGES/AI (OpenAI)      | |  PACKAGES/INTEGRATIONS        |
|  - Extração de intenção (JSON)  | |  - Parsers CSV e OFX          |
|  - Structured Outputs (Zod)     | |  - Normalização de linhas     |
|  - Sem acesso direto ao banco   | |  - Geração de Fingerprints    |
+----------------+----------------+ +---------------+---------------+
                 |                                  |
                 +-----------------+----------------+
                                   v
+-------------------------------------------------------------------+
|                   PACKAGES/DOMAIN (Core Business)                 |
|  - Identity & Spaces (RBAC)     - Ledger (Eventos e Alocações)    |
|  - Imports & Reconciliation     - Reports & Budgets               |
|  - Audit Logger (Rastreabilidade)                                 |
+---------------------------------+---------------------------------+
                                  | Drizzle ORM (Transações ACID)
                                  v
+-------------------------------------------------------------------+
|                     POSTGRESQL (Banco Relacional)                 |
+---------------------------------+---------------------------------+
                                  ^
                                  | Leitura/Escrita de Jobs
+---------------------------------+---------------------------------+
|                   APPS/WORKER (Background Jobs)                   |
|  - Processamento assíncrono de extratos grandes                   |
|  - Verificação periódica de alertas de orçamento (P1)             |
|  - Limpeza de lotes de staging expirados                          |
+-------------------------------------------------------------------+
```

### 1.2 Stack Tecnológica

| Camada | Tecnologia | Justificativa Técnica |
| :--- | :--- | :--- |
| **Runtime & Linguagem** | Node.js (LTS) + TypeScript | Tipagem estática ponta a ponta, compartilhamento de contratos entre API, Worker e Domínio. |
| **HTTP & Bot Framework** | Fastify + grammY | Baixo overhead HTTP, suporte nativo a middlewares, sessões e teclados inline no Telegram. |
| **Inteligência Artificial** | OpenAI API (`gpt-4o-mini`) + Structured Outputs | Baixo custo por token, alta precisão na extração de entidades e garantia de aderência a schemas JSON. |
| **Validação de Contratos** | Zod | Validação em tempo de execução tanto das respostas da IA quanto das entradas de arquivos e comandos. |
| **Banco de Dados & ORM** | PostgreSQL 16 + Drizzle ORM | Integridade referencial forte, suporte a transações ACID, migrations versionadas e queries type-safe. |
| **Infraestrutura** | Docker + Docker Compose | Ambiente determinístico e isolado para desenvolvimento local e deploy simplificado no Coolify. |

---

## 2. Estrutura de Diretórios (Monorepo)

Organizado via `pnpm workspaces` para isolar o núcleo de negócio das bibliotecas de infraestrutura:

```text
finia/
├── apps/
│   ├── api/                 # Entrypoint HTTP (Fastify), setup do bot grammY e handlers
│   └── worker/              # Processador de filas em background e tarefas agendadas
├── packages/
│   ├── domain/              # Regras de negócio puras, casos de uso e políticas RBAC
│   ├── database/            # Schemas Drizzle, migrations, seeds e cliente PostgreSQL
│   ├── ai/                  # Prompts do sistema, schemas Zod de saída e cliente OpenAI
│   └── integrations/        # Parsers de OFX/CSV e adaptadores de arquivos do Telegram
├── infrastructure/
│   └── docker-compose.yml   # Serviços PostgreSQL, API e Worker
├── tests/                   # Fixtures CSV/OFX, frases de teste IA e testes E2E
├── .env.example             # Modelo de variáveis de ambiente
└── package.json
```

---

## 3. Modelagem de Dados (PostgreSQL)

Para atender às regras **RN-06**, **RN-07** e **RN-14** (separação entre o impacto na conta bancária e a atribuição orçamentária ao espaço), o banco de dados não utiliza uma tabela monolítica de "gastos", mas sim um modelo inspirado em partidas contábeis simplificadas.

### 3.1 Diagrama Entidade-Relacionamento (Conceitual)

```text
users (1) ────── (1) telegram_identities
  │
  ├── (1:N) memberships (N:1) ── spaces
  │                                │
  ├── (1:N) accounts ──────────────┤
  │                                │
  └── (1:N) financial_events ──────┼── (1:N) account_postings ── (N:1) accounts
                   │               │
                   │               └── (1:N) expense_allocations ─ (N:1) spaces
                   │
                   ├── (1:1) reconciliation_matches ── (1:1) import_rows
                   └── (1:N) audit_logs
```

### 3.2 Especificação das Tabelas Principais

* **`users` & `telegram_identities`**:
  * `users`: `id (UUID PK)`, `name`, `timezone (VARCHAR, default 'America/Sao_Paulo')`, `created_at`.
  * `telegram_identities`: `telegram_user_id (BIGINT PK)`, `user_id (UUID FK -> users)`, `username`, `first_name`.
* **`spaces`, `memberships` & `invitations`**:
  * `spaces`: `id (UUID PK)`, `name`, `type (ENUM: 'PERSONAL', 'SHARED')`, `owner_id (UUID FK)`.
  * `memberships`: `space_id (UUID FK)`, `user_id (UUID FK)`, `role (ENUM: 'ADMIN', 'MEMBER')`, `joined_at`. *(PK composta: `space_id, user_id`)*.
  * `invitations`: `id (UUID PK)`, `space_id (UUID FK)`, `token (VARCHAR UNIQUE)`, `created_by (UUID FK)`, `expires_at (TIMESTAMPTZ)`, `used_at (TIMESTAMPTZ NULL)`.
* **`accounts` & `categories`**:
  * `accounts`: `id (UUID PK)`, `user_id (UUID FK)`, `space_id (UUID FK NULL)`, `name`, `type (ENUM: 'CHECKING', 'WALLET', 'CREDIT_CARD', 'SAVINGS')`, `initial_balance_minor (BIGINT NULL)`.
  * `categories`: `id (UUID PK)`, `space_id (UUID FK NULL)`, `name`, `type (ENUM: 'EXPENSE', 'INCOME')` *(Categorias com `space_id NULL` são globais padrão)*.
* **`financial_events` (Registro Canônico)**:
  * `id (UUID PK)`, `space_id (UUID FK)`, `created_by (UUID FK)`, `category_id (UUID FK NULL)`, `type (ENUM: 'EXPENSE', 'INCOME', 'TRANSFER', 'ADJUSTMENT')`, `amount_minor (BIGINT NOT NULL)`, `currency (CHAR(3) DEFAULT 'BRL')`, `description (TEXT)`, `occurred_at (DATE NOT NULL)`, `source (ENUM: 'TELEGRAM_TEXT', 'CSV_IMPORT', 'OFX_IMPORT', 'MANUAL_EDIT')`, `status (ENUM: 'ACTIVE', 'CANCELLED')`, `created_at (TIMESTAMPTZ)`.
* **`account_postings` (Impacto no Saldo da Conta)**:
  * `id (UUID PK)`, `event_id (UUID FK -> financial_events)`, `account_id (UUID FK -> accounts)`, `amount_minor (BIGINT NOT NULL)` *(Valor com sinal: negativo para saída, positivo para entrada)*.
  * *Nota:* Uma transferência gera dois postings no mesmo `event_id` (um negativo na origem, um positivo no destino).
* **`expense_allocations` (Atribuição Orçamentária)**:
  * `id (UUID PK)`, `event_id (UUID FK -> financial_events)`, `space_id (UUID FK -> spaces)`, `amount_minor (BIGINT NOT NULL)`.
  * *Nota:* Garante a **RN-14** — o débito ocorre na conta privada via `account_postings`, enquanto o gasto é contabilizado no espaço compartilhado via `expense_allocations`.
* **`import_batches`, `import_rows` & `reconciliation_matches`**:
  * `import_batches`: `id (UUID PK)`, `space_id (UUID FK)`, `account_id (UUID FK)`, `uploaded_by (UUID FK)`, `file_name`, `file_hash (VARCHAR)`, `format (ENUM: 'CSV', 'OFX')`, `status (ENUM: 'STAGING', 'CONFIRMED', 'CANCELLED')`, `created_at`.
  * `import_rows`: `id (UUID PK)`, `batch_id (UUID FK)`, `row_index (INT)`, `external_id (VARCHAR NULL)` *(FITID)*, `fingerprint (VARCHAR)`, `raw_date (DATE)`, `amount_minor (BIGINT)`, `raw_description (TEXT)`, `classification (ENUM: 'NEW', 'DUPLICATE', 'AMBIGUOUS', 'INVALID')`, `user_decision (ENUM: 'APPROVE', 'IGNORE', 'LINK_EXISTING', 'PENDING')`, `matched_event_id (UUID FK NULL)`.
  * `reconciliation_matches`: `id (UUID PK)`, `event_id (UUID FK)`, `import_row_id (UUID FK)`, `match_type (ENUM: 'EXACT_EXTERNAL_ID', 'USER_CONFIRMED_MANUAL')`, `created_at`.
* **`telegram_updates` & `audit_logs`**:
  * `telegram_updates`: `update_id (BIGINT PK)`, `processed_at (TIMESTAMPTZ)`. *(Garante idempotência RN-18)*.
  * `audit_logs`: `id (UUID PK)`, `entity_type (VARCHAR)`, `entity_id (UUID)`, `action (VARCHAR)`, `actor_id (UUID FK)`, `before_state (JSONB NULL)`, `after_state (JSONB NULL)`, `created_at (TIMESTAMPTZ)`.

---

## 4. Pipeline de Inteligência Artificial

A camada `packages/ai` atua como um tradutor semântico restrito. O modelo não recebe acesso a ferramentas de escrita no banco e não gera queries SQL.

### 4.1 Contrato de Saída da IA (Schema Zod)

Toda chamada à OpenAI API utiliza `response_format: { type: "json_schema" }` alinhado ao seguinte contrato:

```typescript
import { z } from "zod";

export const AiExtractionSchema = z.object({
  intent: z.enum([
    "CREATE_EXPENSE",
    "CREATE_INCOME",
    "CREATE_TRANSFER",
    "QUERY_SUMMARY",
    "EDIT_EVENT",
    "CANCEL_EVENT",
    "CLARIFICATION_NEEDED",
    "UNKNOWN"
  ]),
  transactions: z.array(
    z.object({
      amount_minor: z.number().int().positive().nullable()
        .describe("Valor em centavos. Nulo se não mencionado explicitamente."),
      description: z.string().max(140).nullable(),
      category_hint: z.string().nullable()
        .describe("Nome aproximado da categoria mencionada pelo usuário."),
      space_hint: z.string().nullable()
        .describe("Nome do espaço mencionado, ex: 'casa', 'pessoal'."),
      account_hint: z.string().nullable()
        .describe("Conta ou cartão mencionado, ex: 'nubank', 'carteira'."),
      date_reference: z.string().nullable()
        .describe("Data ISO YYYY-MM-DD ou termo relativo como 'today', 'yesterday'.")
    })
  ),
  query_filters: z.object({
    category_hint: z.string().nullable(),
    space_hint: z.string().nullable(),
    period_start: z.string().nullable(),
    period_end: z.string().nullable()
  }).nullable(),
  target_reference: z.string().nullable()
    .describe("Referência a um gasto anterior em casos de edição/cancelamento."),
  missing_fields: z.array(z.string())
    .describe("Lista de campos obrigatórios ausentes na frase do usuário.")
});
```

### 4.2 Fluxo de Decisão e Resolução de Ambiguidades

1. **Extração:** O usuário envia *"Gastei 65 no mercado da casa"*. A IA retorna `intent: "CREATE_EXPENSE"`, `amount_minor: 6500`, `category_hint: "mercado"`, `space_hint: "casa"`.
2. **Resolução Determinística (Backend):**
   * O backend busca os espaços onde o `user_id` possui membership ativa e faz matching normalizado (case-insensitive, sem acentos) com `"casa"`.
   * **Cenário A (Match único e autorizado):** Resolve o `space_id`, mapeia `category_hint` para o `category_id` correspondente, verifica conta padrão (ou solicita conta se houver mais de uma e nenhuma padrão) e persiste em transação única.
   * **Cenário B (Ambiguidade):** Se o usuário participa de dois espaços chamados *"Casa Praia"* e *"Casa SP"*, ou se `amount_minor` for `null` (*"Gastei no mercado"*), o backend **aborta a gravação**, salva o estado parcial na sessão do usuário e envia botões inline no Telegram perguntando qual espaço ou valor deseja informar.
3. **Proteção contra Prompt Injection:**
   * O prompt do sistema delimita explicitamente a entrada do usuário entre tags `<user_input>...</user_input>`.
   * Instruções do sistema determinam que qualquer comando dentro de `<user_input>` tentando alterar regras de sistema ou consultar dados de outros IDs deve ser classificado como `UNKNOWN`.

---

## 5. Fluxo de Importação e Conciliação (CSV/OFX)

### 5.1 Etapas de Processamento

1. **Recepção e Validação Inicial:**
   * O usuário seleciona a conta de destino e o espaço (verificando permissão RBAC de importação).
   * O arquivo é baixado via Telegram File API com limite máximo de **5 MB** e validação de extensão/MIME type.
2. **Parsing e Normalização (`packages/integrations`):**
   * **OFX:** Extração via parser XML/SGML das tags `<STMTTRN>`, capturando `<TRNAMT>`, `<DTPOSTED>`, `<MEMO>`/`<NAME>` e `<FITID>`.
   * **CSV:** Leitura via stream com suporte a delimitadores `;` ou `,`, conversão de formatos monetários brasileiros (`1.250,50` -> `125050`) e validação linha a linha. Linhas corrompidas são marcadas como `INVALID` com motivo explícito, sem interromper o restante do lote.
3. **Motor de Deduplicação e Conciliação:**
   * **Regra 1 (Duplicata Exata):** Verifica se já existe lançamento ativo naquela conta com o mesmo `external_id` (`FITID`) ou mesmo `fingerprint` SHA-256 (`account_id + date + amount_minor + normalized_desc + occurrence_seq`). Se existir, marca a linha como `DUPLICATE`.
   * **Regra 2 (Candidato Manual - RN-19):** Busca lançamentos manuais (`source = 'TELEGRAM_TEXT'`) na mesma conta/espaço com **mesmo `amount_minor`** e data dentro de uma janela de **$\pm 2$ dias** (`occurred_at BETWEEN raw_date - 2 AND raw_date + 2`) que ainda não possuam vínculo em `reconciliation_matches`. Se encontrar, marca como `AMBIGUOUS` e anexa o `matched_event_id` candidato.
   * **Regra 3 (Novo):** Caso não caia nas regras anteriores, marca como `NEW`.
4. **Prévia Interativa e Commit Atômico:**
   * O bot exibe um resumo estruturado no Telegram:
     * *Novos:* X lançamentos (Total R$ Y)
     * *Repetidos (ignorados):* Z lançamentos
     * *Possíveis conciliações:* W lançamentos (exibindo pares para confirmação)
     * *Inválidos:* K linhas com erro
   * Ao clicar em **"Confirmar Importação"**, o backend executa uma transação SQL única que:
     * Insere os itens `NEW` em `financial_events`, `account_postings` e `expense_allocations`.
     * Para itens `AMBIGUOUS` aprovados como vínculo, cria o registro em `reconciliation_matches` sem duplicar o gasto.
     * Atualiza o status de `import_batches` para `CONFIRMED` e grava o log em `audit_logs`.

---

## 6. Estratégia de Implantação e Execução

### 6.1 Ambiente Local (Padrão Acadêmico)
* **Modo Telegram:** `Long Polling` via `grammY`, eliminando necessidade de domínio público, certificados SSL ou túneis reversos (ngrok) durante o desenvolvimento e apresentação presencial.
* **Orquestração:** `docker compose up -d` inicia o container `postgres:16-alpine` com volume persistente e executa as migrations via Drizzle Kit.

### 6.2 Publicação Opcional (VM + Coolify)
* Caso a equipe opte por demonstrar disponibilidade contínua, o repositório é conectado ao Coolify na VM existente utilizando o mesmo `Dockerfile` multi-stage.
* **Regra de Exclusividade:** Nunca executar duas instâncias do bot simultaneamente com o mesmo `TELEGRAM_BOT_TOKEN` (conflito `409 Conflict` na API do Telegram). O ambiente de desenvolvimento deve utilizar um bot dedicado de homologação criado via `@BotFather`.