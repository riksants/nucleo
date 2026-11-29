/**
 * PARTE 17 — controle de custos. Testes-contrato que travam as proteções financeiras:
 *  - o runbook docs/CUSTOS.md documenta hard caps, circuit breaker e kill switch;
 *  - o script e o workflow de concorrência real (multi-conexão) existem e provam ausência de
 *    débito duplo sob paralelismo;
 *  - as proteções já existentes na IA continuam no lugar (anti-regressão);
 *  - planner/assistant seguem sem os limites em dólar → requisito obrigatório antes de qualquer deploy.
 *
 * A PROVA de concorrência de verdade roda em Postgres real no CI (custos-concorrencia.yml) e local
 * via scripts/costs/concurrency-check.sh; aqui garantimos que ela está escrita e conectada.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

describe('runbook de custos (docs/CUSTOS.md)', () => {
  const doc = read('docs/CUSTOS.md')
  it('documenta o kill switch global por configuração (fail-closed)', () => {
    expect(doc).toMatch(/ia\.global_hard_daily_micros/)
    expect(doc).toMatch(/update\s+public\.quota_limits\s+set\s+max_value\s*=\s*0/i)
    expect(doc).toMatch(/kill switch/i)
  })
  it('documenta o kill switch por conta e o circuit breaker', () => {
    expect(doc).toMatch(/ai_entitlements[\s\S]*'none'/)
    expect(doc).toMatch(/ia\.pause_floor_hour_micros/)
    expect(doc).toMatch(/circuit breaker/i)
  })
  it('exige limites em dólar/breaker/kill switch antes de deployar planner ou assistant', () => {
    expect(doc).toMatch(/planner/i)
    expect(doc).toMatch(/assistant/i)
    expect(doc).toMatch(/404|não.?deployad|nao.?deployad/i)
    expect(doc).toMatch(/obrigat/i)
  })
})

describe('prova de concorrência real (script + workflow)', () => {
  const sh = read('scripts/costs/concurrency-check.sh')
  const wf = read('.github/workflows/custos-concorrencia.yml')

  it('o script exercita os dois reservadores em paralelo com início sincronizado', () => {
    expect(sh).toMatch(/ia_reserve/)
    expect(sh).toMatch(/ai_reserve/)
    expect(sh).toMatch(/pg_sleep/) // início sincronizado para contenção real
    expect(sh).toMatch(/&\s*\n/) // processos em background
    expect(sh).toMatch(/\bwait\b/)
  })
  it('o script afirma os invariantes: 1 vaga não vira débito múltiplo e o teto global não é ultrapassado', () => {
    expect(sh).toMatch(/exatamente 1 'ok'/)
    expect(sh).toMatch(/passou do teto global|débito duplo|debito duplo/i)
    expect(sh).toMatch(/reserved2"?\s*-le\s*10000|-le 10000/)
    expect(sh).toMatch(/PGCLIENTENCODING/) // portátil Windows/Linux
  })
  it('o workflow roda o script contra um Postgres real (postgres:17), permissões mínimas', () => {
    expect(wf).toMatch(/image:\s*postgres:17/)
    expect(wf).toMatch(/scripts\/costs\/concurrency-check\.sh/)
    expect(wf).toMatch(/permissions:\s*\n\s*contents:\s*read/)
    expect(wf).toMatch(/DATABASE_URL:/)
  })
})

describe('proteções da IA continuam no lugar (anti-regressão)', () => {
  it('nucleo-ia: sem retry (não cobra duas vezes), timeout e limite de corpo', () => {
    const idx = read('supabase/functions/nucleo-ia/index.ts')
    expect(idx).toMatch(/maxRetries:\s*0/)
    expect(idx).toMatch(/timeout:\s*\d/)
    expect(idx).toMatch(/700_000|700000/) // teto de tamanho do corpo
  })
  it('ia_reserve: reserva atômica (advisory lock por usuário e global) + kill switch + tier none', () => {
    const mig = read('supabase/migrations/20261103000000_nucleo_ia.sql')
    expect(mig).toMatch(/pg_advisory_xact_lock\(hashtextextended\('nucleo\.ia:' \|\| p_user/)
    expect(mig).toMatch(/pg_advisory_xact_lock\(hashtextextended\('nucleo\.ia:global'/)
    expect(mig).toMatch(/ia\.global_hard_daily_micros/)
    expect(mig).toMatch(/'none'/)
  })
  it('modelos: Opus desligado, teto de tokens de entrada e de passos', () => {
    const models = read('supabase/functions/_shared/ia/models.ts')
    expect(models).toMatch(/opus:\s*\{[^}]*enabled:\s*false/s)
    expect(models).toMatch(/MAX_INPUT_TOKENS\s*=\s*20_000/)
    const engine = read('supabase/functions/_shared/ia/engine.ts')
    expect(engine).toMatch(/MAX_STEPS\s*=\s*6/)
  })
  it('planner/assistant usam Opus/Haiku fixados pelo backend e sem retry (quando um dia forem deployados)', () => {
    expect(read('supabase/functions/_shared/planner/ai.ts')).toMatch(/MODEL\s*=\s*'claude-opus-5-5'/)
    expect(read('supabase/functions/planner/index.ts')).toMatch(/maxRetries:\s*0/)
    expect(read('supabase/functions/assistant/index.ts')).toMatch(/maxRetries:\s*0/)
  })
})
