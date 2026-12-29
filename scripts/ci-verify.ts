// Concurrent CI verification runner: executes all 5 GitHub CI checks in parallel with prefixed output and fail-fast exit.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

interface TaskResult {
  name: string
  code: number
  durationMs: number
  stdout: string
  stderr: string
}

function prefixLines(name: string, text: string): string {
  const trimmed = text.replace(/\s+$/, '')
  if (!trimmed) return ''
  return trimmed
    .split('\n')
    .map((line) => `[${name}] ${line}`)
    .join('\n')
}

const activeChildren = new Set<ChildProcessWithoutNullStreams>()
let aborting = false

function abortSiblings(): void {
  if (aborting) return
  aborting = true
  for (const child of activeChildren) {
    try {
      child.kill('SIGTERM')
    } catch {
      // ignore already-exited child
    }
  }
}

function spawnTask(name: string, cmd: string, args: readonly string[]): Promise<TaskResult> {
  return new Promise((resolve, reject) => {
    const start = performance.now()
    const child = spawn(cmd, args, {
      env: { ...process.env, ORCA_FEISHU_BOTS_RUNTIME: process.env.ORCA_FEISHU_BOTS_RUNTIME ?? 'none' },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    activeChildren.add(child)
    child.stdin.end()

    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })

    let settled = false
    const finish = (code: number, extraErr?: string) => {
      if (settled) return
      settled = true
      activeChildren.delete(child)
      const combinedStderr = extraErr ? `${stderr}\n${extraErr}`.trim() : stderr
      const result: TaskResult = {
        name,
        code,
        durationMs: Math.round(performance.now() - start),
        stdout,
        stderr: combinedStderr
      }
      if (code !== 0) {
        reject(result)
      } else {
        resolve(result)
      }
    }

    child.on('error', (err) => finish(1, err.message))
    child.on('exit', (code, signal) => finish(code ?? (signal ? 1 : 0)))
  })
}

async function runManifestAndShellCheck(): Promise<TaskResult> {
  const start = performance.now()
  const logs: string[] = []
  const td = await mkdtemp(join(tmpdir(), 'ci-manifest-'))

  try {
    // 1. Validate package.json & orca-plugin.json parity and zero runtime dependencies
    const [pkgRaw, manRaw, installSh] = await Promise.all([
      readFile('package.json', 'utf8'),
      readFile('orca-plugin.json', 'utf8'),
      readFile('scripts/install.sh', 'utf8')
    ])
    const pkg = JSON.parse(pkgRaw) as { version?: string; dependencies?: Record<string, unknown> }
    const man = JSON.parse(manRaw) as { version?: string }

    if (!pkg.version || pkg.version !== man.version) {
      throw {
        name: 'manifest',
        code: 1,
        durationMs: Math.round(performance.now() - start),
        stdout: '',
        stderr: `Version mismatch: package.json (${pkg.version}) !== orca-plugin.json (${man.version})`
      } satisfies TaskResult
    }
    if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
      throw {
        name: 'manifest',
        code: 1,
        durationMs: Math.round(performance.now() - start),
        stdout: '',
        stderr: 'Zero runtime dependencies constraint violated!'
      } satisfies TaskResult
    }
    logs.push(`Manifest version OK: ${pkg.version}, runtime deps: 0`)

    // 2. Check install.sh shell syntax
    const bashRes = await spawnTask('manifest', 'bash', ['-n', 'scripts/install.sh'])
    if (bashRes.stdout.trim()) logs.push(bashRes.stdout.trim())

    // 3. Extract and verify install.sh Python 3 fallback syntax & behavior
    const match = /python3 - [^\n]+<<'PY'\n([\s\S]*?)\nPY\b/.exec(installSh)
    if (!match) {
      throw {
        name: 'manifest',
        code: 1,
        durationMs: Math.round(performance.now() - start),
        stdout: logs.join('\n'),
        stderr: 'Missing Python fallback heredoc in scripts/install.sh'
      } satisfies TaskResult
    }
    const pyCode = match[1]
    const samplePath = join(td, 'sample.json')
    const outDir = join(td, 'out')
    await mkdir(outDir, { recursive: true })
    await writeFile(
      samplePath,
      JSON.stringify({
        error: {
          code: 'approval_required',
          message: 'Approval required',
          data: {
            fingerprint: 'fp_test_123',
            plugin: { name: 'Feishu Bots', version: '0.1.3', publisher: 'yakwu' },
            grants: {
              execution: 'worker',
              executionDescription: 'Node/Bun worker',
              capabilities: [{ kind: 'storage:own', description: 'Plugin storage' }],
              contributions: [{ kind: 'panel', name: 'Feishu Bots' }]
            }
          }
        }
      }),
      'utf8'
    )

    const pyVerify = `
import os, subprocess, sys
py_code, sample, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
compile(py_code, "scripts/install.sh:python_fallback", "exec")
subprocess.run(["python3", "-c", py_code, sample, out_dir, "yakwu/orca-feishu-bots"], check=True)
assert open(os.path.join(out_dir, "error_code")).read() == "approval_required"
assert open(os.path.join(out_dir, "fingerprint")).read() == "fp_test_123"
assert "--approve fp_test_123" in open(os.path.join(out_dir, "approve_cmd")).read()
summary = open(os.path.join(out_dir, "summary")).read()
assert "Feishu Bots (0.1.3)" in summary and "storage:own" in summary
print("install.sh Python 3 fallback verified.")
`
    const pyRes = await spawnTask('manifest', 'python3', ['-c', pyVerify, pyCode, samplePath, outDir])
    if (pyRes.stdout.trim()) logs.push(pyRes.stdout.trim())

    return {
      name: 'manifest',
      code: 0,
      durationMs: Math.round(performance.now() - start),
      stdout: logs.join('\n'),
      stderr: ''
    }
  } finally {
    await rm(td, { recursive: true, force: true }).catch(() => undefined)
  }
}

