// Minimal ambient Orca plugin types for standalone CI typechecking (`tsconfig.ci.json`) without the `orca` CLI.
declare module 'orca/host' {
  export type JsonPrimitive = string | number | boolean | null
  export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue | undefined }
}

declare module 'orca/worker' {
  import type { JsonValue } from 'orca/host'
  export interface Disposable { dispose(): void }
  export interface OrcaWorkerApi {
    log(msg: string): void
    storage: {
      get(key: string): Promise<JsonValue | null>
      set(key: string, value: JsonValue): Promise<void>
      delete(key: string): Promise<void>
      keys(): Promise<string[]>
    }
    secrets: {
      get(key: string): Promise<string | null>
      set(key: string, value: string): Promise<void>
      delete(key: string): Promise<void>
    }
    settings: {
      get(): Promise<Record<string, unknown>>
      set(key: string, value: JsonValue): Promise<void>
      onDidChange(cb: () => void | Promise<void>): Disposable
    }
    panels: {
      handle<K extends keyof import('orca').PluginRequests>(
        method: K,
        handler: (
          input: import('orca').PluginRequests[K] extends { input: infer I } ? I : undefined
        ) =>
          | (import('orca').PluginRequests[K] extends { output: infer O } ? O : unknown)
          | Promise<import('orca').PluginRequests[K] extends { output: infer O } ? O : unknown>
      ): Disposable
      post<K extends keyof import('orca').PluginPanelEvents>(event: K, payload: import('orca').PluginPanelEvents[K]): void
    }
    commands: { register(id: string, handler: (args?: unknown) => unknown): Disposable }
    host: { call(method: string, params?: Record<string, unknown>): Promise<unknown> }
  }
}

declare module 'orca/testing' {
  import type { JsonValue } from 'orca/host'
  import type { PanelContext, PluginPanelEvents, PluginRequests } from 'orca'
  import type { OrcaWorkerApi } from 'orca/worker'

  type ReqInput<K extends keyof PluginRequests> = PluginRequests[K] extends { input: infer I } ? I : undefined
  type ReqOutput<K extends keyof PluginRequests> = PluginRequests[K] extends { output: infer O } ? O : unknown

  export function describe(name: string, fn: () => unknown): Promise<void>
  export function test(name: string, fn: () => unknown): Promise<void>
  export function beforeEach(fn: () => unknown): void
  export function afterEach(fn: () => unknown): void
  export const assert: {
    (value: unknown, message?: string): asserts value
    ok(value: unknown, message?: string): asserts value
    equal<T>(actual: unknown, expected: T, message?: string): asserts actual is T
    notEqual(actual: unknown, expected: unknown, message?: string): void
    deepEqual<T>(actual: unknown, expected: T, message?: string): asserts actual is T
    notDeepEqual(actual: unknown, expected: unknown, message?: string): void
    throws(fn: () => unknown, error?: RegExp | Error | ((err: unknown) => boolean)): void
    rejects(promise: Promise<unknown> | (() => Promise<unknown>), error?: RegExp | Error | ((err: unknown) => boolean)): Promise<void>
    match(value: string, re: RegExp, message?: string): void
    fail(message?: string): never
  }

  export type MockRequests = {
    [K in keyof PluginRequests]?: ReqOutput<K> | ((input: ReqInput<K>) => ReqOutput<K> | Promise<ReqOutput<K>>)
  } & Record<string, unknown>

  export type MockHost = {
    readonly calls: readonly { method: string; params: unknown }[]
    readonly refusals: readonly { method: string; code: string; message: string }[]
    callsOf(method: string): unknown[]
    respond(method: string, result: unknown): void
    data(): { storage: Record<string, unknown>; settings: Record<string, unknown>; secrets: Record<string, unknown> }
  }
  export function mockHost(options?: {
    capabilities?: readonly string[]
    results?: Record<string, unknown>
    requests?: MockRequests
    storage?: Record<string, JsonValue>
    settings?: Record<string, JsonValue>
    secrets?: Record<string, string>
  }): MockHost
  export function hostError(code: string, message?: string, retryAfterMs?: number): Error & { code: string }

