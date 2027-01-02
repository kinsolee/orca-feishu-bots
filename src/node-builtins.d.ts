// Minimal Node.js built-in ambient types for the trusted-worker runtime and MCP bridge script.
// Orca's generated .orca/types/tsconfig.json omits @types/node so plugins stay self-contained.

declare const process: {
  readonly pid: number
  readonly platform?: string
  readonly argv: string[]
  readonly env: Record<string, string | undefined>
  readonly versions?: Record<string, string | undefined>
  readonly stdin: unknown
  readonly stdout: { write(chunk: string): boolean }
  readonly stderr: { write(chunk: string): boolean }
  cwd(): string
  exit(code?: number): never
}

type NodeBufferEncoding = 'utf8' | 'base64' | 'base64url' | 'hex'
type NodeBufferLike = Uint8Array & { toString(encoding?: NodeBufferEncoding): string }

interface BufferConstructor {
  from(input: string, encoding?: NodeBufferEncoding): NodeBufferLike
  from(input: Uint8Array | ArrayBuffer | readonly number[]): NodeBufferLike
  concat(list: readonly Uint8Array[]): NodeBufferLike
}

declare const Buffer: BufferConstructor

declare module 'node:crypto' {
  export interface Hash {
    update(data: string): Hash
    digest(encoding: 'hex' | 'base64'): string
  }
  export function createHash(algorithm: 'sha256' | 'sha1'): Hash
  export function createHmac(algorithm: 'sha256', key: string): Hash
  export function randomBytes(size: number): Uint8Array & { toString(encoding: 'hex' | 'base64'): string }
  export function randomInt(min: number, max: number): number
  export function randomUUID(): string
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean
}

declare module 'node:http' {
  export interface IncomingHttpHeaders {
    authorization?: string
    'content-type'?: string
    [key: string]: string | string[] | undefined
  }
  export interface IncomingMessage {
    method?: string
    url?: string
    headers: IncomingHttpHeaders
    on(event: 'data', listener: (chunk: Uint8Array) => void): this
    on(event: 'end', listener: () => void): this
    on(event: 'error', listener: (err: Error) => void): this
    pause(): this
    destroy(): void
  }
  export interface ServerResponse {
    statusCode: number
    setHeader(name: string, value: string): void
    end(body?: string): void
  }
  export interface AddressInfo {
    address: string
    family: string
    port: number
  }
  export interface HttpUpgradeSocket {
    write(chunk: string | Uint8Array): boolean
    end(): void
    destroy(): void
    on(event: 'data', listener: (chunk: Uint8Array) => void): this
    on(event: 'close' | 'error', listener: () => void): this
  }
  export interface Server {
    listen(port: number, host: string, cb?: () => void): this
    close(cb?: (err?: Error) => void): this
    closeAllConnections?: () => void
    address(): AddressInfo | string | null
    unref(): this
    on(event: 'error', listener: (err: Error) => void): this
    on(
      event: 'upgrade',
      listener: (req: IncomingMessage, socket: HttpUpgradeSocket, head: Uint8Array) => void
    ): this
  }
  export function createServer(
    listener: (req: IncomingMessage, res: ServerResponse) => void
  ): Server
}

declare module 'node:fs/promises' {
  export interface Dirent {
    readonly name: string
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  }
  export interface Stats {
    readonly mode: number
    isSymbolicLink(): boolean
    isDirectory(): boolean
    isFile(): boolean
    readonly ino: number
    readonly size: number
    readonly mtimeMs: number
  }
  export function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>
  export function writeFile(
    path: string,
    data: string | Uint8Array,
    options?: 'utf8' | { encoding?: 'utf8'; mode?: number; flag?: string }
  ): Promise<void>
  export function chmod(path: string, mode: number): Promise<void>
  export function rename(oldPath: string, newPath: string): Promise<void>
  export function unlink(path: string): Promise<void>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function readFile(path: string): Promise<NodeBufferLike>
  export function readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>
  export function readdir(path: string): Promise<string[]>
  export function stat(path: string): Promise<Stats>
  export function lstat(path: string): Promise<Stats>
  export function symlink(target: string, path: string): Promise<void>
  export function access(path: string): Promise<void>
  export function mkdtemp(prefix: string): Promise<string>
  export function rmdir(path: string): Promise<void>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
  export function utimes(path: string, atime: Date | number, mtime: Date | number): Promise<void>
}

declare module 'node:zlib' {
  export function gzipSync(input: Uint8Array | string): NodeBufferLike
  export function gunzipSync(input: Uint8Array): NodeBufferLike
}

declare module 'node:url' {
  export function fileURLToPath(url: string): string
  export function pathToFileURL(path: string): URL
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export function basename(p: string): string
  export function dirname(p: string): string
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
}

declare module 'node:readline' {
  export interface Interface {
    on(event: 'line', listener: (line: string) => void): this
    on(event: 'close', listener: () => void): this
    close(): void
  }
  export function createInterface(options: { input: unknown; crlfDelay?: number }): Interface
}

declare module 'node:child_process' {
  export function execFile(command: string, args: string[], options: { timeout: number; windowsHide: boolean; maxBuffer: number },
    callback: (error: Error | null, stdout: string) => void): void
  export interface ChildProcessWithoutNullStreams {
    stdin: { write(chunk: string): boolean; end(): void }
    stdout: {
      setEncoding(enc: 'utf8'): void
      on(event: 'data', listener: (chunk: string) => void): void
    }
    stderr: {
      setEncoding(enc: 'utf8'): void
      on(event: 'data', listener: (chunk: string) => void): void
    }
    on(event: 'exit', listener: (code: number | null, signal: string | null) => void): void
    on(event: 'error', listener: (err: Error) => void): void
    kill(signal?: string): boolean
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options?: { env?: Record<string, string | undefined>; cwd?: string; stdio?: ['pipe', 'pipe', 'pipe'] }
  ): ChildProcessWithoutNullStreams
}

declare module 'node:sqlite' {
  export interface StatementSync {
    all(...params: unknown[]): Record<string, unknown>[]
    get(...params: unknown[]): Record<string, unknown> | undefined
    run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint }
  }
  export class DatabaseSync {
    constructor(location: string, options?: { readOnly?: boolean; open?: boolean; timeout?: number })
    exec(sql: string): void
    prepare(sql: string): StatementSync
    close(): void
  }
}

declare module 'bun:sqlite' {
  export interface BunStatement {
    all(...params: unknown[]): Record<string, unknown>[]
    get(...params: unknown[]): Record<string, unknown> | undefined
    run(...params: unknown[]): void
  }
  export class Database {
    constructor(filename?: string, options?: { readonly?: boolean; create?: boolean; strict?: boolean })
    exec(sql: string): void
    query(sql: string): BunStatement
    prepare(sql: string): BunStatement
    close(): void
  }
}
