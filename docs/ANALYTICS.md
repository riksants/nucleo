# Analytics de produto — Núcleo (Parte 18)

Objetivo: entender **como o Núcleo é usado** (quais áreas, onde as pessoas param, o que converte)
para decidir o que melhorar — **sem rastreamento invasivo e sem nenhum conteúdo pessoal**.

Ferramenta: **PostHog Cloud — região Europa (EU)**. Modo **cookieless máximo**, privacy-first.
Código: `src/lib/analytics.ts` (espelha o padrão do monitoramento em `src/lib/monitoring.ts`).
Testes: `tests/analytics.test.ts`.

---

## 1. Região e hospedagem

- **EU desde o início.** Ingestão em `https://eu.i.posthog.com` (UI em `https://eu.posthog.com`).
  Nunca US. Projeto criado já na residência de dados da União Europeia.

## 2. Consentimento / cookieless

Configuração (em `initAnalytics()`):

| Opção | Valor | Efeito |
|---|---|---|
| `cookieless_mode` | `'always'` | **Não grava cookie, localStorage nem sessionStorage.** Identidade é um hash efêmero gerado no servidor do PostHog — não enviamos `auth.uid` nem e-mail. |
| `persistence` | `'memory'` | Nada é persistido no aparelho (reforça o cookieless). |
| `person_profiles` | `'never'` | **Nenhum perfil identificado é criado**; `identify()` é inócuo. |
| `autocapture` | `false` | Sem captura automática de cliques/campos. |
| `capture_pageview` / `capture_pageleave` | `false` | Navegação é medida só pelo evento explícito `screen_viewed`. |
| `disable_session_recording` | `true` | **Sem Session Replay** (também desligado nas configurações do projeto). |
| `disable_surveys` | `true` | Sem surveys. |
| *(flags/config)* | **habilitado** | O cookieless **exige** a chamada de config `/flags` (gera o hash no servidor). É uma XHR ao host de ingestão — **não baixa script**, então a CSP continua só com `eu.i.posthog.com` (sem `eu-assets`, sem curinga). `advanced_disable_flags:true` **quebraria** o cookieless (nada seria enviado). Não usamos feature flags. |
| `property_denylist` | `['$ip']` | IP nunca é enviado. |
| `before_send` | `beforeSend` | Barreira final de sanitização (ver §4). |

> **Importante:** o cookieless também está **ligado nas configurações do projeto** no PostHog
> (**Settings → Web analytics → Enable cookieless tracking**). Sem isso, a ingestão descarta os
> eventos cookieless (aviso `cookieless_team_disabled`).
>
> **Propriedade obrigatória `$raw_user_agent`:** para formar a identidade cookieless o servidor do
> PostHog combina **User-Agent bruta + IP da conexão + host + um salt que gira a cada ~24h** e gera um
> hash efêmero e irreversível. Por isso o evento **precisa carregar `$raw_user_agent`**; se faltar, a
> ingestão descarta o evento (aviso `cookieless_missing_user_agent`) **mesmo com `200 Ok` no `/e/`** —
> o descarte acontece depois, num consumidor, sem retorno ao SDK. O `beforeSend` **preserva**
> `$raw_user_agent` (propriedade reservada de ingestão, ver §4). **Privacidade:** depois de calcular o
> hash o PostHog **apaga `$raw_user_agent` e `$ip` do evento** — no registro gravado ambos ficam
> `null`; a UA/IP crus servem só para o hash e **não são armazenados**. (Nós já não enviamos `$ip`; o
> PostHog o preenche a partir do IP da conexão apenas para o hash.)

Como não há cookies nem armazenamento no aparelho e nenhum dado pessoal é enviado, esta primeira
versão opera sem banner de cookies. **Isto não é uma afirmação de conformidade jurídica** — é a
descrição do que é (e do que não é) coletado; a avaliação legal cabe ao responsável. Se um dia
precisarmos de cookies, identificação persistente ou Session Replay, cada um fica **desligado** até
existir consentimento explícito e uma nova revisão de privacidade.

## 3. Identidade

- **Não enviamos `auth.uid` nem e-mail.** Em cookieless a identidade é um hash efêmero do lado do
  servidor do PostHog. Não há `distinct_id` persistente, não há `identify()`.
