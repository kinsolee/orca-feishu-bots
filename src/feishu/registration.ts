// Zero-dependency OAuth 2.0 Device Grant client for Feishu/Lark one-click agent app creation.
// Keeps `device_code` inside closure and never logs `device_code`, `user_code`, or `client_secret`.
import { gzipSync } from 'node:zlib'
import { FEISHU_OPEN_DOMAIN, LARK_OPEN_DOMAIN } from '../types'

export const FEISHU_ACCOUNTS_BASE = 'https://accounts.feishu.cn'
export const LARK_ACCOUNTS_BASE = 'https://accounts.larksuite.com'
export const APP_REGISTRATION_PATH = '/oauth/v1/app/registration'

/** Least-privilege tenant (bot) scopes required by the bridge. */
export const MINIMAL_TENANT_SCOPES: readonly string[] = [
  'im:message',
  'im:message:send_as_bot',
  'im:message.p2p_msg:readonly',
  'im:message.group_at_msg:readonly',
  'im:message.reactions:write_only'
]

export const REQUIRED_TENANT_EVENTS: readonly string[] = ['im.message.receive_v1']

export type TenantBrand = 'feishu' | 'lark'

export interface RegistrationAddons {
  preset?: boolean
  scopes?: { tenant: string[]; user: string[] }
  events?: { items: { tenant: string[]; user: string[] } }
  callbacks?: { items: string[] }
}

/** Least-privilege addons (`preset: false` drops the platform's broad default template). */
export function buildMinimalAddons(): RegistrationAddons {
  return {
    preset: false,
    scopes: { tenant: [...MINIMAL_TENANT_SCOPES], user: [] },
    events: { items: { tenant: [...REQUIRED_TENANT_EVENTS], user: [] } }
  }
}

export function encodeAddons(addons: RegistrationAddons): string {
  return Buffer.from(gzipSync(JSON.stringify(addons))).toString('base64url').replace(/=+$/, '')
}

export function openBaseForBrand(brand: TenantBrand): string {
  return brand === 'lark' ? LARK_OPEN_DOMAIN : FEISHU_OPEN_DOMAIN
}

export function buildPrefillUrl(openBase: string, appId: string, addons?: RegistrationAddons): string {
  const manifest = addons ?? buildMinimalAddons()
  const { preset: _preset, ...sections } = manifest
  const url = new URL('/page/launcher', openBase)
  url.searchParams.set('clientID', appId)
  url.searchParams.set('addons', encodeAddons(sections))
  return url.toString()
}

export type AppRegistrationErrorCode =
  | 'access_denied'
  | 'expired'
  | 'cancelled'
  | 'network'
  | 'invalid_response'
  | 'server_error'

export class AppRegistrationError extends Error {
  readonly code: AppRegistrationErrorCode

  constructor(code: AppRegistrationErrorCode, message: string) {
    super(message)
    this.name = 'AppRegistrationError'
    this.code = code
  }
}

export interface AppRegistrationResult {
  appId: string
  appSecret: string
  openId?: string
  brand: TenantBrand
}

export type RegistrationStatus =
  | { status: 'polling' }
  | { status: 'slow_down'; intervalMs: number }
  | { status: 'domain_switched'; brand: TenantBrand }

export interface StartRegistrationOptions {
  addons?: RegistrationAddons
  appName?: string
  appDescription?: string
  createOnly?: boolean
  source?: string
  signal?: AbortSignal
  onStatus?: (status: RegistrationStatus) => void
}

export interface PendingAppRegistration {
  verificationUrl: string
  expiresAt: number
  intervalMs: number
  waitForResult(): Promise<AppRegistrationResult>
}

export interface AppRegistrationClientOptions {
  fetchImpl?: typeof fetch
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  now?: () => number
  accountsBase?: string
  larkAccountsBase?: string
  requestTimeoutMs?: number
  maxTransientPollFailures?: number
  log?: (msg: string) => void
}

const DEFAULT_EXPIRE_SEC = 600
const DEFAULT_INTERVAL_SEC = 5
const SLOW_DOWN_STEP_MS = 5_000

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    const maybeUnref = timer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
    signal.addEventListener('abort', done, { once: true })
  })
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readStr(data: Record<string, unknown>, key: string): string {
  const v = data[key]
  return typeof v === 'string' ? v : ''
}

