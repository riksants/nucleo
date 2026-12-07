/**
 * PARTE 18 — analytics de PRODUTO (PostHog), PRIVACY-FIRST / COOKIELESS.
 *
 * Objetivo: entender quais áreas são usadas, onde as pessoas abandonam e o que converte —
 * SEM rastreamento invasivo e SEM nenhum conteúdo pessoal.
 *
 * Regras (ver docs/ANALYTICS.md):
 * - Região EU desde o início (api_host eu.i.posthog.com); nunca US.
 * - cookieless_mode: 'always' → o PostHog não grava cookie, localStorage nem sessionStorage, e a
 *   identidade é um hash efêmero gerado no servidor do PostHog. NÃO enviamos auth.uid nem e-mail.
 * - person_profiles: 'never' → nenhum perfil identificado é criado; identify() é inócuo.
 * - persistence: 'memory' → nada é persistido no aparelho (reforça o cookieless).
 * - Sem autocapture, sem pageview automático, sem Session Replay, sem heatmaps e sem surveys. A única
 *   chamada de configuração (/flags) é EXIGIDA pelo cookieless (gera o hash no servidor); é uma XHR ao
 *   próprio host de ingestão, não baixa script — por isso a CSP só precisa de eu.i.posthog.com
 *   (sem eu-assets, sem curinga). Habilitar flags por si NÃO cria perfis nem cookies.
 * - Eventos são EXPLÍCITOS, com nomes técnicos e propriedades seguras (screen/feature/action/...).
 * - Barreira final `before_send`: allowlist de propriedades + varredura por formato proibido
 *   (e-mail, dinheiro, telefone, JWT). O que não dá para enviar com segurança é descartado.
 * - Liga só em produção, com chave, fora dos builds e2e. Falha do PostHog nunca quebra o app, nunca
 *   bloqueia uma ação (fire-and-forget), e offline é tolerado pelo próprio SDK.
 * - Kill switch: ausência de VITE_POSTHOG_KEY, OU VITE_ANALYTICS_DISABLED=1, desliga tudo no build.
 *
 * O que NUNCA é enviado: e-mail, nome, telefone, auth.uid, valores financeiros, descrições de
 * transações, notas, conteúdo de tarefas, nomes de clientes/projetos, senhas/cofre, prompts/respostas
 * da IA, arquivos ou qualquer texto digitado pelo usuário.
 */
import posthog, { type CaptureResult, type PostHogConfig } from 'posthog-js'
import type { CollectionName } from '../data/types'

const KEY = (import.meta.env.VITE_POSTHOG_KEY as string | undefined)?.trim()
const MODE = import.meta.env.MODE
const DISABLED = (import.meta.env.VITE_ANALYTICS_DISABLED as string | undefined)?.trim() === '1'

/**
 * Ligado só com chave, em produção, fora dos builds de teste (e2e*) e sem o kill switch.
 * Dev/localhost/preview/testes/Playwright nunca enviam.
 */
export const ANALYTICS_ENABLED = Boolean(KEY) && import.meta.env.PROD && !MODE.startsWith('e2e') && !DISABLED

const EU_INGEST = 'https://eu.i.posthog.com'
const EU_UI = 'https://eu.posthog.com'
const MAX_STR = 60

type SafeProp = string | number | boolean | undefined
export type EventProps = Record<string, SafeProp>

/**
 * Propriedades técnicas que PODEM ser enviadas. Qualquer outra chave (não técnica) é descartada
 * antes do envio — assim um texto solto nunca escapa por engano.
 */
const ALLOWED_PROP = new Set([
  'screen', 'feature', 'action', 'source', 'status', 'result', 'kind', 'mode', 'method', 'area',
  'plan', 'tier', 'step', 'model', 'count', 'bucket', 'enabled', 'reason_code',
])

/** Formatos que nunca podem sair, mesmo sob uma chave de aparência inocente. */
const FORBIDDEN_VALUE: RegExp[] = [
  /[^\s@]+@[^\s@]+\.[^\s@]+/, // e-mail
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
  /(R\$|US\$|€|£|\$)\s?\d|\b\d{1,3}(\.\d{3})*,\d{2}\b|\b\d+\.\d{2}\b(?!\d)/, // dinheiro formatado
  /\+?\d[\d\s().-]{7,}\d/, // telefone
]
/** Valor de string seguro: token técnico curto, sem espaço nem conteúdo livre. */
const SAFE_TOKEN = /^[A-Za-z0-9_.:/-]{1,60}$/

