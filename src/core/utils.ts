// Shared pure micro-utilities (zero Node built-ins; safe for worker and declarative panel imports).

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function unrefTimer<T>(timer: T): T {
  ;(timer as unknown as { unref?: () => void })?.unref?.()
  return timer
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function redactSecrets(text: string, values: readonly (string | undefined)[]): string {
  let out = text
  for (const v of values) {
    if (v && v.length >= 4) out = out.split(v).join('[redacted]')
  }
  return out
}

export function createSerialQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn)
    chain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }
}

export function createKeyedSerialQueue(): <T>(key: string, fn: () => Promise<T>) => Promise<T> {
  const chains = new Map<string, Promise<unknown>>()
  return <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = chains.get(key) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    chains.set(key, tail)
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key)
    })
    return run
  }
}

export function sleepUnref(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = unrefTimer(setTimeout(done, ms))
    signal?.addEventListener('abort', done, { once: true })
  })
}