function readPositiveInt(data: Record<string, unknown>, key: string): number | undefined {
  const v = data[key]
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function redactSensitive(text: string, values: readonly (string | undefined)[]): string {
  let out = text
  for (const v of values) {
    if (v && v.length >= 4) out = out.split(v).join('[redacted]')
  }
  return out
}

export class AppRegistrationClient {
  private readonly fetchImpl: typeof fetch
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly now: () => number
  private readonly accountsBase: string
  private readonly larkAccountsBase: string
  private readonly requestTimeoutMs: number
  private readonly maxTransientPollFailures: number
  private readonly log: (msg: string) => void

  constructor(options: AppRegistrationClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.sleep = options.sleep ?? defaultSleep
    this.now = options.now ?? Date.now
    this.accountsBase = options.accountsBase ?? FEISHU_ACCOUNTS_BASE
    this.larkAccountsBase = options.larkAccountsBase ?? LARK_ACCOUNTS_BASE
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000
    this.maxTransientPollFailures = options.maxTransientPollFailures ?? 3
    this.log = options.log ?? (() => undefined)
  }

  async begin(options: StartRegistrationOptions = {}): Promise<PendingAppRegistration> {
    const signal = options.signal ?? new AbortController().signal
    if (signal.aborted) {
      throw new AppRegistrationError('cancelled', 'Registration was cancelled')
    }
    let data: Record<string, unknown>
    try {
      data = await this.post(
        this.accountsBase,
        {
          action: 'begin',
          archetype: 'PersonalAgent',
          auth_method: 'client_secret',
          request_user_info: 'open_id tenant_brand'
        },
        signal
      )
    } catch (err) {
      if (signal.aborted) throw new AppRegistrationError('cancelled', 'Registration was cancelled')
      throw err
    }

    const deviceCode = readStr(data, 'device_code')
    const userCode = readStr(data, 'user_code')
    const errorCode = readStr(data, 'error')
    if (errorCode) {
      const desc = readStr(data, 'error_description') || errorCode
      throw new AppRegistrationError(
        'server_error',
        redactSensitive(`Registration begin failed: ${desc}`, [deviceCode, userCode])
      )
    }
    if (!deviceCode) {
      throw new AppRegistrationError('invalid_response', 'Registration begin response is missing device_code')
    }

    const rawUri = readStr(data, 'verification_uri_complete')
    if (!rawUri && !userCode) {
      throw new AppRegistrationError('invalid_response', 'Registration begin response has no verification link')
    }
    let link: URL
    try {
      link = rawUri
        ? new URL(rawUri)
        : new URL(`/page/launcher?user_code=${encodeURIComponent(userCode)}`, FEISHU_OPEN_DOMAIN)
    } catch {
      throw new AppRegistrationError('invalid_response', 'Registration begin response has no usable verification link')
    }
    link.searchParams.set('from', 'sdk')
    link.searchParams.set('tp', 'sdk')
    link.searchParams.set('source', options.source ?? 'orca-feishu-bots')
    if (options.appName) link.searchParams.set('name', options.appName)
    if (options.appDescription) link.searchParams.set('desc', options.appDescription)
    if (options.addons) link.searchParams.set('addons', encodeAddons(options.addons))
    if (options.createOnly) link.searchParams.set('createOnly', 'true')

    const expireSec = clamp(
      readPositiveInt(data, 'expire_in') ?? readPositiveInt(data, 'expires_in') ?? DEFAULT_EXPIRE_SEC,
      60,
      1800
    )
    const intervalMs = clamp(readPositiveInt(data, 'interval') ?? DEFAULT_INTERVAL_SEC, 1, 60) * 1000
    const expiresAt = this.now() + expireSec * 1000

    return {
      verificationUrl: link.toString(),
      expiresAt,
      intervalMs,
      waitForResult: () =>
        this.poll({ deviceCode, userCode, expiresAt, intervalMs, signal, onStatus: options.onStatus })
    }
  }

  private async poll(ctx: {
    deviceCode: string
    userCode: string
    expiresAt: number
    intervalMs: number
    signal: AbortSignal
    onStatus?: (status: RegistrationStatus) => void
  }): Promise<AppRegistrationResult> {
    const { deviceCode, userCode, expiresAt, signal } = ctx
    let base = this.accountsBase
    let brand: TenantBrand = 'feishu'
    let switched = false
    let intervalMs = ctx.intervalMs
    let transientFailures = 0
    let skipWait = false
    const cancelled = (): AppRegistrationError => new AppRegistrationError('cancelled', 'Registration was cancelled')

    for (;;) {
      if (!skipWait) await this.sleep(intervalMs, signal)
      skipWait = false
      if (signal.aborted) throw cancelled()
      if (this.now() >= expiresAt) {
        throw new AppRegistrationError('expired', 'The verification link expired before it was confirmed')
      }

      let data: Record<string, unknown>
      try {
        data = await this.post(base, { action: 'poll', device_code: deviceCode }, signal)
        transientFailures = 0
      } catch (err) {
        if (signal.aborted) throw cancelled()
        transientFailures++
        const reason = redactSensitive(err instanceof Error ? err.message : String(err), [deviceCode, userCode])
        this.log(`app registration poll failed (${transientFailures}/${this.maxTransientPollFailures}): ${reason}`)
        if (transientFailures >= this.maxTransientPollFailures) {
          throw err instanceof AppRegistrationError
            ? new AppRegistrationError(err.code, reason)
            : new AppRegistrationError('network', reason)
        }
        continue
      }

      const userInfo = isObject(data.user_info) ? data.user_info : undefined
      if (userInfo && readStr(userInfo, 'tenant_brand') === 'lark' && !switched) {
        switched = true
        brand = 'lark'
        base = this.larkAccountsBase
        this.log('app registration: Lark tenant detected, switching to accounts.larksuite.com')
        ctx.onStatus?.({ status: 'domain_switched', brand })
        skipWait = true
        continue
      }

      const clientId = readStr(data, 'client_id')
      const clientSecret = readStr(data, 'client_secret')
      if (clientId && clientSecret) {
        const openId = userInfo ? readStr(userInfo, 'open_id') : ''
        const resultBrand: TenantBrand =
          brand === 'lark' || (userInfo && readStr(userInfo, 'tenant_brand') === 'lark') ? 'lark' : 'feishu'
        return { appId: clientId, appSecret: clientSecret, openId: openId || undefined, brand: resultBrand }
      }

      const error = readStr(data, 'error')
      const desc = redactSensitive(readStr(data, 'error_description') || error, [deviceCode, userCode, clientSecret])
      switch (error) {
        case '':
        case 'authorization_pending':
          ctx.onStatus?.({ status: 'polling' })
          break
        case 'slow_down':
          intervalMs += SLOW_DOWN_STEP_MS
          ctx.onStatus?.({ status: 'slow_down', intervalMs })
          break
        case 'access_denied':
          throw new AppRegistrationError('access_denied', desc || 'The user denied the app creation')
        case 'expired_token':
          throw new AppRegistrationError('expired', desc || 'The verification link expired')
        default:
          throw new AppRegistrationError('server_error', desc)
      }
    }
  }

  private async post(
    base: string,
    params: Record<string, string>,
    signal: AbortSignal
  ): Promise<Record<string, unknown>> {
    const ctrl = new AbortController()
    const onAbort = (): void => ctrl.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => ctrl.abort(), this.requestTimeoutMs)
    const maybeUnref = timer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
    try {
      const res = await this.fetchImpl(`${base}${APP_REGISTRATION_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        signal: ctrl.signal
      })
      const text = await res.text()
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new AppRegistrationError('invalid_response', `HTTP ${res.status}: registration response is not JSON`)
      }
      if (!isObject(parsed)) {
        throw new AppRegistrationError('invalid_response', `HTTP ${res.status}: registration response is not an object`)
      }
      if (res.status >= 500 && !readStr(parsed, 'error')) {
        throw new AppRegistrationError('network', `HTTP ${res.status} from registration endpoint`)
      }
      return parsed
    } catch (err) {
      if (err instanceof AppRegistrationError) throw err
      throw new AppRegistrationError('network', err instanceof Error ? err.message : String(err))
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
  }
}
