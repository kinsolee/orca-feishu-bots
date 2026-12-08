// Dynamic plugin directory probing & verification (worker-side, uses node:fs/promises)
// plus re-export of pure setup command builders.
import { access, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SetupSnapshot } from '../types'

export * from './setup-commands'

const PLUGIN_ID = 'feishu-bots'

export type PluginDirInfo = Pick<SetupSnapshot, 'pluginDir' | 'mcpBridgePath' | 'pluginDirSource'>

export const UNRESOLVED_PLUGIN_DIR: PluginDirInfo = {
  pluginDir: null,
  mcpBridgePath: null,
  pluginDirSource: 'unresolved'
}

export function currentModuleUrl(): string {
  return import.meta.url
}

/** `<dir>/src/core/setup-guide.ts` -> `<dir>`, only for `file:` URLs. */
export function pluginDirFromModuleUrl(moduleUrl: string | undefined): string | null {
  if (!moduleUrl || !moduleUrl.startsWith('file:')) return null
  try {
    return dirname(dirname(dirname(fileURLToPath(moduleUrl))))
  } catch {
    return null
  }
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
  const candidates: Array<{ source: 'module' | 'cwd'; dir: string | null }> = [
    { source: 'module', dir: pluginDirFromModuleUrl(options.moduleUrl) },
    { source: 'cwd', dir: options.cwd ?? null }
  ]
  for (const { source, dir } of candidates) {
    if (dir && (await isThisPluginRoot(dir))) {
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