- **Retenção por usuário entre dias (7/30 dias) NÃO é confiável neste modo** e **não deve ser
  apresentada como métrica real** — o hash cookieless rotaciona, então "voltou em 7/30 dias" por
  pessoa é, no máximo, direcional. Preferimos perder essa precisão a criar identificação persistente.

## 4. Dados PROIBIDOS (nunca enviados)

e-mail · nome · telefone · `auth.uid` · valores financeiros · descrições de transações · notas ·
conteúdo de tarefas · nomes de clientes/projetos · senhas/Cofre · prompts/respostas da IA · arquivos ·
**qualquer texto digitado pelo usuário**.

Garantias no código (`src/lib/analytics.ts`), cobertas por teste:
- **Allowlist de propriedades:** só chaves técnicas conhecidas passam (`ALLOWED_PROP`). Qualquer outra
  chave é descartada antes do envio.
- **Valores seguros:** número/booleano, ou string técnica curta (`^[A-Za-z0-9_.:/-]{1,60}$`). Texto
  com espaço, longo ou com formato proibido é descartado.
- **Formatos proibidos** (derrubados mesmo sob chave inocente): e-mail, dinheiro (`R$/US$/€/£/$` e
  `1.234,56`), telefone, JWT.
- **URLs técnicas** (`$current_url`, `$referrer`, …) perdem a query string (ids/códigos).
- `$ip` removido; `$set`/`$set_once` (atributos de pessoa) nunca saem.
- **Reservadas de ingestão preservadas** (`RESERVED_PROP`): `token`, `distinct_id` e `$raw_user_agent`
  passam **intactas**, fora da varredura de formato — o PostHog as exige (a UA forma o hash cookieless;
  ver §2) e uma UA legítima contém trechos como `537.36` que a regex de "dinheiro" derrubaria por
  engano. Não expõe PII: a UA não é conteúdo do usuário e o PostHog a apaga após o hash.
- `before_send` **nunca lança**: em erro de sanitização, o evento inteiro é descartado.

## 5. Eventos e propriedades (taxonomia pequena)

Propriedades técnicas possíveis: `screen`, `feature`, `action`, `source`, `status`, `result`, `kind`,
`mode`, `area`, `plan`, `tier`, `step`, `model`, `count`, `bucket`, `enabled`. **Nunca** conteúdo.

| Evento | Quando | Propriedades | Onde |
|---|---|---|---|
| `app_opened` | app carregou | — | `main.tsx` |
| `screen_viewed` | troca de rota | `screen` (ex.: `/finance`) | `app/Shell.tsx` |
| `menu_opened` | abriu o menu ☰ | — | `app/menu.ts` |
| `global_search_used` | digitou ≥2 chars na Busca (1×/sessão) | — | `features/search/SearchPage.tsx` |
| `signup_started` | iniciou cadastro | — | `features/account/session.tsx` |
| `signup_completed` | cadastro enviado | `status` (`active`/`needs_confirmation`) | `session.tsx` |
| `login_completed` | login com sucesso | — | `session.tsx` |
| `onboarding_started` | abriu onboarding | — | `features/onboarding/Onboarding.tsx` |
| `onboarding_completed` | concluiu onboarding | — | `data/store.tsx` |
| `item_created` | criou item novo | `feature`, `source` (`manual`/`assistant`) | `data/store.tsx` (`save`) |
| `item_completed` | confirmou "Concluí" no dia | `feature` | `features/daily/DayParts.tsx` |
| `item_postponed` | "Amanhã"/"Depois" | `feature` | `features/daily/DayParts.tsx` |
| `ai_opened` | abriu o Assistente | — | `features/assistant/AssistantPage.tsx` |
| `ai_question_sent` | enviou pergunta | `kind` (`quick`/`deep`) | `AssistantPage.tsx` |
| `import_started` | escolheu extrato / iniciou | `source` (`statement`) | `features/import/ImportPage.tsx` |
| `import_completed` | gravou a importação | `source` (`statement`/`backup`), `mode?` | `useImport.ts`, `store.tsx` |
| `voice_capture_used` | iniciou captura por voz | — | `lib/speech.ts` |
| `notification_enabled` | ligou notificações | — | `features/reminders/push.ts` |
| `settings_changed` | trocou uma configuração | `area` (ex.: `theme`) | `features/settings/SettingsPage.tsx` |

