# FINIA — Assistente Financeiro Multiusuário via Telegram com IA

O **FINIA** é um assistente financeiro multiusuário operado em conversas privadas no Telegram, construído como um **Monólito Modular em TypeScript**, utilizando **Groq API (`openai/gpt-oss-20b` via Structured Outputs) + Zod** para interpretação semântica e um backend determinístico (**Fastify + grammY + Drizzle ORM + PostgreSQL**) para regras financeiras, RBAC, conciliação bancária e auditoria.

> **Princípio Arquitetural Central:** A IA atua exclusivamente como camada de interpretação semântica e extração estruturada. Validações de regras de negócio, precisão monetária em centavos (`amount_minor`), permissões (RBAC) e persistência ACID são executados estritamente pelo backend determinístico.

---

## Arquitetura do Monorepo

```text
├── apps/
│   ├── api/                 # Servidor Fastify (/health), bot grammY, orquestrador e handlers
│   └── worker/              # Tarefas em background (limpeza de lotes de staging expirados)
├── packages/
│   ├── shared/              # Logger estruturado (pino com redaction), dinheiro (centavos) e datas
│   ├── database/            # Schemas Drizzle ORM (16 tabelas), migrations SQL e seed inicial
│   ├── domain/              # Identidade, espaços/convites, RBAC, ledger, transferências, relatórios, importação e orçamentos
│   ├── ai/                  # AiExtractionSchema (Zod), sanitização anti-Prompt Injection e cliente OpenAI
│   └── integrations/        # Parsers tolerantes de OFX e CSV, fingerprint contextual e exportação CSV
├── infrastructure/
│   └── docker-compose.yml   # PostgreSQL 16 (healthcheck + volume) e serviços opcionais API/Worker
├── tests/
│   ├── unit/                # Testes unitários de utilitários e logger
│   ├── integration/         # Testes de integração das Fases 3 a 6
│   ├── acceptance/          # Matriz completa de aceitação CT-01 a CT-10 + P1 (RF-11, RF-12)
│   └── fixtures/            # Extratos .ofx e .csv (válidos, duplicados no mesmo dia e malformados)
├── Dockerfile               # Build multi-stage para execução opcional em VM / Coolify
└── .env.example             # Modelo documentado de variáveis de ambiente
```

---

## Pré-requisitos

- **Node.js** `>= 20` (LTS)
- **pnpm** `10.x` (`npm install -g pnpm@10.6.5`)
- **PostgreSQL 16+** (recomendado via **Docker Desktop / Docker Compose**, ou instância local PostgreSQL)
- **Token do Bot do Telegram** (obtido via `@BotFather` — use um bot exclusivo em desenvolvimento para evitar conflito `409 Conflict`)
- **Chave da API Groq** (`GROQ_API_KEY`) para extração por linguagem natural (comandos estruturados continuam funcionando mesmo sem a chave)

---

## Setup Local (Passo a Passo)

### 1. Instalar dependências

```bash
pnpm install
```

### 2. Configurar variáveis de ambiente

Copie `.env.example` para `.env` e preencha suas credenciais:

```bash
cp .env.example .env
```

Principais variáveis:
- `DATABASE_URL`: string de conexão PostgreSQL (padrão compatível com `infrastructure/docker-compose.yml`)
- `TEST_DATABASE_URL`: banco dedicado para testes automatizados
- `TELEGRAM_BOT_TOKEN`: token obtido no `@BotFather`
- `GROQ_API_KEY`: chave da API Groq (`gsk_...`)
- `GROQ_MODEL`: modelo Groq usado na extração (padrão `openai/gpt-oss-20b`)
- `DEFAULT_TIMEZONE`: padrão `America/Sao_Paulo`

### 3. Subir o PostgreSQL com Docker Compose

```bash
docker compose -f infrastructure/docker-compose.yml up -d
```

*(Opcional)* Para subir também `api` e `worker` em containers:

```bash
docker compose -f infrastructure/docker-compose.yml --profile app up -d --build
```

### 4. Executar migrations e seed inicial

```bash
pnpm db:migrate
pnpm db:seed
```

O seed é idempotente e cria as categorias globais padrão: `Alimentação`, `Transporte`, `Mercado`, `Moradia`, `Lazer`, `Saúde`, `Salário`, `Outros` e `Outras Receitas`.

### 5. Compilar o monorepo e rodar a aplicação

```bash
pnpm build
pnpm dev          # Inicia Fastify (/health) + Bot grammY (Long Polling)
```

Em outro terminal (opcional, para jobs em background):

```bash
pnpm dev:worker
```

Verifique a saúde da API em: `http://localhost:3000/health`

### 6. Rodar a suíte completa de testes automatizados

Com o banco de testes acessível (via `TEST_DATABASE_URL` ou `DATABASE_URL`):

```bash
pnpm test
```

A suíte executa os testes unitários, de integração e todos os **10 casos de teste de aceitação obrigatórios (`CT-01` a `CT-10`)** + requisitos P1 (`RF-11` e `RF-12`).

---

## Comandos e Exemplos de Interação no Telegram

