// Minimal ambient types for dual-runtime (Bun + Node `orca plugin test`) test files.
declare module 'node:test' {
  export function describe(name: string, fn: () => void | Promise<void>): void
  export function test(name: string, fn: () => void | Promise<void>): void
  export function test(name: string, options: { timeout: number }, fn: () => void | Promise<void>): void
  export function beforeEach(fn: () => void | Promise<void>): void
  export function afterEach(fn: () => void | Promise<void>): void
}

declare module 'node:assert/strict' {
  const assert: {
    (value: unknown, message?: string): asserts value
    ok(value: unknown, message?: string): asserts value
    equal<T>(actual: unknown, expected: T, message?: string): asserts actual is T
    notEqual(actual: unknown, expected: unknown, message?: string): void
    deepEqual<T>(actual: unknown, expected: T, message?: string): asserts actual is T
    notDeepEqual(actual: unknown, expected: unknown, message?: string): void
    fail(message?: string): never
  }
  export default assert
}

declare module 'bun:test' {
  export const mock: {
    module(moduleName: string, factory: () => Record<string, unknown>): void
  }
}
