declare module 'node:fs' {
  export const constants: { O_RDONLY: number; O_NOFOLLOW: number; O_NONBLOCK: number }
}

declare module 'node:fs/promises' {
  export function realpath(path: string): Promise<string>
  export function symlink(target: string, path: string): Promise<void>
  export function open(path: string, flags: number): Promise<{
    stat(): Promise<Stats>
    read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
    close(): Promise<void>
  }>
}

declare module 'node:path' {
  export function extname(path: string): string
  export function isAbsolute(path: string): boolean
  export function relative(from: string, to: string): string
  export const sep: string
}