### Comandos Estruturados
| Comando | Função |
| :--- | :--- |
| `/start` | Onboarding automático (cria espaço **Pessoal** e conta **Carteira**) |
| `/espacos` | Lista espaços, troca o espaço ativo, cria espaços compartilhados e gera convites |
| `/novoespaco <nome>` | Cria um novo espaço compartilhado onde você é Administrador |
| `/convite <token>` | Aceita convite de espaço compartilhado como Participante |
| `/contas` | Exibe saldos de todas as contas (sinalizando saldos estimados) |
| `/novaconta <nome> [saldo]` | Cadastra nova conta (ex.: `/novaconta Nubank 1500,00`) |
| `/resumo` | Exibe resumo mensal e agrupamento por categoria do espaço ativo |
| `/orcamento [cat] [valor]` | Lista ou define tetos mensais por categoria (alertas em 80% e 100%) |
| `/exportar [YYYY-MM]` | Exporta os lançamentos autorizados do espaço em arquivo `.csv` |
| `/ajuda` | Lista todos os comandos e exemplos suportados |

### Exemplos em Linguagem Natural
- *"Gastei 42 no almoço"* → registra R$ 42,00 em **Alimentação** com botões `[✏️ Editar]` e `[↩️ Desfazer]`
- *"Recebi 2000 de salário"* → registra receita de R$ 2.000,00 em **Salário**
- *"Gastei 65 no mercado da casa"* → resolve o espaço **Casa** (ou pede confirmação via botões se houver mais de um compatível)
- *"Gastei 40"* → **não grava**; solicita a descrição faltante antes de persistir
- *"Transferi 500 da Conta Corrente para Poupança"* → ajusta ambos os saldos sem alterar despesas/receitas
- *"Quanto gastei no mercado este mês?"* → consulta agregada filtrada por período e categoria
- *"Qual meu saldo atual?"* → calcula saldo líquido e sinaliza se é estimado/parcial

### Importação de Extratos (`.csv` e `.ofx`)
1. Envie um arquivo `.csv` (colunas `Data`, `Descrição`, `Valor`) ou `.ofx` (até 5 MB) no chat privado.
2. O FINIA valida a estrutura, processa em área de `staging` (sem alterar saldos) e exibe a prévia classificando **Novos**, **Repetidos**, **Possíveis Conciliações** (lançamentos manuais com mesmo valor em janela de ±2 dias) e **Inválidos**.
3. Use `[🔗 Revisar Conciliações]` para vincular gastos manuais sem duplicar e `[✅ Confirmar Novos]` para efetivar atomicamente.

---

## Roteiro de Demonstração Acadêmica (Checklist)

1. **Onboarding & Isolamento (`RF-01`, `RF-02`, `CT-02`):** Enviar `/start` com dois usuários distintos (A e B); mostrar que cada um recebe seu espaço `Pessoal` isolado e conta `Carteira`.
2. **Linguagem Natural + Edição/Desfazer (`RF-04`, `CT-03`, `CT-09`):** Enviar *"Gastei 42 no almoço"*, demonstrar categorização automática em centavos (`4200`), clicar em `[↩️ Desfazer]` e comprovar o soft-cancel (`CANCELLED`) com registro em `audit_logs`.
3. **Ambiguidade Segura (`CT-04`):** Enviar *"Gastei 40"* e mostrar que o bot pergunta o dado faltante antes de gravar no banco.
4. **Espaços Compartilhados & RBAC (`RF-03`, `RF-10`, `RN-14`):** Usuário A cria `/novoespaco Casa`, gera convite, Usuário B entra com `/convite <token>`; demonstrar que B pode lançar despesas mas é bloqueado de editar gastos de A ou importar extratos no espaço.
5. **Transferência Neutra (`RF-13`, `CT-08`):** Criar contas `Conta Corrente` e `Poupança`, transferir R$ 500,00 e comprovar que `/resumo` não altera despesas nem receitas.
6. **Saldo Estimado (`RN-13`, `CT-10`):** Perguntar *"Qual meu saldo atual?"* em conta sem saldo inicial e exibir o aviso explícito de saldo estimado.
7. **Importação OFX/CSV, Deduplicação e Conciliação (`RF-08`, `RF-09`, `CT-05`, `CT-06`, `CT-07`):**
   - Lançar *"Uber 28"* manualmente e importar `tests/fixtures/extrato-valido.ofx` → vincular conciliação e confirmar.
   - Reenviar o mesmo `extrato-valido.ofx` → comprovar 100% marcados como repetidos (`FITID`).
   - Enviar `tests/fixtures/extrato-malformado.csv` → mostrar relatório claro das linhas inválidas na prévia.
8. **Orçamentos e Exportação (`RF-11`, `RF-12`):** Configurar `/orcamento Alimentação 100`, registrar despesa acima de 80%/100% para exibir os alertas automáticos e rodar `/exportar` para baixar o `.csv`.
9. **Testes Automatizados (`CT-01` a `CT-10`):** Executar `pnpm test` ao vivo comprovando 100% de aprovação da matriz de aceitação.
