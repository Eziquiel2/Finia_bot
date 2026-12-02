# Especificação de Requisitos de Software — FINIA

**Versão:** 1.0  
**Contexto:** Projeto Acadêmico / MVP  
**Canal Principal:** Telegram Bot API (Conversa Privada)  

---

## 1. Visão Geral e Posicionamento

O **FINIA** é um assistente financeiro multiusuário operado via Telegram e apoiado por Inteligência Artificial. O sistema permite o registro de movimentações financeiras por meio de linguagem natural e importação de extratos bancários (`CSV` e `OFX`), atendendo tanto ao controle financeiro pessoal quanto a espaços compartilhados (ex.: "Casa", "Viagem").

### Princípio Arquitetural Central
> **A IA atua exclusivamente como camada de interpretação semântica e extração estruturada.** Toda validação de regras de negócio, cálculos monetários, verificação de permissões (RBAC) e persistência de dados são executados estritamente pelo backend determinístico.

### Escopo do MVP vs. Fora de Escopo

| Dentro do Escopo (MVP) | Fora do Escopo (Evoluções Futuras) |
| :--- | :--- |
| Interação via mensagens de texto no Telegram (chat privado) | Processamento de áudio, OCR de comprovantes e imagens |
| Cadastro automático de espaço pessoal e criação de espaços compartilhados | Parcelamento complexo e gestão detalhada de faturas de cartão |
| Registro de despesas, receitas e transferências simples | Dashboard Web ou Telegram Mini App |
| Cadastro de contas financeiras e categorias básicas | Integração via Open Finance ou sincronização bancária direta |
| Importação de extratos `CSV` e `OFX` com staging, prévia e conciliação | Movimentação bancária real, Pix, pagamentos ou acesso a senhas bancárias |
| Consultas de totais, filtros por período/categoria e orçamentos simples | Aconselhamento de investimentos ou projeções preditivas |

---

## 2. Perfis de Acesso e Controle de Espaços

Cada usuário interage com o bot exclusivamente em **chat privado**, vinculado ao seu identificador numérico único do Telegram (`telegram_user_id`). O bot não opera em grupos no MVP para garantir privacidade e evitar ambiguidade de contexto.

### 2.1 Papéis (Roles)

1. **Usuário Pessoal (Proprietário):**
   * Possui um espaço privado criado automaticamente no onboarding.
   * Tem controle total sobre suas contas, categorias e lançamentos privados.
2. **Administrador de Espaço Compartilhado:**
   * Cria o espaço compartilhado, gera/revoga convites e gerencia membros.
   * Visualiza e cria lançamentos no espaço compartilhado.
   * Pode editar ou cancelar lançamentos próprios e de terceiros dentro do espaço.
   * Pode importar extratos bancários vinculados ao espaço.
3. **Participante de Espaço Compartilhado:**
   * Visualiza e registra lançamentos no espaço compartilhado.
   * Pode editar ou cancelar apenas os próprios lançamentos.
   * Não gerencia membros e não visualiza dados privados de outros participantes.

### 2.2 Matriz de Permissões (RBAC)

| Operação | Espaço Pessoal | Compartilhado (Admin) | Compartilhado (Participante) |
| :--- | :---: | :---: | :---: |
| Visualizar lançamentos e totais do espaço | Sim | Sim | Sim |
| Criar despesa / receita no espaço | Sim | Sim | Sim |
| Editar / cancelar lançamento próprio | Sim | Sim | Sim |
| Editar / cancelar lançamento de outro membro | N/A | Sim | Não |
| Importar extrato CSV/OFX para o espaço | Sim | Sim | Não |
| Gerar convites e remover membros | N/A | Sim | Não |
| Visualizar dados privados de outro usuário | Não | Não | Não |

---

## 3. Requisitos Funcionais

**Legenda de Prioridade:**  
* **P0 (Essencial):** Obrigatório para a demonstração do MVP. Exige testes de aceitação automatizados.  
* **P1 (Importante):** Implementado após estabilização do núcleo P0.