  export type TestPanel = {
    readonly host: MockHost
    readonly errors: readonly { kind: 'plugin' | 'refused'; message: string; stack?: string }[]
    readonly warnings: readonly string[]
    readonly refusals: readonly { method: string; code: string; message: string }[]
    readonly persisted: { plugin: Record<string, unknown>; workspace: Record<string, unknown>; storage: Record<string, unknown> }
    find(query: Record<string, unknown>): any
    findAll(query: Record<string, unknown>): any[]
    tree(): any
    summary(): string[]
    press(target: any): Promise<void>
    type(target: any, text: string, options?: { replace?: boolean; submit?: boolean }): Promise<void>
    submit(target: any): Promise<void>
    toggle(target: any): Promise<void>
    select(target: any, value: string): Promise<void>
    valueOf(target: any): unknown
    post<K extends keyof PluginPanelEvents>(event: K, payload: PluginPanelEvents[K]): Promise<void>
    rerender(): Promise<void>
    settled(): Promise<void>
    unmount(): Promise<void>
  }
  export function mount(
    target: { default?: () => any; setup?: (ctx: PanelContext) => void | (() => void) } | (() => any),
    options?: { host?: MockHost; persisted?: { plugin?: Record<string, unknown>; workspace?: Record<string, unknown> } }
  ): Promise<TestPanel>

  export type TestWorker = {
    readonly host: MockHost
    readonly logs: readonly string[]
    readonly refusals: readonly { method: string; code: string; message: string }[]
    readonly posts: readonly { event: string; payload?: unknown; panel?: string }[]
    command(commandId: string, args?: unknown): Promise<unknown>
    request<K extends keyof PluginRequests>(name: K, input?: ReqInput<K>, caller?: { panel?: string }): Promise<ReqOutput<K>>
    deactivate(): Promise<void>
  }
  export function mountWorker(
    module: { default?: (orca: OrcaWorkerApi) => unknown; deactivate?: () => unknown; [name: string]: unknown },
    options?: { host?: MockHost; events?: readonly string[]; commands?: readonly string[] }
  ): Promise<TestWorker>
}

declare module 'orca' {
  export interface PluginRequests {}
  export interface PluginPanelEvents {}
  export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  export interface KeyValueItem { label: string; value: string; code?: boolean; tone?: Tone }
  export interface PanelContext { subscriptions: Array<{ dispose(): void }> }
  export interface Atom<T> { readonly __atomType?: T }

  export function atom<T>(initial: T): Atom<T>
  export function atom<T>(key: string, initial: T, options?: { persist?: 'plugin' | 'window' }): Atom<T>
  export function read<T>(a: Atom<T>): T
  export function set<T>(a: Atom<T>, value: T): void
  export function update<T>(a: Atom<T>, fn: (prev: T) => T): void

  export const plugin: {
    request<K extends keyof PluginRequests>(
      method: K,
      ...args: PluginRequests[K] extends { input: infer I } ? [input: I] : [input?: undefined]
    ): Promise<PluginRequests[K] extends { output: infer O } ? O : unknown>
    on<K extends keyof PluginPanelEvents>(
      event: K,
      handler: (payload: PluginPanelEvents[K]) => void
    ): { dispose(): void }
  }
  export const shell: { openExternal(url: string): Promise<void> }
  export const files: {
    saveAs(opts: { suggestedName: string; mimeType: string; data: string }): Promise<{ status: 'saved' | 'cancelled' }>
  }

  type Comp<P = Record<string, any>> = (props: P) => any
  type StrField = { onChange?: (value: string) => void; [k: string]: any }
  type BoolField = { onChange?: (checked: boolean) => void; [k: string]: any }
  export const Badge: Comp
  export const Box: Comp
  export const Button: Comp
  export const Callout: Comp
  export const Card: Comp
  export const Checkbox: Comp<BoolField>
  export const Code: Comp
  export const CodeView: Comp
  export const Collapsible: Comp
  export const EmptyState: Comp
  export const Heading: Comp
  export const IconButton: Comp
  export const Image: Comp
  export const Input: Comp<StrField>
  export const KeyValue: Comp
  export const List: Comp
  export const ListItem: Comp
  export const RelativeTime: Comp
  export const Row: Comp
  export const Select: Comp<StrField>
  export const Spinner: Comp
  export const Stack: Comp
  export const Switch: Comp<BoolField>
  export const Tab: Comp
  export const Tabs: Comp<StrField>
  export const Text: Comp
  export const Textarea: Comp<StrField>
}

declare module 'orca/jsx-runtime' {
  export function jsx(type: any, props: any, key?: any): any
  export function jsxs(type: any, props: any, key?: any): any
  export const Fragment: any
  export namespace JSX {
    type Element = any
    interface IntrinsicElements { [elemName: string]: any }
  }
}
