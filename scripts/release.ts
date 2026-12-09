#!/usr/bin/env bun
/**
 * One-command release helper: syncs package.json + orca-plugin.json, runs `bun run verify`,
 * and creates a release commit + annotated `vX.Y.Z` tag (dry-run leaves git/files untouched).
 *
 * Usage:
 *   bun run release <patch|minor|major|x.y.z> [--dry-run]
 */
import { spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const ROOT = process.cwd()
const PKG_PATH = join(ROOT, 'package.json')
const MANIFEST_PATH = join(ROOT, 'orca-plugin.json')
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/

function run(cmd: string, args: string[], capture = false): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: ROOT, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c) => { stdout += c; if (!capture) process.stdout.write(c) })
    child.stderr.on('data', (c) => { stderr += c; if (!capture) process.stderr.write(c) })
    child.on('error', reject)
    child.on('exit', (code) => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

function bumpVersion(current: string, target: string): string {
  const cur = SEMVER_RE.exec(current)
  if (!cur) throw new Error(`Current version in package.json is not valid semver: ${current}`)
  const [maj, min, pat] = [Number(cur[1]), Number(cur[2]), Number(cur[3])]
  if (target === 'patch') return `${maj}.${min}.${pat + 1}`
  if (target === 'minor') return `${maj}.${min + 1}.0`
  if (target === 'major') return `${maj + 1}.0.0`
  if (SEMVER_RE.test(target)) return target
  throw new Error(`Invalid release target "${target}". Use patch | minor | major | x.y.z`)
}

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const target = args.find((a) => !a.startsWith('-'))
if (!target) {
  process.stderr.write('Usage: bun run release <patch|minor|major|x.y.z> [--dry-run]\n')
  process.exit(2)
}

const rawPkg = await readFile(PKG_PATH, 'utf8')
const rawManifest = await readFile(MANIFEST_PATH, 'utf8')
const pkg = JSON.parse(rawPkg) as { version: string }
const manifest = JSON.parse(rawManifest) as { version: string }

if (pkg.version !== manifest.version) {
  throw new Error(`Version mismatch: package.json (${pkg.version}) !== orca-plugin.json (${manifest.version})`)
}

const nextVersion = bumpVersion(pkg.version, target)
const tag = `v${nextVersion}`

process.stdout.write(`Release plan${dryRun ? ' (DRY RUN)' : ''}: ${pkg.version} -> ${nextVersion} (tag ${tag})\n`)
process.stdout.write(`  - package.json:      ${pkg.version} -> ${nextVersion}\n`)
process.stdout.write(`  - orca-plugin.json:  ${manifest.version} -> ${nextVersion}\n`)

if (!dryRun) {
  const status = await run('git', ['status', '--porcelain'], true)
  if (status.code !== 0 || status.stdout.trim()) {
    throw new Error('Working tree is not clean. Commit or stash changes before releasing.')
  }
}

const nextPkg = `${JSON.stringify({ ...pkg, version: nextVersion }, null, 2)}\n`
const nextManifest = `${JSON.stringify({ ...manifest, version: nextVersion }, null, 2)}\n`

if (dryRun) {
  process.stdout.write('\nRunning verification gate (bun run verify)...\n')
  const v = await run('bun', ['run', 'verify'])
  if (v.code !== 0) process.exit(v.code)
  process.stdout.write(`\n[DRY RUN] Verification passed. No files modified, no commit/tag created.\n`)
  process.exit(0)
}

await writeFile(PKG_PATH, nextPkg, { encoding: 'utf8' })
await writeFile(MANIFEST_PATH, nextManifest, { encoding: 'utf8' })

const v = await run('bun', ['run', 'verify'])
if (v.code !== 0) {
  await writeFile(PKG_PATH, rawPkg, { encoding: 'utf8' })
  await writeFile(MANIFEST_PATH, rawManifest, { encoding: 'utf8' })
  process.stderr.write('Verification failed; reverted package.json and orca-plugin.json.\n')
  process.exit(v.code)
}

const add = await run('git', ['add', 'package.json', 'orca-plugin.json'], true)
const commit = add.code === 0 ? await run('git', ['commit', '-m', `chore(release): ${tag}`], true) : add
const tagRes = commit.code === 0 ? await run('git', ['tag', '-a', tag, '-m', tag], true) : commit
if (tagRes.code !== 0) {
  process.stderr.write(`Git release step failed:\n${tagRes.stderr || tagRes.stdout}\n`)
  process.exit(tagRes.code)
}

process.stdout.write(`\nCreated release commit & tag ${tag}.\nPush when ready: git push origin main --follow-tags\n`)
