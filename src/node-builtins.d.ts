// Minimal Node.js built-in ambient types for the trusted-worker runtime and MCP bridge script.
// Orca's generated .orca/types/tsconfig.json omits @types/node so plugins stay self-contained.

declare const process: {
  readonly pid: number
  readonly argv: string[]
  readonly env: Record<string, string | undefined>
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
    isSymbolicLink(): boolean
  }
  export interface Stats {
    isDirectory(): boolean
  }
  export function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>
  export function writeFile(
    path: string,
    data: string,
    options?: { encoding?: 'utf8'; mode?: number }
  ): Promise<void>
  export function chmod(path: string, mode: number): Promise<void>
  export function rename(oldPath: string, newPath: string): Promise<void>
  export function unlink(path: string): Promise<void>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function readFile(path: string): Promise<NodeBufferLike>
  export function readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>
  export function readdir(path: string): Promise<string[]>
  export function stat(path: string): Promise<Stats>
  export function access(path: string): Promise<void>
  export function mkdtemp(prefix: string): Promise<string>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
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
