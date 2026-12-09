import { assert, describe, test } from 'orca/testing'
import {
  addTokenCounts,
  estimateModelCost,
  formatCostUsd,
  formatTokenCount,
  lookupModelPrice,
  makeTokenCounts,
  normalizeModelName
} from './pricing'

describe('Official model pricing engine', () => {
  test('strips proxy/router prefixes, date stamps, and effort suffixes accurately', () => {
    assert.equal(normalizeModelName('linkyrouter-ccmax/claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5')
    assert.equal(normalizeModelName('anthropic/claude-opus-4.6'), 'claude-opus-4-6')
    assert.equal(normalizeModelName('openrouter/anthropic/claude-4-5-haiku:thinking'), 'claude-haiku-4-5')
    assert.equal(normalizeModelName('us.anthropic.claude-3-5-haiku-20241022-v1:0'), 'claude-haiku-3-5')
    assert.equal(normalizeModelName('linkyrouter-codex/gpt-5.3-codex-high'), 'gpt-5.3')
    assert.equal(normalizeModelName('openai/gpt-4.1-mini-2025-04-14'), 'gpt-4.1-mini')
    assert.equal(normalizeModelName('google/gemini-2.5-pro-preview-03-25'), 'gemini-2.5-pro')
    assert.equal(normalizeModelName('vertex/gemini-3-flash-preview'), 'gemini-3-flash')
    assert.equal(normalizeModelName('customproxy/o1'), 'o1')
    assert.equal(normalizeModelName('customproxy/o3'), 'o3')
    assert.equal(normalizeModelName('customproxy/o3:high'), 'o3')
    assert.equal(normalizeModelName('customproxy/o4-mini'), 'o4-mini')
    assert.equal(normalizeModelName('customproxy/o3000'), 'customproxy/o3000')
    assert.equal(lookupModelPrice('customproxy/o3')?.input, 2)
  })

  test('computes exact USD cost for Claude (including 5m and 1h cache writes), OpenAI, and Gemini', () => {
    // Claude Sonnet 4.5: $3/M in, $15/M out, $0.30/M cacheRead, $3.75/M cacheWrite5m, $6.00/M cacheWrite1h
    const claudeTokens = makeTokenCounts({
      input: 1_000_000,
      output: 100_000,
      cacheRead: 2_000_000,
      cacheWrite: 1_500_000,
      cacheWrite5m: 1_000_000,
      cacheWrite1h: 500_000
    })
    const claudeRes = estimateModelCost('linkyrouter-ccmax/claude-sonnet-4-5', claudeTokens)
    assert.equal(claudeRes.pricingStatus, 'priced')
    assert.equal(claudeRes.canonicalModel, 'claude-sonnet-4-5')
    // 3.0 + 1.5 + 0.6 + 3.75 + 3.0 = 11.85
    assert.equal(claudeRes.costUsd, 11.85)

    // Claude Opus 4.1: $15/M in, $75/M out, $1.50/M cacheRead
    assert.equal(lookupModelPrice('claude-opus-4.1')?.input, 15)
    assert.equal(lookupModelPrice('claude-opus-4.6')?.input, 5)

    // OpenAI GPT-5.4: $2.50/M in, $15/M out, $0.25/M cacheRead
    const gptTokens = makeTokenCounts({ input: 500_000, output: 100_000, cacheRead: 1_000_000 })
    const gptRes = estimateModelCost('openai/gpt-5.4', gptTokens)
    assert.equal(gptRes.pricingStatus, 'priced')
    // 1.25 + 1.50 + 0.25 = 3.00
    assert.equal(gptRes.costUsd, 3)

    // o4-mini & o3
    assert.equal(lookupModelPrice('o3')?.input, 2)
    assert.equal(lookupModelPrice('o4-mini')?.output, 4.4)

    // Google Gemini 2.5 Flash: $0.30/M in, $2.50/M out, $0.03/M cacheRead
    const gemRes = estimateModelCost(
      'google/gemini-2.5-flash',
      makeTokenCounts({ input: 1_000_000, output: 200_000, cacheRead: 1_000_000 })
    )
    assert.equal(gemRes.pricingStatus, 'priced')
    // 0.30 + 0.50 + 0.03 = 0.83
    assert.equal(gemRes.costUsd, 0.83)
  })

  test('degrades unknown or unreleased preview codenames to unpriced without guessing', () => {
    const tokens = makeTokenCounts({ input: 100_000, output: 20_000 })
    for (const unknown of [
      'gemini-4-neon-high',
      'gemini-pro-orchestrator-neon',
      'linkyrouter-ccmax/claude-opus-5-5',
      'linkyrouter-codex/gpt-6.1-sol',
      'internal-secret-model-x'
    ]) {
      const res = estimateModelCost(unknown, tokens)
      assert.equal(res.pricingStatus, 'unpriced', `expected ${unknown} to be unpriced`)
      assert.equal(res.costUsd, null, `expected ${unknown} costUsd to be null`)
      assert.equal(res.canonicalModel, null)
    }
  })

  test('formats token counts, USD costs, and aggregates TokenCounts cleanly', () => {
    const combined = addTokenCounts(
      makeTokenCounts({ input: 100, output: 50, cacheRead: 200 }),
      makeTokenCounts({ input: 40, output: 10, cacheWrite: 500, cacheWrite5m: 500 })
    )
    assert.equal(combined.total, 900)
    assert.equal(combined.cacheWrite5m, 500)

    assert.equal(formatTokenCount(0), '0')
    assert.equal(formatTokenCount(850), '850')
    assert.equal(formatTokenCount(12_450), '12.4K')
    assert.equal(formatTokenCount(1_850_000), '1.85M')

    assert.equal(formatCostUsd(null), '—')
    assert.equal(formatCostUsd(0, true), '—')
    assert.equal(formatCostUsd(0, false), '$0.00')
    assert.equal(formatCostUsd(0.002, false), '<$0.01')
    assert.equal(formatCostUsd(0.42, true), '$0.42+')
  })
})
