# Controle de custos — Núcleo (Parte 17)

Objetivo: **nenhum bug, loop, abuso, retry ou usuário fora do padrão pode gerar uma conta
grande** em qualquer serviço do Núcleo. Este documento é o inventário + o procedimento de
emergência. Os limites descritos são **hard caps no backend** (banco/Edge Functions), não avisos
no frontend.

> Regra de ouro: o maior risco financeiro é **IA (Anthropic)**. A IA do Núcleo tem orçamento em
> dólar, reserva atômica, circuit breaker e **kill switch**. Tudo descrito aqui já existe no código
> e é coberto por testes (`tests/nucleo-ia-db.test.ts`, `tests/auditoria-db.test.ts`,
> `tests/quota.test.ts`, `tests/custos-concorrencia.test.ts`) e pela prova de concorrência real em
> `scripts/costs/concurrency-check.sh` + CI `.github/workflows/custos-concorrencia.yml`.

---

## 1. Inventário de serviços e o que cobra

| Serviço | O que gera custo | Deployado hoje? | Hard cap no backend |
|---|---|---|---|
| **Anthropic — `nucleo-ia`** | tokens de entrada/saída | **SIM** | orçamento em dólar (ver §2): por pergunta, dia, mês, Sonnet-mês; **teto global diário**; circuit breaker; kill switch |
| **Anthropic — `planner`** (Opus, 16k) | tokens | **NÃO** (404) | ⚠️ ver §6 — proibido deploy sem os limites em dólar |
| **Anthropic — `assistant`** (Haiku) | tokens | **NÃO** (404) | ⚠️ ver §6 |
| **Supabase** (DB/Auth/Edge/egress) | linhas, storage, invocações, MAU, egress | SIM | cap por conta (`account.rows`, `account.bytes`, `records.<coleção>` → `23514 quota_exceeded`); retenções (histórico 30d/25MB, `ai_usage` 90d, notificações 35d, logs do cron) |
| **`push-dispatch`** (cron 1×/min) | invocações Edge | SIM | só `DISPATCH_SECRET` (não-público); lotes de 200, orçamento de 40s por invocação, `claim` idempotente; fail-closed sem VAPID |
| **E-mail** | — | — | **Sem Resend/SMTP próprio.** E-mails só via Supabase Auth (confirmar/recuperar/reenviar), todos atrás do **Turnstile** + throttle anti-enumeração |
| **Sentry** | eventos de erro | SIM (se DSN) | só erros, `tracesSampleRate:0`, sem Replay, `beforeSend` allowlist, `maxBreadcrumbs:20`; Spike Protection no painel |
| **GitHub Actions / Pages** | minutos/banda | SIM | repo **público → grátis**; concurrency evita pile-up (Parte 16) |
| **Cloudflare Turnstile** | — | SIM | grátis |
| **Câmbio** (`open.er-api.com`, `cdn.jsdelivr.net`) | — | SIM (frontend) | APIs grátis sem chave; resultado cacheado em `settings.rates` |

---

## 2. Hard caps da IA (`nucleo-ia`) — onde ficam os números

Tudo é **dado em tabela** (alterável sem publicar código), em **micro-dólares** (1 US$ = 1.000.000).

### Limites por nível — tabela `ai_tiers`
| Nível | Mês (US$) | Dia (US$) | Sonnet/mês (US$) | Por pergunta Haiku | Por pergunta Sonnet |
|---|---|---|---|---|---|
| `free` (todos) | 0,50 | 0,05 | 0,15 | 0,01 | 0,10 |
| `owner` (dono) | 5,00 | 0,60 | 3,00 | 0,01 | 0,15 |
| `none` (bloqueio) | 0 | 0 | 0 | 0 | 0 |

O nível de cada conta está em `ai_entitlements`. Conta sem linha vira `free` no primeiro uso.
`none` = **bloqueio manual** de uma conta (abuso), mantendo os comandos locais funcionando.

