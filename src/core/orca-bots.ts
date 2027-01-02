// Read-only local Orca Bot discovery from ~/.orca/bots/*/bot.json.
// Uses only standard Node.js fs/path/os APIs (no Bun-only APIs, no subprocesses).
import { readdir, readFile, stat, type Dirent } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { LocalOrcaBot } from '../types'
import { isValidBotName } from './routes'
import { isPlainObject } from './utils'

export function defaultOrcaBotsDir(): string {
  return join(homedir(), '.orca', 'bots')
}

async function isDirectoryEntry(baseDir: string, entry: Dirent): Promise<boolean> {
  if (entry.isDirectory()) return true
  if (!entry.isSymbolicLink()) return false
  try {
    return (await stat(join(baseDir, entry.name))).isDirectory()
  } catch {
    return false
  }
}

const DISCOVERY_CONCURRENCY = 8

async function readBotCandidate(baseDir: string, entry: Dirent): Promise<LocalOrcaBot | null> {
  if (!(await isDirectoryEntry(baseDir, entry))) return null
  let rawText: string
  try {
    rawText = await readFile(join(baseDir, entry.name, 'bot.json'), 'utf8')
  } catch {
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return null
  }

  if (!isPlainObject(parsed) || typeof parsed.name !== 'string') return null
  const name = parsed.name.trim()
  if (!isValidBotName(name)) return null

  const id = typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : entry.name
  const agent = typeof parsed.agent === 'string' && parsed.agent.trim() ? parsed.agent.trim() : undefined

  return {
    id,
    name,
    dirName: entry.name,
    ...(agent ? { agent } : {})
  }
}

/**
 * Scans `baseDir` (default `~/.orca/bots`) for valid `<dir>/bot.json` definitions.
 * Safely ignores missing directories, non-directories, unreadable/malformed JSON,
 * and invalid bot names (empty, containing `=`, starting with `#`, or control chars).
 * Deduplicates by bot name (case-insensitively, unless `keepDuplicates`) and returns a deterministically sorted list.
 */
export async function discoverLocalOrcaBots(options?: { baseDir?: string; keepDuplicates?: boolean }): Promise<LocalOrcaBot[]> {
  const baseDir = options?.baseDir ?? defaultOrcaBotsDir()
  let entries: Dirent[]
  try {
    entries = await readdir(baseDir, { withFileTypes: true })
  } catch {
    return []
  }

  // Sort directory names first so deduplication picks the same winner regardless of FS order.
  const sortedEntries = [...entries].sort((a, b) => a.name.localeCompare(b.name))
  const candidates = new Array<LocalOrcaBot | null>(sortedEntries.length).fill(null)

  if (sortedEntries.length > 0) {
    let nextIndex = 0
    const workerCount = Math.min(DISCOVERY_CONCURRENCY, sortedEntries.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (true) {
          const idx = nextIndex++
          if (idx >= sortedEntries.length) return
          candidates[idx] = await readBotCandidate(baseDir, sortedEntries[idx])
        }
      })
    )
  }

  const seenNames = new Set<string>()
  const bots: LocalOrcaBot[] = []
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]
    if (!candidate) continue
    const dedupeKey = candidate.name.toLowerCase()
    if (!options?.keepDuplicates && seenNames.has(dedupeKey)) continue
    seenNames.add(dedupeKey)
    bots.push(candidate)
  }

  return bots.sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) ||
      a.name.localeCompare(b.name) ||
      a.dirName.localeCompare(b.dirName)
  )
}

/** The folder workspace whose path is the Bot home `~/.orca/bots/<dirName>` (separator-agnostic). */
export function findBotHomeWorkspace<T extends { kind: string; path: string }>(workspaces: readonly T[], dirName: string): T | undefined {
  const suffix = `/.orca/bots/${dirName}`.toLowerCase()
  return workspaces.find((w) => w.kind === 'folder' && w.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase().endsWith(suffix))
}