**`feature` do `item_created`** (só conteúdo real do usuário; coleções internas como `completions`,
`automationRuns`, `weekSnapshots`, `planSteps` ficam de fora): `transaction`, `task`, `event`,
`habit`, `project`, `goal`, `finance_goal`, `note`, `inbox_item`, `recurring`, `client`, `sale`,
`subscriber`, `life_plan`, `weekly_goal`, `challenge`, `meal`, `subscription`, `portfolio_item`.

## 6. Dashboards / funis (a montar no PostHog)

Confiáveis neste modo (intra-sessão e agregados):
- **Ativação:** cadastro → primeiro `item_created` (ver §7).
- **Cadastro → primeira transação / tarefa / meta-projeto:** funil `signup_completed` →
  `item_created{feature=...}`.
- **IA:** `ai_opened` → `ai_question_sent`.
- **Importação:** `import_started` → `import_completed`.
- **Uso por módulo:** contagem de `screen_viewed` por `screen` e de `item_created` por `feature`
  (quais módulos são mais usados e quais são quase ignorados).
- **Abandono de onboarding:** `onboarding_started` sem `onboarding_completed` (dentro da sessão).

**Não confiável neste modo (não usar como retenção real):** "voltou em 1/7/30 dias" por usuário
(ver §3). Se aparecer um número de retenção no PostHog, tratar como direcional, não como verdade.

## 7. Métrica de ativação (fixada)

**Conta que, nas primeiras 48h após o cadastro, realiza ≥1 ação útil de criação em um módulo
principal** (`item_created` com `feature` ∈ transação, tarefa, meta/projeto, nota, hábito, inbox…).
Racional: o valor do Núcleo aparece quando a pessoa **registra algo seu**, não só navega; 48h cobre
quem testa no dia e quem volta no dia seguinte. (No modo cookieless, medida de forma agregada.)

## 8. Ambientes

Liga **só** com `import.meta.env.PROD` **e** chave presente **e** fora de builds `e2e*` **e** sem kill
switch. Dev, localhost, testes, Playwright/E2E e previews **não enviam** nada.

## 9. Resiliência

`init` e `capture` em `try/catch`; captura é fire-and-forget (nenhum `await` bloqueia o usuário);
offline é tolerado pelo próprio SDK; nenhum fluxo do app depende do analytics. Falha do PostHog é
silenciosa.

## 10. Custo

Plano **Free**: **1.000.000 eventos/mês**, 1 projeto, retenção de 1 ano. Acima do limite os eventos
são **descartados** (não há cobrança automática). Como não há autocapture nem pageview automático e os
eventos são explícitos, o volume esperado é baixo. **Como vigiar o volume:** PostHog → *Billing* /
*Usage* (eventos no mês). Se crescer demais, reduzir eventos ou aplicar o kill switch (§12).

## 11. CSP / segurança

A CSP (injetada no build por `vite.config.ts`) libera **apenas** `https://eu.i.posthog.com` no
`connect-src`, e **só quando há chave**. Sem curinga, sem `eu-assets`: a chamada `/flags` (config do
cookieless) e o envio de eventos são ambos XHR ao host de ingestão; não baixamos nenhum script remoto
(autocapture/replay/surveys desligados). Validado em produção: só `eu.i.posthog.com` é contatado.
O `VITE_POSTHOG_KEY` (`phc_...`) é **token público de ingestão** (vai no bundle, como o anon key do
Supabase) — não é segredo.

## 12. Kill switch (desligar rápido, sem quebrar o app)

1. **Sem remover a chave:** GitHub → Settings → Variables → `VITE_ANALYTICS_DISABLED = 1` → novo deploy.
2. **Removendo a chave:** apagar/esvaziar a Variable `VITE_POSTHOG_KEY` → novo deploy.

Qualquer um dos dois faz `ANALYTICS_ENABLED = false`: o SDK nem inicializa e `track()` vira no-op. O
app segue 100% funcional.

## 13. Validação

- `tests/analytics.test.ts` (15 testes): sanitização/PII, config cookieless, CSP, deploy, gating e
  regressões das propriedades reservadas de ingestão (`token`/`distinct_id`/`$raw_user_agent`).
- Validação real controlada em produção: gerar poucos eventos, confirmar chegada ao PostHog EU e a
  ausência de PII/conteúdo. Ver o relatório final da Parte 18.
