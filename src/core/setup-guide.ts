// Dynamic plugin directory probing, stable MCP bridge sync (worker-side, uses node:fs/promises)
// plus re-export of pure setup command builders.
import { randomUUID } from 'node:crypto'
import { access, chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SetupSnapshot } from '../types'

export * from './setup-commands'

const PLUGIN_ID = 'feishu-bots'
const MAX_MODULE_ANCESTOR_LEVELS = 4

export const defaultStableMcpBridgePath = (): string => join(homedir(), '.orca-feishu-bots', 'mcp-bridge.ts')

export type PluginDirInfo = Pick<SetupSnapshot, 'pluginDir' | 'mcpBridgePath' | 'pluginDirSource'>

export const UNRESOLVED_PLUGIN_DIR: PluginDirInfo = {
  pluginDir: null,
  mcpBridgePath: null,
  pluginDirSource: 'unresolved'
}

export function currentModuleUrl(): string {
  return import.meta.url
}

/** Walks up from `dirname(fileURLToPath(moduleUrl))` (up to 4 ancestor levels) for bundled & source layouts. */
export function candidateDirsFromModuleUrl(
  moduleUrl: string | undefined,
  maxLevels = MAX_MODULE_ANCESTOR_LEVELS
): string[] {
  if (!moduleUrl || !moduleUrl.startsWith('file:')) return []
  let dir: string
  try {
    dir = dirname(fileURLToPath(moduleUrl))
  } catch {
    return []
  }
  const dirs: string[] = []
  for (let i = 0; i <= maxLevels; i++) {
    dirs.push(dir)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return dirs
}

/** `<dir>/src/core/setup-guide.ts` -> `<dir>`, only for `file:` URLs. */
export function pluginDirFromModuleUrl(moduleUrl: string | undefined): string | null {
  return candidateDirsFromModuleUrl(moduleUrl, 2)[2] ?? null
}

async function isThisPluginRoot(dir: string): Promise<boolean> {
  try {
    await access(join(dir, 'scripts', 'mcp-bridge.ts'))
    const manifest = JSON.parse(await readFile(join(dir, 'orca-plugin.json'), 'utf8')) as { id?: unknown }
    return manifest.id === PLUGIN_ID
  } catch {
    return false
  }
}

export async function resolvePluginDir(options: { moduleUrl?: string; cwd?: string }): Promise<PluginDirInfo> {
  const candidates: Array<{ source: 'module' | 'cwd'; dir: string }> = [
    ...candidateDirsFromModuleUrl(options.moduleUrl).map((dir) => ({ source: 'module' as const, dir })),
    ...(options.cwd ? [{ source: 'cwd' as const, dir: options.cwd }] : [])
  ]
  for (const { source, dir } of candidates) {
    if (await isThisPluginRoot(dir)) {
      const root = resolve(dir)
      return {
        pluginDir: root,
        mcpBridgePath: join(root, 'scripts', 'mcp-bridge.ts'),
        pluginDirSource: source
      }
    }
  }
  return UNRESOLVED_PLUGIN_DIR
}

/** Atomically mirrors `scripts/mcp-bridge.ts` into a version-independent path so plugin updates never break Bot MCP configs. */
export async function syncStableMcpBridge(
  sourcePath: string,
  targetPath = defaultStableMcpBridgePath()
): Promise<string> {
  const content = await readFile(sourcePath, 'utf8')
  const resolvedTarget = resolve(targetPath)
  const existing = await readFile(resolvedTarget, 'utf8').catch(() => null)
  if (existing === content) return resolvedTarget
  await mkdir(dirname(resolvedTarget), { recursive: true, mode: 0o700 })
  const tmpPath = `${resolvedTarget}.${process.pid}-${randomUUID()}.tmp`
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o700 })
    await chmod(tmpPath, 0o700)
    await rename(tmpPath, resolvedTarget)
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined)
    throw err
  }
  return resolvedTarget
}