| ID | Título | Descrição | Prioridade |
| :--- | :--- | :--- | :---: |
| **RF-01** | Onboarding e Vínculo de Identidade | Registrar o usuário no primeiro contato (`/start`), vinculando-o de forma imutável ao seu `telegram_user_id` e configurando fuso horário padrão. | **P0** |
| **RF-02** | Criação Automática de Espaço Pessoal | Criar automaticamente um espaço financeiro privado exclusivo para o usuário durante o onboarding. | **P0** |
| **RF-03** | Gestão de Espaços Compartilhados | Permitir criar espaços compartilhados, gerar tokens/links de convite com prazo de expiração, aceitar convites e revogar acessos. | **P0** |
| **RF-04** | Registro via Linguagem Natural (IA) | Interpretar mensagens de texto livre para registrar despesas e receitas (ex.: *"Gastei 42 reais no almoço"*), extraindo intenção, valor, data e categoria sugerida. | **P0** |
| **RF-05** | Gestão de Contas e Categorias | Permitir o cadastro e listagem de contas financeiras (ex.: Carteira, Conta Corrente, Cartão) e categorias de movimentação. | **P0** |
| **RF-06** | Consultas e Resumos Financeiros | Permitir consultas por linguagem natural ou comandos filtrando por período, categoria, conta e espaço (ex.: *"Quanto gastei no mercado este mês?"*). | **P0** |
| **RF-07** | Edição e Cancelamento com Auditoria | Permitir editar valores/atributos ou cancelar/desfazer lançamentos existentes, mantendo trilha de auditoria sem exclusão física silenciosa. | **P0** |
| **RF-08** | Importação de Extratos (Staging e Prévia) | Receber arquivos `.csv` ou `.ofx`, validar estrutura, processar em área temporária (`staging`) e exibir prévia detalhada antes de efetivar. | **P0** |
| **RF-09** | Deduplicação e Conciliação | Detectar lançamentos já importados (via `FITID` ou fingerprint) e identificar possíveis correspondências com registros manuais prévios para decisão do usuário. | **P0** |
| **RF-10** | Autorização Granular por Espaço | Validar permissões de leitura e escrita em todas as operações com base na matriz RBAC e vínculo de membership. | **P0** |
| **RF-11** | Orçamentos e Alertas | Permitir definir tetos de gastos mensais por categoria e emitir alertas quando limites forem atingidos ou ultrapassados. | **P1** |
| **RF-12** | Exportação de Dados | Permitir exportar os lançamentos de um espaço autorizado em formato `.csv`. | **P1** |
| **RF-13** | Transferência entre Contas | Registrar movimentações de transferência entre contas do mesmo titular sem contabilizá-las como despesa ou receita nos relatórios. | **P1** |
| **RF-14** | Rastreabilidade e Histórico de Origem | Registrar em cada evento financeiro sua origem (mensagem Telegram, importação CSV/OFX, ajuste manual), autor e histórico de alterações. | **P0** |

---

## 4. Regras de Negócio

### 4.1 Identidade e Segurança
* **RN-01 (Identidade Imutável):** Usuários são identificados pelo `telegram_user_id` numérico, nunca pelo `@username` (que pode ser alterado).
* **RN-02 (Autoria e Destino):** Todo evento financeiro deve possuir um usuário autor (`created_by`) e um espaço de destino válido e autorizado.
* **RN-03 (Isolamento Privado):** Dados de um espaço pessoal jamais podem ser consultados ou inferidos por membros de espaços compartilhados em comum.
* **RN-04 (Ciclo de Vida de Convites):** Convites possuem data/hora de expiração e uso controlado. A remoção ou saída de um membro revoga imediatamente seu acesso futuro ao espaço.
* **RN-05 (Validação no Backend):** Toda operação de leitura ou escrita verifica permissões no servidor; instruções contidas em prompts ou descrições de extrato não podem contornar o RBAC.

### 4.2 Domínio Financeiro
* **RN-06 (Tipos de Movimento):** O sistema suporta quatro tipos canônicos de eventos: `EXPENSE` (despesa), `INCOME` (receita), `TRANSFER` (transferência) e `ADJUSTMENT` (estorno/ajuste).
* **RN-07 (Precisão Monetária e Datas):** Todos os valores em BRL são armazenados como inteiros em centavos (`amount_minor`, ex.: R$ 42,50 = `4250`) para evitar erros de ponto flutuante. A data de ocorrência do gasto (`occurred_at`) é armazenada separadamente da data de registro (`created_at`).
* **RN-08 (Inferência Temporal):** Na ausência de referência temporal na mensagem, utiliza-se a data corrente convertida para o fuso horário configurado do usuário.
* **RN-09 (Limites da IA):** A IA pode sugerir categorias existentes ou extrair textos descritivos, mas é proibida de inventar valores monetários, contas bancárias ou participantes ausentes.
* **RN-10 (Neutralidade de Transferências):** Transferências entre contas próprias alteram os saldos das respectivas contas, mas não inflam os totais de receitas ou despesas.
* **RN-11 (Pagamento de Fatura):** Pagamentos de fatura de cartão registrados no extrato devem ser tratados como transferência/liquidação, evitando dupla contagem das compras já lançadas.
* **RN-12 (Imutabilidade Histórica):** Cancelamentos e edições alteram o estado do lançamento (ex.: `CANCELLED`) ou geram registros de ajuste vinculados ao histórico (`audit_logs`), preservando o rastro original.
* **RN-13 (Sinalização de Saldo Estimado):** Caso uma conta não possua saldo inicial declarado e histórico completo de movimentações, qualquer consulta de saldo deve informar explicitamente que o valor é *estimado/parcial*.
* **RN-14 (Despesa Compartilhada via Conta Privada):** Quando um usuário paga uma despesa compartilhada usando sua conta pessoal, registra-se um **único evento financeiro** que debita a conta pessoal do pagador e aloca a despesa no orçamento do espaço compartilhado, evitando duplicidade em visões consolidadas.