/**
 * Propriedades RESERVADAS do próprio PostHog, obrigatórias para a INGESTÃO — o SDK as injeta e o
 * servidor as EXIGE; se forem removidas, o PostHog descarta o evento. NÃO são conteúdo digitado pelo
 * usuário:
 *  - `token` é a chave pública do projeto (phc_…);
 *  - `distinct_id` é "$posthog_cookieless" no modo cookieless;
 *  - `$raw_user_agent` é a User-Agent do navegador: em cookieless o servidor do PostHog combina a UA
 *    bruta + o IP da conexão + um salt que gira a cada ~24h para calcular o hash efêmero da identidade
 *    e, em seguida, NÃO guarda UA/IP crus como identificador (ver docs/ANALYTICS.md). Sem ela o hash
 *    não é formável e a ingestão descarta o evento com o aviso `cookieless_missing_user_agent`.
 * Mantemos essas chaves INTACTAS, fora da varredura de formato — uma UA legítima contém trechos como
 * "537.36"/"605.1.15" que a regex de "dinheiro" (FORBIDDEN_VALUE) acusaria por engano, derrubando a
 * propriedade (foi exatamente esse o bug que zerou os eventos em 2026-12-06). As demais propriedades
 * internas "$" seguem pelo ramo de "$" abaixo, que só derruba as de formato proibido (e-mail/JWT/…).
 */
const RESERVED_PROP = new Set(['token', 'distinct_id', '$raw_user_agent'])

function isForbidden(s: string): boolean {
  return FORBIDDEN_VALUE.some((re) => re.test(s))
}

/** Mantém só rota/caminho; descarta query string (pode conter id/código). Igual ao monitoring. */
function sanitizeUrl(url: string): string {
  try {
    const u = new URL(url)
    const hash = u.hash.split('?')[0] // rota tipo #/finance; sem query
    return u.origin + u.pathname + hash
  } catch {
    return url.split('?')[0].slice(0, 200)
  }
}

/** Um valor só passa se for número/booleano, ou string técnica curta e sem formato proibido. */
function isSafeValue(value: SafeProp): value is SafeProp {
  if (value == null) return false
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'boolean') return true
  if (typeof value === 'string') return value.length <= MAX_STR && SAFE_TOKEN.test(value) && !isForbidden(value)
  return false
}

/** Mantém só as chaves permitidas com valores seguros. */
export function sanitizeProps(props: EventProps): EventProps {
  const out: EventProps = {}
  for (const k of Object.keys(props)) {
    const v = props[k]
    if (ALLOWED_PROP.has(k) && isSafeValue(v)) out[k] = v
  }
  return out
}

const URL_PROPS = ['$current_url', '$referrer', '$pathname', '$initial_current_url', '$initial_referrer', '$initial_pathname']

/**
 * Barreira final: nada sai sem passar por aqui. Saneia URLs técnicas do PostHog, remove IP, aplica a
 * allowlist nas propriedades próprias e derruba qualquer $propriedade com formato proibido. Em dúvida,
 * descarta o evento inteiro.
 */
export function beforeSend(payload: CaptureResult | null): CaptureResult | null {
  try {
    if (!payload) return payload
    const p = (payload.properties ?? {}) as Record<string, unknown>
    for (const k of URL_PROPS) if (typeof p[k] === 'string') p[k] = sanitizeUrl(p[k] as string)
    delete p.$ip
    for (const k of Object.keys(p)) {
      // Obrigatórias para ingestão (token, distinct_id): mantém sem tocar, ou o PostHog descarta o evento.
      if (RESERVED_PROP.has(k)) continue
      if (k.startsWith('$')) {
        if (typeof p[k] === 'string' && isForbidden(p[k] as string)) delete p[k] // defensivo
        continue
      }
      if (!ALLOWED_PROP.has(k) || !isSafeValue(p[k] as SafeProp)) delete p[k]
    }
    payload.properties = p
    // person_profiles:'never' já impede perfis; ainda assim, nunca mandamos atributos de pessoa.
    const anyPayload = payload as unknown as { $set?: unknown; $set_once?: unknown }
    delete anyPayload.$set
    delete anyPayload.$set_once
    return payload
  } catch {
    return null // meio-saneado nunca sai
  }
}

