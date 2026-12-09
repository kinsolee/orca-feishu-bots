// Zero-dependency OAuth 2.0 Device Grant client for Feishu/Lark one-click agent app creation.
// Keeps `device_code` inside closure and never logs `device_code`, `user_code`, or `client_secret`.
import { gzipSync } from 'node:zlib'
import { errText, isPlainObject, redactSecrets, sleepUnref, unrefTimer } from '../core/utils'
import { FEISHU_OPEN_DOMAIN, LARK_OPEN_DOMAIN } from '../types'

export const FEISHU_ACCOUNTS_BASE = 'https://accounts.feishu.cn'
export const LARK_ACCOUNTS_BASE = 'https://accounts.larksuite.com'
export const APP_REGISTRATION_PATH = '/oauth/v1/app/registration'
export const MINIMAL_TENANT_SCOPES: readonly string[] = [
  'im:message', 'im:message:send_as_bot', 'im:message.p2p_msg:readonly',
  'im:message.group_at_msg:readonly', 'im:message.reactions:write_only'
]
export const REQUIRED_TENANT_EVENTS: readonly string[] = ['im.message.receive_v1']

export type TenantBrand = 'feishu' | 'lark'
export interface RegistrationAddons {
  preset?: boolean; scopes?: { tenant: string[]; user: string[] }
  events?: { items: { tenant: string[]; user: string[] } }; callbacks?: { items: string[] }
}
export const buildMinimalAddons = (): RegistrationAddons => ({
  preset: false, scopes: { tenant: [...MINIMAL_TENANT_SCOPES], user: [] },
  events: { items: { tenant: [...REQUIRED_TENANT_EVENTS], user: [] } }
})
export const encodeAddons = (addons: RegistrationAddons): string =>
  Buffer.from(gzipSync(JSON.stringify(addons))).toString('base64url').replace(/=+$/, '')
export const openBaseForBrand = (brand: TenantBrand): string => (brand === 'lark' ? LARK_OPEN_DOMAIN : FEISHU_OPEN_DOMAIN)

export type AppRegistrationErrorCode = 'access_denied' | 'expired' | 'cancelled' | 'network' | 'invalid_response' | 'server_error'
export class AppRegistrationError extends Error {
  constructor(readonly code: AppRegistrationErrorCode, message: string) {
    super(message); this.name = 'AppRegistrationError'
  }
}
export interface AppRegistrationResult { appId: string; appSecret: string; openId?: string; brand: TenantBrand }
export type RegistrationStatus = { status: 'polling' } | { status: 'slow_down'; intervalMs: number } | { status: 'domain_switched'; brand: TenantBrand }
export interface StartRegistrationOptions {
  addons?: RegistrationAddons; appName?: string; appDescription?: string; createOnly?: boolean
  source?: string; signal?: AbortSignal; onStatus?: (status: RegistrationStatus) => void
}
export interface PendingAppRegistration {
  verificationUrl: string; expiresAt: number; intervalMs: number; waitForResult(): Promise<AppRegistrationResult>
}
export interface AppRegistrationClientOptions {
  fetchImpl?: typeof fetch; sleep?: (ms: number, signal: AbortSignal) => Promise<void>; now?: () => number
  accountsBase?: string; larkAccountsBase?: string; requestTimeoutMs?: number
  maxTransientPollFailures?: number; log?: (msg: string) => void
}

const readStr = (d: Record<string, unknown>, k: string): string => (typeof d[k] === 'string' ? (d[k] as string) : '')
const readPosInt = (d: Record<string, unknown>, k: string): number | undefined =>
  typeof d[k] === 'number' && Number.isFinite(d[k]) && (d[k] as number) > 0 ? Math.round(d[k] as number) : undefined
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

export class AppRegistrationClient {
  private readonly opts: Required<AppRegistrationClientOptions>

  constructor(o: AppRegistrationClientOptions = {}) {
    this.opts = {
      fetchImpl: o.fetchImpl ?? fetch, sleep: o.sleep ?? sleepUnref, now: o.now ?? Date.now,
      accountsBase: o.accountsBase ?? FEISHU_ACCOUNTS_BASE, larkAccountsBase: o.larkAccountsBase ?? LARK_ACCOUNTS_BASE,
      requestTimeoutMs: o.requestTimeoutMs ?? 15_000, maxTransientPollFailures: o.maxTransientPollFailures ?? 3,
      log: o.log ?? (() => undefined)
    }
  }