### 4.3 Integridade e Importação
* **RN-15 (Isolamento de Staging):** Lotes importados permanecem em status temporário (`PENDING_REVIEW`) e não afetam saldos ou relatórios até aprovação explícita do usuário.
* **RN-16 (Identificação Externa):** Arquivos `OFX` utilizam a tag `<FITID>` combinada ao ID da conta para deduplicação exata. Arquivos `CSV` geram um hash contextual (`fingerprint`) baseado em conta, data, valor, descrição normalizada e índice de ocorrência no arquivo.
* **RN-17 (Colisão de Mesma Data/Valor):** Duas transações com mesmo valor no mesmo dia (ex.: dois cafés de R$ 10,00) **não** são descartadas automaticamente como duplicadas; exigem verificação de identificador único ou confirmação humana.
* **RN-18 (Idempotência):** Reprocessar o mesmo `update_id` do Telegram ou reenviar um lote já confirmado não gera novos registros financeiros.
* **RN-19 (Conciliação Assistida):** Quando uma linha do extrato possui alta similaridade (valor e data próxima) com um lançamento manual existente, o sistema sinaliza como *ambíguo/candidato* e solicita decisão humana (vincular como conciliado, importar como novo ou ignorar).
* **RN-20 (Atomicidade de Lote):** A confirmação de um lote de importação grava todos os lançamentos aprovados, vínculos de conciliação e logs de auditoria em uma única transação ACID no banco de dados.

---

## 5. Requisitos Não Funcionais

* **RNF-01 (Segurança de Credenciais):** Tokens do Telegram, chaves da API OpenAI e strings de conexão são gerenciados exclusivamente via variáveis de ambiente, nunca versionados no Git ou expostos em logs.
* **RNF-02 (Sanitização e Prompt Injection):** Descrições de extratos bancários e mensagens de usuários passam por sanitização e limites de tamanho antes de serem enviados ao LLM, impedindo ataques de *Prompt Injection*.
* **RNF-03 (Resiliência e Degradação Graciosa):** Em caso de indisponibilidade ou timeout da API da OpenAI, o bot deve retornar mensagem amigável informando a instabilidade e manter comandos estruturados básicos operacionais.
* **RNF-04 (Reprodutibilidade Local):** Todo o ambiente (API, Worker e PostgreSQL) deve ser inicializável localmente via Docker Compose com arquivo `.env.example` documentado.
* **RNF-05 (Observabilidade):** Logs estruturados devem omitir dados sensíveis e incluir IDs de correlação (`correlation_id`, `telegram_user_id`, `update_id`) para rastreamento de falhas.

---

## 6. Matriz de Casos de Teste de Aceitação (MVP)

| ID | Cenário de Teste | Entrada / Ação | Resultado Esperado |
| :--- | :--- | :--- | :--- |
| **CT-01** | Idempotência de Webhook/Polling | Telegram entrega o mesmo `update_id` duas vezes seguidas. | Apenas um evento financeiro é persistido; a segunda entrega é ignorada silenciosamente. |
| **CT-02** | Isolamento de Espaço Privado | Usuário B solicita consulta ou tenta acessar ID de lançamento do espaço pessoal de A. | Operação negada pelo backend; nenhuma informação de A é vazada. |
| **CT-03** | Registro Natural Simples | Usuário envia *"Gastei 42 no almoço"*. | IA extrai despesa de `4200` centavos, categoria Alimentação, data de hoje. Backend persiste e solicita confirmação/oferece botão Desfazer. |
| **CT-04** | Tratamento de Ambiguidade | Usuário envia *"Gastei 40"* (sem descrição/categoria) ou possui dois espaços compatíveis. | Sistema não grava no banco; faz pergunta objetiva solicitando o dado faltante antes de persistir. |
| **CT-05** | Reimportação de Arquivo OFX | Usuário envia o mesmo arquivo `extrato.ofx` já importado anteriormente. | Sistema identifica os `FITID`s existentes, marca 100% como repetidos na prévia e impede duplicação. |
| **CT-06** | Conciliação Manual vs. Extrato | Usuário lançou *"Uber 28"* manualmente e depois importa extrato contendo débito de R$ 28,00 na mesma data. | Prévia sinaliza correspondência candidata e pergunta se deseja vincular ao registro manual ou criar novo. |
| **CT-07** | Validação de Arquivo Malformado | Usuário envia `.csv` com colunas faltantes ou valores inválidos em algumas linhas. | Sistema rejeita linhas inválidas, exibe relatório claro dos erros na prévia e preserva a integridade do banco. |
| **CT-08** | Transferência entre Contas | Usuário registra transferência de R$ 500,00 da Conta Corrente para Poupança. | Saldos individuais são atualizados, mas relatórios de despesas e receitas mensais não sofrem alteração. |
| **CT-09** | Cancelamento com Auditoria | Usuário aciona "Desfazer" ou solicita cancelar um lançamento recente. | Status do evento muda para `CANCELLED`, totais são recalculados e registro é gravado em `audit_logs`. |
| **CT-10** | Consulta de Saldo Incompleto | Usuário pergunta *"Qual meu saldo atual?"* em conta sem saldo inicial informado. | Sistema retorna o somatório líquido registrado acompanhado de aviso de que o saldo é estimado. |