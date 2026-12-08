import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import { AGENT_PLATFORMS, formatOrcaBotOptionLabel, resolveAgentPlatform } from './agent-platforms'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

describe('agent-platforms', () => {
  test('maps known agent names case-insensitively to formatted labels and PNG asset paths', () => {
    assert.deepEqual(resolveAgentPlatform('claude'), {
      key: 'claude',
      label: 'Claude',
      iconSrc: 'assets/agents/claude.png'
    })
    assert.deepEqual(resolveAgentPlatform('  CLAUDE  '), {
      key: 'claude',
      label: 'Claude',
      iconSrc: 'assets/agents/claude.png'
    })
    assert.deepEqual(resolveAgentPlatform('claude-code'), {
      key: 'claude',
      label: 'Claude',
      iconSrc: 'assets/agents/claude.png'
    })
    assert.deepEqual(resolveAgentPlatform('Antigravity'), {
      key: 'antigravity',
      label: 'Antigravity',
      iconSrc: 'assets/agents/antigravity.png'
    })
    assert.deepEqual(resolveAgentPlatform('CODEX'), {
      key: 'codex',
      label: 'Codex',
      iconSrc: 'assets/agents/codex.png'
    })
    assert.deepEqual(resolveAgentPlatform('gemini'), {
      key: 'gemini',
      label: 'Gemini',
      iconSrc: 'assets/agents/gemini.png'
    })
    assert.deepEqual(resolveAgentPlatform('Gemini-CLI'), {
      key: 'gemini',
      label: 'Gemini',
      iconSrc: 'assets/agents/gemini.png'
    })
    assert.deepEqual(resolveAgentPlatform('opencode'), {
      key: 'opencode',
      label: 'OpenCode',
      iconSrc: 'assets/agents/opencode.png'
    })
    assert.deepEqual(resolveAgentPlatform('Open-Code'), {
      key: 'opencode',
      label: 'OpenCode',
      iconSrc: 'assets/agents/opencode.png'
    })
  })

  test('falls back cleanly for unknown, prototype, or missing agent names', () => {
    assert.deepEqual(resolveAgentPlatform('cursor'), {
      key: 'default',
      label: 'cursor',
      iconSrc: 'assets/agents/default.png'
    })
    assert.deepEqual(resolveAgentPlatform('  MyAgent  '), {
      key: 'default',
      label: 'MyAgent',
      iconSrc: 'assets/agents/default.png'
    })
    assert.deepEqual(resolveAgentPlatform('toString'), {
      key: 'default',
      label: 'toString',
      iconSrc: 'assets/agents/default.png'
    })
    assert.deepEqual(resolveAgentPlatform('constructor'), {
      key: 'default',
      label: 'constructor',
      iconSrc: 'assets/agents/default.png'
    })
    assert.deepEqual(resolveAgentPlatform(undefined), {
      key: 'default',
      label: 'Orca Bot',
      iconSrc: 'assets/agents/default.png'
    })
    assert.deepEqual(resolveAgentPlatform('   '), {
      key: 'default',
      label: 'Orca Bot',
      iconSrc: 'assets/agents/default.png'
    })
  })

  test('formats OrcaBotPicker dropdown option labels with platform name and webhook reuse indicator', () => {
    assert.equal(formatOrcaBotOptionLabel({ name: '主理人', agent: 'claude' }, true), '主理人 · Claude · 可复用 Webhook')
    assert.equal(formatOrcaBotOptionLabel({ name: 'Issue 管家', agent: 'antigravity' }, false), 'Issue 管家 · Antigravity')
    assert.equal(formatOrcaBotOptionLabel({ name: 'Issue 管家' }, false), 'Issue 管家')
    assert.equal(formatOrcaBotOptionLabel({ name: '主理人' }, true), '主理人 · 可复用 Webhook')
    assert.equal(formatOrcaBotOptionLabel({ name: 'Ops', agent: 'opencode' }, true), 'Ops · OpenCode · 可复用 Webhook')
    assert.equal(formatOrcaBotOptionLabel({ name: 'Custom', agent: 'cursor' }, false), 'Custom · cursor')
  })

  test('all referenced agent platform icon assets exist and are valid PNG files', async () => {
    for (const platform of Object.values(AGENT_PLATFORMS)) {
      assert.match(platform.iconSrc, /^assets\/agents\/[a-z]+\.png$/)
      const bytes = await readFile(resolve(PLUGIN_ROOT, platform.iconSrc))
      assert.ok(bytes.byteLength > 24, `${platform.iconSrc} should be a non-empty PNG`)
      assert.deepEqual(Array.from(bytes.subarray(0, 8)), [...PNG_SIGNATURE], `${platform.iconSrc} should start with PNG header`)
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const width = view.getUint32(16)
      const height = view.getUint32(20)
      assert.ok(width >= 32 && height >= 32, `${platform.iconSrc} dimensions (${width}x${height}) should be crisp`)
    }
  })
})