### Teto global e breakers — tabela `quota_limits` (chaves `ia.*`)
| Chave | Valor atual | Significado |
|---|---|---|
| `ia.global_hard_daily_micros` | **10.000.000 (US$ 10)** | **Teto de segurança absoluto por dia** (todas as contas somadas). **= kill switch** (ver §4) |
| `ia.global_floor_daily_micros` | 1.000.000 (US$ 1) | Piso do teto global dinâmico |
| `ia.global_burst_pct` | 200 | Fator de pico sobre a soma diária dos níveis ativos |
| `ia.pause_floor_hour_micros` | 2.000.000 (US$ 2) | **Circuit breaker:** gasto na última hora acima disso (e do fator) **pausa a IA** |
| `ia.pause_pct` | 1000 | Fator sobre a média horária de 7 dias que pausa (10×) |
| `ia.anomaly_floor_hour_micros` | 500.000 (US$ 0,50) | Acima disso (e do fator) **bloqueia a análise profunda** (Sonnet) |
| `ia.anomaly_pct` | 400 | Fator sobre a média horária de 7 dias que bloqueia Sonnet (4×) |
| `ia.pending_minutes` | 5 | Reserva pendente há mais que isso conta pelo valor reservado |

Teto global do dia = `min(hard, piso + soma_diária_dos_níveis_ativos × burst)`.

### Outras barreiras de código (Edge Function, não alteráveis por tabela)
- **Modelo escolhido pelo backend** (`_shared/ia/router.ts`); o usuário **não** escolhe modelo. **Opus desligado.**
- `MAX_STEPS = 6` chamadas ao modelo por pergunta; `MAX_INPUT_TOKENS = 20.000`; saída limitada pelo saldo.
- `maxRetries: 0` (um retry seria cobrado duas vezes) + timeout 60s.
- **Reserva atômica antes de cada chamada** (`ia_reserve`, `pg_advisory_xact_lock` por usuário **e** global) e **acerto com o custo real** depois (`ia_settle`). Falha da API libera/ajusta a reserva.
- **Uma pergunta pendente por conta** (`busy`) → requisições paralelas **não** viram débito múltiplo (ver §7).

---

## 3. Circuit breaker (global, automático)

Sem ninguém mexer, a IA **se pausa** quando o consumo foge do padrão:

- **Pausa total** (`paused`): gasto na última hora > `max(US$ 2, média_7d × 10)` → toda chamada vira
  erro `global-limit` (503). Volta sozinha quando a hora "esfria".
- **Bloqueio de análise profunda** (`sonnet-blocked`): gasto na última hora > `max(US$ 0,50, média × 4)`
  → Sonnet recusado, Haiku ainda responde (simplificado).

Esses limiares estão em `quota_limits` e podem ser apertados sem deploy.

---

## 4. KILL SWITCH — desligar a IA na emergência

A IA pode ficar **temporariamente indisponível** sem derrubar o resto (finanças, tarefas, agenda,
etc. continuam normais). É uma mudança de **uma linha** no banco (Supabase → SQL Editor):

### Desligar TODA a IA (global)
```sql
update public.quota_limits set max_value = 0 where key = 'ia.global_hard_daily_micros';
```
Efeito imediato: `ia_reserve` passa a devolver `global` para todas as contas → nenhuma chamada ao
modelo acontece (fail-closed). O app segue funcionando; a IA mostra "pausada". **Testado** em
`tests/nucleo-ia-db.test.ts` (seção do kill switch).

### Religar
```sql
update public.quota_limits set max_value = 10000000 where key = 'ia.global_hard_daily_micros'; -- US$ 10/dia
```

### Desligar só UMA conta (abuso pontual)
```sql
insert into public.ai_entitlements (user_id, tier) values ('<uuid-da-conta>', 'none')
on conflict (user_id) do update set tier = 'none', updated_at = now();
```
Religar: trocar `'none'` por `'free'` (ou `'owner'`).

### Opção nuclear
Despublicar a função `nucleo-ia` (Supabase → Edge Functions). Não é necessário: o kill switch acima
já impede qualquer custo e mantém o app no ar.

---

## 5. Loops, retries e jobs — por que não explodem

- **Crons** (`supabase/cron*.sql`): `push-dispatch` 1×/min (lotes de 200, orçamento 40s, `claim`
  idempotente); `renew_notifications` de hora em hora com **horizonte de 14 dias** e guarda
  anti-reloop; limpezas semanais com **retenção** (histórico 30d, `ai_usage` 90d, notificações 35d,
  logs do cron). `pg_net` é fire-and-forget (não reenvia sozinho).