  async begin(options: StartRegistrationOptions = {}): Promise<PendingAppRegistration> {
    const signal = options.signal ?? new AbortController().signal
    if (signal.aborted) throw new AppRegistrationError('cancelled', 'Registration was cancelled')
    let data: Record<string, unknown>
    try {
      data = await this.post(this.opts.accountsBase, {
        action: 'begin', archetype: 'PersonalAgent', auth_method: 'client_secret', request_user_info: 'open_id tenant_brand'
      }, signal)
    } catch (err) {
      if (signal.aborted) throw new AppRegistrationError('cancelled', 'Registration was cancelled')
      throw err
    }

    const deviceCode = readStr(data, 'device_code'), userCode = readStr(data, 'user_code'), errorCode = readStr(data, 'error')
    if (errorCode) {
      throw new AppRegistrationError('server_error', redactSecrets(`Registration begin failed: ${readStr(data, 'error_description') || errorCode}`, [deviceCode, userCode]))
    }
    if (!deviceCode) throw new AppRegistrationError('invalid_response', 'Registration begin response is missing device_code')
    const rawUri = readStr(data, 'verification_uri_complete')
    if (!rawUri && !userCode) throw new AppRegistrationError('invalid_response', 'Registration begin response has no verification link')

    let link: URL
    try { link = rawUri ? new URL(rawUri) : new URL(`/page/launcher?user_code=${encodeURIComponent(userCode)}`, FEISHU_OPEN_DOMAIN) }
    catch { throw new AppRegistrationError('invalid_response', 'Registration begin response has no usable verification link') }
    link.searchParams.set('from', 'sdk'); link.searchParams.set('tp', 'sdk'); link.searchParams.set('source', options.source ?? 'orca-feishu-bots')
    if (options.appName) link.searchParams.set('name', options.appName)
    if (options.appDescription) link.searchParams.set('desc', options.appDescription)
    if (options.addons) link.searchParams.set('addons', encodeAddons(options.addons))
    if (options.createOnly) link.searchParams.set('createOnly', 'true')

    const expireSec = clamp(readPosInt(data, 'expire_in') ?? readPosInt(data, 'expires_in') ?? 600, 60, 1800)
    const intervalMs = clamp(readPosInt(data, 'interval') ?? 5, 1, 60) * 1000
    const expiresAt = this.opts.now() + expireSec * 1000
    return {
      verificationUrl: link.toString(), expiresAt, intervalMs,
      waitForResult: () => this.poll({ deviceCode, userCode, expiresAt, intervalMs, signal, onStatus: options.onStatus })
    }
  }

  private async poll(ctx: {
    deviceCode: string; userCode: string; expiresAt: number; intervalMs: number; signal: AbortSignal; onStatus?: (s: RegistrationStatus) => void
  }): Promise<AppRegistrationResult> {
    const { deviceCode, userCode, expiresAt, signal } = ctx
    let base = this.opts.accountsBase, brand: TenantBrand = 'feishu', switched = false
    let intervalMs = ctx.intervalMs, transientFailures = 0, skipWait = false
    const cancelled = () => new AppRegistrationError('cancelled', 'Registration was cancelled')

    for (;;) {
      if (!skipWait) await this.opts.sleep(intervalMs, signal)
      skipWait = false
      if (signal.aborted) throw cancelled()
      if (this.opts.now() >= expiresAt) throw new AppRegistrationError('expired', 'The verification link expired before it was confirmed')

      let data: Record<string, unknown>
      try { data = await this.post(base, { action: 'poll', device_code: deviceCode }, signal); transientFailures = 0 }
      catch (err) {
        if (signal.aborted) throw cancelled()
        transientFailures++
        const reason = redactSecrets(errText(err), [deviceCode, userCode])
        this.opts.log(`app registration poll failed (${transientFailures}/${this.opts.maxTransientPollFailures}): ${reason}`)
        if (transientFailures >= this.opts.maxTransientPollFailures) {
          throw err instanceof AppRegistrationError ? new AppRegistrationError(err.code, reason) : new AppRegistrationError('network', reason)
        }
        continue
      }

      const userInfo = isPlainObject(data.user_info) ? data.user_info : undefined
      if (userInfo && readStr(userInfo, 'tenant_brand') === 'lark' && !switched) {
        switched = true; brand = 'lark'; base = this.opts.larkAccountsBase
        this.opts.log('app registration: Lark tenant detected, switching to accounts.larksuite.com')
        ctx.onStatus?.({ status: 'domain_switched', brand }); skipWait = true; continue
      }

      const clientId = readStr(data, 'client_id'), clientSecret = readStr(data, 'client_secret')
      if (clientId && clientSecret) {
        const openId = userInfo ? readStr(userInfo, 'open_id') : ''
        const resultBrand: TenantBrand = brand === 'lark' || (userInfo && readStr(userInfo, 'tenant_brand') === 'lark') ? 'lark' : 'feishu'
        return { appId: clientId, appSecret: clientSecret, openId: openId || undefined, brand: resultBrand }
      }

      const error = readStr(data, 'error')
      const desc = redactSecrets(readStr(data, 'error_description') || error, [deviceCode, userCode, clientSecret])
      if (!error || error === 'authorization_pending') ctx.onStatus?.({ status: 'polling' })
      else if (error === 'slow_down') { intervalMs += 5_000; ctx.onStatus?.({ status: 'slow_down', intervalMs }) }
      else if (error === 'access_denied') throw new AppRegistrationError('access_denied', desc || 'The user denied the app creation')
      else if (error === 'expired_token') throw new AppRegistrationError('expired', desc || 'The verification link expired')
      else throw new AppRegistrationError('server_error', desc)
    }
  }

  private async post(base: string, params: Record<string, string>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const ctrl = new AbortController(), onAbort = () => ctrl.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = unrefTimer(setTimeout(() => ctrl.abort(), this.opts.requestTimeoutMs))
    try {
      const res = await this.opts.fetchImpl(`${base}${APP_REGISTRATION_PATH}`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(), signal: ctrl.signal
      })
      const text = await res.text()
      let parsed: unknown
      try { parsed = JSON.parse(text) } catch { throw new AppRegistrationError('invalid_response', `HTTP ${res.status}: registration response is not JSON`) }
      if (!isPlainObject(parsed)) throw new AppRegistrationError('invalid_response', `HTTP ${res.status}: registration response is not an object`)
      if (res.status >= 500 && !readStr(parsed, 'error')) throw new AppRegistrationError('network', `HTTP ${res.status} from registration endpoint`)
      return parsed
    } catch (err) {
      if (err instanceof AppRegistrationError) throw err
      throw new AppRegistrationError('network', errText(err))
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', onAbort)
    }
  }
}
