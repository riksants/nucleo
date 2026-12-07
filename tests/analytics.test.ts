/**
 * PARTE 18 — analytics de produto (PostHog), PRIVACY-FIRST / COOKIELESS.
 * Prova que:
 *  - nenhum conteúdo pessoal/PII sai (allowlist de propriedades + varredura por formato proibido);
 *  - e-mail, valores financeiros, telefone, JWT, textos livres e chaves não técnicas são descartados;
 *  - URLs técnicas perdem a query string; $ip é removido; $set/$set_once nunca saem;
 *  - a configuração é cookieless máxima (EU, cookieless_mode:'always', person_profiles:'never', sem
 *    autocapture/replay/surveys/flags), a CSP libera só o host EU (sem curinga/eu-assets), e o build
 *    só liga em produção, fora de e2e, com kill switch — dev/test NÃO enviam;
 *  - falha do PostHog é contida (beforeSend nunca lança; em dúvida, descarta o evento).
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ANALYTICS_ENABLED, beforeSend, sanitizeProps, track, trackScreen } from '../src/lib/analytics'

const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
type Props = Record<string, unknown>
const ev = (properties: Props) => ({ properties }) as unknown as Parameters<typeof beforeSend>[0]

describe('ambiente (dev/test NÃO enviam)', () => {
  it('ANALYTICS_ENABLED é falso em teste (sem chave, não-PROD) e track é no-op sem lançar', () => {
    expect(ANALYTICS_ENABLED).toBe(false)
    expect(() => track('item_created', { feature: 'task', source: 'manual' })).not.toThrow()
    expect(() => trackScreen('/finance')).not.toThrow()
  })
})

describe('sanitizeProps — allowlist + valores seguros', () => {
  it('mantém só chaves técnicas permitidas com valores seguros', () => {
    const out = sanitizeProps({ feature: 'task', source: 'manual', count: 3, enabled: true, bad: 'nope', reason: 'texto livre' } as never)
    expect(out).toEqual({ feature: 'task', source: 'manual', count: 3, enabled: true })
  })
  it('descarta e-mail, dinheiro, telefone e texto com espaço mesmo sob chave permitida', () => {
    expect(sanitizeProps({ status: 'ana@exemplo.com' } as never)).toEqual({})
    expect(sanitizeProps({ status: 'R$ 1.234,56' } as never)).toEqual({})
    expect(sanitizeProps({ status: '+55 11 99999-0000' } as never)).toEqual({})
    expect(sanitizeProps({ screen: 'frase com espaço' } as never)).toEqual({})
    expect(sanitizeProps({ screen: '/finance' } as never)).toEqual({ screen: '/finance' })
  })
})

describe('beforeSend — barreira final antes do envio', () => {
  it('saneia URL (sem query), remove $ip e aplica a allowlist nas propriedades', () => {
    const e = ev({ $current_url: 'https://hellonucleo.app/#/finance?open=abc123', $ip: '1.2.3.4', feature: 'task', screen: '/finance', email: 'ana@exemplo.com', note: 'conteúdo pessoal', amount: 'R$ 10,00' })
    const out = beforeSend(e)!
    const p = out.properties as Props
    expect(p.$current_url).toBe('https://hellonucleo.app/#/finance')
    expect(p.$ip).toBeUndefined()
    expect(p.feature).toBe('task')
    expect(p.screen).toBe('/finance')
    // chaves não técnicas (mesmo com conteúdo) são removidas
    expect('email' in p).toBe(false)
    expect('note' in p).toBe(false)
    expect('amount' in p).toBe(false)
  })
  it('derruba $propriedade com formato proibido (e-mail no $referrer) e remove $set/$set_once', () => {
    const e = ev({ $referrer: 'mailto:ana@exemplo.com', feature: 'note' })
    ;(e as unknown as { $set?: unknown; $set_once?: unknown }).$set = { email: 'x@y.com' }
    ;(e as unknown as { $set_once?: unknown }).$set_once = { name: 'Ana' }
    const out = beforeSend(e)!
    const p = out.properties as Props
    expect('$referrer' in p).toBe(false)
    expect((out as unknown as { $set?: unknown }).$set).toBeUndefined()
    expect((out as unknown as { $set_once?: unknown }).$set_once).toBeUndefined()
  })
  it('PRESERVA as propriedades obrigatórias do PostHog (token, distinct_id) — senão o SDK descarta o evento inteiro no cliente', () => {
    // Regressão: o PostHog injeta token (chave pública do projeto) e distinct_id nas properties e os
    // EXIGE após o before_send; se a allowlist os removesse, nenhum evento era enviado (bug da 1ª versão).
    const e = ev({ token: 'phc_yZTSiZveExemploChavePublica', distinct_id: '$posthog_cookieless', $cookieless_mode: true, feature: 'task', note: 'conteúdo pessoal' })
    const out = beforeSend(e)!
    const p = out.properties as Props
    expect(p.token).toBe('phc_yZTSiZveExemploChavePublica') // intacto (nunca varrido como formato)
    expect(p.distinct_id).toBe('$posthog_cookieless')
    expect(p.$cookieless_mode).toBe(true)
    expect(p.feature).toBe('task')
    expect('note' in p).toBe(false) // conteúdo do usuário continua descartado
  })
  it('PRESERVA $raw_user_agent em cookieless — o PostHog exige a UA bruta p/ o hash; sem ela a ingestão descarta (cookieless_missing_user_agent)', () => {
    // Regressão real (2026-12-06): o ramo de "$" chamava isForbidden(UA); uma UA legítima tem trechos
    // como "605.1.15"/"537.36" que a regex de dinheiro acusa → $raw_user_agent era removido → o PostHog
    // descartava TODO evento cookieless na ingestão. Deve ser preservado intacto (conteúdo pessoal cai).
    const ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
    const e = ev({ token: 'phc_x', distinct_id: '$posthog_cookieless', $cookieless_mode: true, $raw_user_agent: ua, feature: 'task', note: 'conteúdo pessoal' })
    const out = beforeSend(e)!
    const p = out.properties as Props
    expect(p.$raw_user_agent).toBe(ua) // intacto, apesar de conter "605.1.15" (parece "dinheiro")
    expect(p.feature).toBe('task')
    expect('note' in p).toBe(false)
  })
  it('nunca lança: em erro ao sanear, descarta o evento (retorna null)', () => {
    const bomb = { get properties() { throw new Error('boom') } } as unknown as Parameters<typeof beforeSend>[0]
    expect(beforeSend(bomb)).toBeNull()
    expect(beforeSend(null)).toBeNull()
  })
})

describe('configuração cookieless máxima (contrato do código)', () => {
  const src = read('src/lib/analytics.ts')
  it('EU, cookieless_mode:always, person_profiles:never, persistence:memory', () => {
    expect(src).toMatch(/api_host:\s*EU_INGEST/)
    expect(src).toMatch(/EU_INGEST\s*=\s*'https:\/\/eu\.i\.posthog\.com'/)
    expect(src).toMatch(/cookieless_mode:\s*'always'/)
    expect(src).toMatch(/person_profiles:\s*'never'/)
    expect(src).toMatch(/persistence:\s*'memory'/)
  })
  it('sem autocapture, sem pageview automático, sem replay/surveys', () => {
    expect(src).toMatch(/autocapture:\s*false/)
    expect(src).toMatch(/capture_pageview:\s*false/)
    expect(src).toMatch(/disable_session_recording:\s*true/)
    expect(src).toMatch(/disable_surveys:\s*true/)
    expect(src).toMatch(/before_send:\s*beforeSend/)
  })
  it('NÃO desliga /flags: o cookieless exige essa chamada de config (senão nada é enviado)', () => {
    expect(src).not.toMatch(/advanced_disable_flags:\s*true/)
  })
  it('liga só em produção, fora de e2e, com kill switch (chave + VITE_ANALYTICS_DISABLED)', () => {
    expect(src).toMatch(/import\.meta\.env\.PROD/)
    expect(src).toMatch(/!MODE\.startsWith\('e2e'\)/)
    expect(src).toMatch(/VITE_POSTHOG_KEY/)
    expect(src).toMatch(/VITE_ANALYTICS_DISABLED/)
    expect(src).toMatch(/ANALYTICS_ENABLED\s*=\s*Boolean\(KEY\)/)
  })
  it('não envia conteúdo: documenta explicitamente o que NUNCA é enviado', () => {
    expect(src).toMatch(/NUNCA é enviado[\s\S]*cofre[\s\S]*prompts/i)
  })
})

describe('CSP e deploy (contrato)', () => {
  it('CSP libera só o host EU de ingestão, sem curinga e sem eu-assets', () => {
    const vite = read('vite.config.ts')
    expect(vite).toMatch(/connect\.push\('https:\/\/eu\.i\.posthog\.com'\)/)
    expect(vite).toMatch(/env\.VITE_POSTHOG_KEY/) // só quando há chave
    expect(vite).not.toMatch(/eu-assets\.i\.posthog\.com/)
    expect(vite).not.toMatch(/\*\.posthog\.com/)
  })
  it('deploy.yml passa VITE_POSTHOG_KEY como Variable pública no build de produção', () => {
    const dep = read('.github/workflows/deploy.yml')
    expect(dep).toMatch(/VITE_POSTHOG_KEY:\s*\$\{\{\s*vars\.VITE_POSTHOG_KEY\s*\}\}/)
    expect(dep).toMatch(/VITE_ANALYTICS_DISABLED:\s*\$\{\{\s*vars\.VITE_ANALYTICS_DISABLED\s*\}\}/)
  })
})