- **IA**: `maxRetries: 0`, timeout, `MAX_STEPS`, sem recursão (cada passo é cobrado e limitado).
- **E-mail**: nenhuma rota pública dispara e-mail ilimitado — tudo passa por Turnstile + throttle.

---

## 6. Requisito OBRIGATÓRIO para `planner` e `assistant`

Hoje **nenhuma das duas está deployada** (produção responde `404 NOT_FOUND`) — confirmado por probe
em `https://<projeto>.supabase.co/functions/v1/{planner,assistant}`. Elas usam o reservador **antigo**
`ai_reserve`, cujo teto global é por **contagem** (`ai.global_daily = 200/dia`), **não em dólar**. O
`planner` usa **Opus com 16.000 tokens de saída** (a chamada mais cara do projeto).

**Antes de qualquer deploy futuro de `planner` ou `assistant`, é obrigatório que elas usem os mesmos
controles financeiros da `nucleo-ia`:**
1. **orçamento em dólar** por usuário (dia/mês) e **teto global diário em dólar** (não só contagem);
2. **circuit breaker** global (pausa automática por gasto/hora);
3. **kill switch** pela mesma chave de configuração;
4. reserva **atômica** antes da chamada e acerto com custo real;
5. `maxRetries: 0`, timeout, modelo fixado pelo backend.

Enquanto isso não existir, elas **devem permanecer não-deployadas**. Deployar `planner` como está
hoje permitiria, no pior caso, ~200 chamadas Opus/dia ≈ **US$ 80/dia** — fora do padrão do projeto.

---

## 7. Concorrência (sem débito duplo)

O controle é **atômico no banco**: `ia_reserve`/`ai_reserve` tomam `pg_advisory_xact_lock` (por
usuário e global) e só então contam + reservam na mesma transação. Com **1 vaga** e **N requisições
paralelas**, exatamente **1** passa (`ok`) e as demais recebem `busy`/`limit` — nunca N débitos.
Provado com **Postgres real multi-conexão** em `scripts/costs/concurrency-check.sh` e no CI
(`.github/workflows/custos-concorrencia.yml`, serviço `postgres:17`, `psql` em processos paralelos
sincronizados). O teste-contrato `tests/custos-concorrencia.test.ts` garante que essa prova continua
conectada e que as proteções da IA não regridem.

---

## 8. Alertas de provedor (configuração manual — ver guia separado)

Além dos hard caps, configurar alertas de anomalia nos painéis:
- **Anthropic Console** — ✅ **feito (2026-11-29):** limite de gasto mensal da organização = **US$ 5** + alerta por e-mail ao atingir **US$ 4**. (Complementa o teto interno de US$ 10/dia da `nucleo-ia`.)
- **Supabase** — ✅ **confirmado (2026-11-29):** projeto no plano **Free**. No Free **não há Spend Cap configurável nem cobrança automática por excedente** — ao atingir as cotas o Supabase **restringe o serviço** (não gera fatura). Logo, não há risco financeiro aqui; o risco é indisponibilidade, mitigado pelos caps por conta e retenções do §1/§5.
- **Sentry** — ✅ **confirmado (2026-11-29):** **Spike Protection ativado** no projeto `javascript-react` do Núcleo. Descarta surtos anormais de eventos automaticamente; o código já envia só erros com amostragem mínima (`src/lib/monitoring.ts`).

Os três alertas de provedor foram configurados em **2026-11-29** (Anthropic US$ 5/mês + aviso em US$ 4;
Supabase Free sem cobrança por excedente; Sentry Spike Protection ligado). O passo a passo de cada um
foi entregue **um de cada vez** (nunca colar secret/token em lugar nenhum).

---

### Resumo de emergência (10 segundos)

| Situação | Ação |
|---|---|
| Gasto de IA disparou | SQL Editor → `update quota_limits set max_value=0 where key='ia.global_hard_daily_micros'` |
| Uma conta abusando | `ai_entitlements.tier = 'none'` para aquela conta |
| Religar a IA | `max_value = 10000000` (US$ 10/dia) na mesma chave |
| Apertar o breaker | baixar `ia.pause_floor_hour_micros` / `ia.pause_pct` |
| `planner`/`assistant` | **não deployar** sem os limites em dólar do §6 |