export function initAnalytics(): void {
  if (!ANALYTICS_ENABLED || !KEY) return
  try {
    const config: Partial<PostHogConfig> = {
      api_host: EU_INGEST,
      ui_host: EU_UI,
      // Cookieless máximo (também precisa estar ligado nas configurações do projeto no PostHog).
      cookieless_mode: 'always',
      persistence: 'memory',
      person_profiles: 'never',
      // Nada de captura automática/visual nem scripts remotos.
      autocapture: false,
      capture_pageview: false,
      capture_pageleave: false,
      capture_performance: false,
      disable_session_recording: true,
      disable_surveys: true,
      rageclick: false,
      property_denylist: ['$ip'],
      before_send: beforeSend,
    }
    posthog.init(KEY, config)
  } catch {
    // Analytics nunca derruba o app.
  }
}

/** Captura um evento explícito (fire-and-forget; nunca lança, nunca bloqueia). */
export function track(event: string, props?: EventProps): void {
  if (!ANALYTICS_ENABLED) return
  try {
    posthog.capture(event, props ? sanitizeProps(props) : undefined)
  } catch {
    /* ignora */
  }
}

/** Logout/troca de conta: zera o estado em memória (inócuo em cookieless, mas mantém a higiene). */
export function resetAnalytics(): void {
  if (!ANALYTICS_ENABLED) return
  try {
    posthog.reset()
  } catch {
    /* ignora */
  }
}

// ———————————————————————————————————————————————————————————————————————
// Taxonomia pequena e útil (ver docs/ANALYTICS.md). Nomes técnicos; nunca conteúdo.
// ———————————————————————————————————————————————————————————————————————

/** Aquisição/onboarding + navegação. */
export const trackAppOpened = () => track('app_opened')
export const trackScreen = (screen: string) => track('screen_viewed', { screen })
export const trackMenuOpened = () => track('menu_opened')
export const trackSearchUsed = () => track('global_search_used')
export const trackSignupStarted = () => track('signup_started')
export const trackSignupCompleted = (needsConfirmation: boolean) => track('signup_completed', { status: needsConfirmation ? 'needs_confirmation' : 'active' })
export const trackLoginCompleted = () => track('login_completed')
export const trackOnboardingStarted = () => track('onboarding_started')
export const trackOnboardingCompleted = () => track('onboarding_completed')

/** IA. */
export const trackAiOpened = () => track('ai_opened')
export const trackAiQuestionSent = (depth?: 'quick' | 'deep') => track('ai_question_sent', depth ? { kind: depth } : undefined)

/** Importação (source: 'statement' = extrato bancário; 'backup' = restaurar/mesclar cópia). */
export const trackImportStarted = (source: string) => track('import_started', { source })
export const trackImportCompleted = (source: string, mode?: 'merge' | 'replace') => track('import_completed', mode ? { source, mode } : { source })

/** Voz, notificações, configurações. */
export const trackVoiceCapture = () => track('voice_capture_used')
export const trackNotificationEnabled = () => track('notification_enabled')
export const trackSettingChanged = (area: string) => track('settings_changed', { area })

/**
 * Criação de conteúdo. Só coleções de conteúdo REAL do usuário viram evento — coleções internas
 * (completions, automationRuns, snapshots, passos de plano…) ficam de fora para não gerar ruído.
 */
const FEATURE_BY_COLLECTION: Partial<Record<CollectionName, string>> = {
  transactions: 'transaction',
  tasks: 'task',
  events: 'event',
  habits: 'habit',
  projects: 'project',
  goals: 'goal',
  financeGoals: 'finance_goal',
  notes: 'note',
  inbox: 'inbox_item',
  recurring: 'recurring',
  clients: 'client',
  sales: 'sale',
  subscribers: 'subscriber',
  lifePlans: 'life_plan',
  weeklyGoals: 'weekly_goal',
  challenges: 'challenge',
  meals: 'meal',
  tools: 'subscription',
  portfolio: 'portfolio_item',
}

/** Chamado pelo store quando um item NOVO é criado. Sem id/texto: só a feature e a origem. */
export function trackItemCreated(collection: CollectionName, source: 'manual' | 'assistant'): void {
  const feature = FEATURE_BY_COLLECTION[collection]
  if (!feature) return
  track('item_created', { feature, source })
}

/** Conclusão/adiamento de um item (feature = mesma taxonomia do item_created). */
export const trackItemCompleted = (feature: string) => track('item_completed', { feature })
export const trackItemPostponed = (feature: string) => track('item_postponed', { feature })