await mkdir('.ci-cache', { recursive: true })

const wallStart = performance.now()
const checks: readonly Promise<TaskResult>[] = [
  runManifestAndShellCheck(),
  spawnTask('typecheck', './node_modules/.bin/tsc', [
    '-p',
    'tsconfig.ci.json',
    '--incremental',
    '--tsBuildInfoFile',
    '.ci-cache/tsconfig.ci.tsbuildinfo'
  ]),
  spawnTask('test:fast', 'bun', ['run', 'test:fast']),
  spawnTask('test:e2e', 'bun', [
    'test',
    '--preload',
    './tests/bun-preload.ts',
    'src/feishu/feishu.test.ts',
    'src/feishu/outbound.test.ts',
    'src/bridge/e2e.test.ts'
  ]),
  spawnTask('replay', 'bun', ['run', 'replay'])
]

const tracked = checks.map((p) =>
  p.then((res) => {
    if (!aborting) {
      const lines = [`[PASS] ${res.name.padEnd(10)} ${res.durationMs}ms`]
      const out = prefixLines(res.name, res.stdout)
      if (out) lines.push(out)
      const err = prefixLines(res.name, res.stderr)
      if (err) lines.push(err)
      process.stdout.write(`${lines.join('\n')}\n`)
    }
    return res
  })
)

try {
  const results = await Promise.all(tracked)
  const wallMs = Math.round(performance.now() - wallStart)
  process.stdout.write(`ci-verify completed in ${wallMs}ms (${results.length}/${results.length} passed)\n`)
} catch (err) {
  abortSiblings()
  const failure = err as Partial<TaskResult>
  const name = failure.name ?? 'unknown'
  const durationMs = failure.durationMs ?? Math.round(performance.now() - wallStart)
  process.stderr.write(`[FAIL] ${name.padEnd(10)} ${durationMs}ms (exit ${failure.code ?? 1})\n`)
  if (failure.stdout) {
    const out = prefixLines(name, failure.stdout)
    if (out) process.stderr.write(`${out}\n`)
  }
  if (failure.stderr) {
    const errOut = prefixLines(name, failure.stderr)
    if (errOut) process.stderr.write(`${errOut}\n`)
  } else if (err instanceof Error) {
    process.stderr.write(`[${name}] ${err.stack ?? err.message}\n`)
  }
  process.exit(1)
}
