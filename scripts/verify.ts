// Parallel verification gate: runs typecheck, validate, check, unit tests, and PBT concurrently.
import { spawn } from 'node:child_process'

interface TaskSpec {
  name: string
  cmd: string
  args: string[]
}

const TASKS: readonly TaskSpec[] = [
  { name: 'typecheck', cmd: './node_modules/.bin/tsc', args: ['-p', '.'] },
  { name: 'validate', cmd: 'orca', args: ['plugin', 'validate', '.', '--json'] },
  { name: 'check', cmd: 'orca', args: ['plugin', 'check', '.', '--json'] },
  { name: 'test', cmd: 'orca', args: ['plugin', 'test', '.', '--json'] },
  { name: 'test:pbt', cmd: 'bun', args: ['test', 'tests/pbt.test.ts'] }
]

interface TaskResult {
  name: string
  code: number
  durationMs: number
  stdout: string
  stderr: string
}

function runTask(task: TaskSpec): Promise<TaskResult> {
  return new Promise((resolve) => {
    const start = performance.now()
    const child = spawn(task.cmd, task.args, {
      env: { ...process.env, ORCA_FEISHU_BOTS_RUNTIME: process.env.ORCA_FEISHU_BOTS_RUNTIME ?? 'none' },
      stdio: ['pipe', 'pipe', 'pipe']
    })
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
    child.on('error', (err) => {
      resolve({
        name: task.name,
        code: 1,
        durationMs: Math.round(performance.now() - start),
        stdout,
        stderr: `${stderr}\n${err.message}`.trim()
      })
    })
    child.on('exit', (code) => {
      resolve({
        name: task.name,
        code: code ?? 1,
        durationMs: Math.round(performance.now() - start),
        stdout,
        stderr
      })
    })
  })
}

const wallStart = performance.now()
const results = await Promise.all(TASKS.map(runTask))
const wallMs = Math.round(performance.now() - wallStart)

let failed = false
for (const r of results) {
  const status = r.code === 0 ? 'PASS' : 'FAIL'
  process.stdout.write(`[${status}] ${r.name.padEnd(10)} ${r.durationMs}ms\n`)
  if (r.code !== 0) {
    failed = true
    if (r.stdout.trim()) process.stderr.write(`--- ${r.name} stdout ---\n${r.stdout.trim()}\n`)
    if (r.stderr.trim()) process.stderr.write(`--- ${r.name} stderr ---\n${r.stderr.trim()}\n`)
  }
}

process.stdout.write(`verify completed in ${wallMs}ms (${results.filter((r) => r.code === 0).length}/${results.length} passed)\n`)
if (failed) process.exit(1)
