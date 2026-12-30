// Named panel check scenarios for `orca plugin check`.
import { defineCheck } from 'orca/testing'
import type { BridgeSnapshot } from './types'

const NOW = 1_765_000_000_000

const SAMPLE_LOCAL_ORCA_BOTS: BridgeSnapshot['localOrcaBots'] = [
  { id: 'orca-dev', name: '开发专家', dirName: 'bot-8', agent: 'antigravity' },
  { id: 'orca-prod', name: '产品专家', dirName: 'bot-3', agent: 'claude' },
  { id: 'orca-coder', name: 'CoderBot', dirName: 'coder', agent: 'claude' },
  { id: 'orca-review', name: 'ReviewBot', dirName: 'reviewer', agent: 'antigravity' },
  { id: 'orca-codex', name: 'CodexBot', dirName: 'codex', agent: 'codex' },
  { id: 'orca-gemini', name: 'GeminiBot', dirName: 'gemini', agent: 'gemini' },
  { id: 'orca-opencode', name: 'OpenCodeBot', dirName: 'opencode', agent: 'opencode' },
  { id: 'orca-plain', name: 'Issue 管家', dirName: 'issue' }
]

const SAMPLE_KNOWN_WEBHOOKS: BridgeSnapshot['knownWebhookBots'] = {
  CoderBot: { botName: 'CoderBot', sourceLabel: 'Coder', maskedUrl: 'https://hooks.orca.local/…' },
  ReviewBot: { botName: 'ReviewBot', sourceLabel: 'Reviewer', maskedUrl: 'https://hooks.orca.local/…' }
}

const BASE_SNAPSHOT: BridgeSnapshot = {
  bots: [],
  localOrcaBots: [],
  knownWebhookBots: {},
  settings: { callbackPort: 0, requestTimeoutSec: 600, autoConnect: true, enableUsageAttribution: true, enableGroupRelay: true, groupRelayMaxRounds: 3 },
  registration: { state: 'idle' },
  setup: {
    pluginDir: '/Users/demo/orca-feishu-bots',
    mcpBridgePath: '/Users/demo/orca-feishu-bots/scripts/mcp-bridge.ts',
    pluginDirSource: 'module',
    callbackUrl: 'http://127.0.0.1:41234',
    mcpLastSeenAt: NOW - 60_000
  },
  recentRequests: [],
  stats: {
    totalRequests: 0,
    inFlight: 0,
    completed: 0,
    failedOrTimeout: 0,
    notifications: 0,
    connectedBots: 0,
    totalBots: 0,
    dedupedMessages: 0,
    bindingsCount: 0
  }
}

const ONLINE_BOTS: BridgeSnapshot['bots'] = [
  {
    id: 'bot_coder',
    name: 'Coder',
    appId: 'cli_a1b2c3d4',
    domain: 'https://open.feishu.cn',
    targetBot: 'CoderBot',
    hasAppSecret: true,
    webhookConfigured: true,
    webhookUrlPreview: 'https://hooks.orca.local/…',
    groupWebhookConfigured: true,
    groupWebhookUrlPreview: 'https://group.invalid/…',
    fastWebhookConfigured: true,
    fastWebhookUrlPreview: 'https://fast.orca.local/…',
    routes: [{ name: 'CoderBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.local/…', isDefault: true }],
    allowedChatIds: ['oc_group_alpha'],
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place',
    sessionMode: 'chat',
    autoConnect: true,
    connection: {
      state: 'connected',
      since: NOW - 300_000,
      lastEventAt: NOW - 15_000,
      botOpenId: 'ou_ab…90ef',
      botName: 'Coder',
      botInfoStatus: 'ok',
      botInfoRetryCount: 0
    },
    ownerStatus: 'paired',
    ownerPairing: {
      ownerOpenId: 'ou_12…7890',
      ownerUnionId: 'on_aa…bbcc',
      ownerName: 'Yak',
      pairedAt: NOW - 86_400_000
    },
    stats: { totalRequests: 12, inFlight: 1, completed: 11, failedOrTimeout: 0, notifications: 2 },
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 15_000
  },
  {
    id: 'bot_reviewer',
    name: 'Reviewer',
    appId: 'cli_e5f6g7h8',
    domain: 'https://open.larksuite.com',
    targetBot: 'ReviewBot',
    hasAppSecret: true,
    webhookConfigured: true,
    webhookUrlPreview: 'https://hooks.orca.local/…',
    routes: [{ name: 'ReviewBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.local/…', isDefault: true }],
    allowedChatIds: ['oc_group_alpha', 'oc_group_beta'],
    allowGroupPrefixWithoutMention: true,
    groupReplyMode: 'owner-dm',
    sessionMode: 'new',
    autoConnect: true,
    connection: {
      state: 'connected',
      since: NOW - 120_000,
      botOpenId: 'ou_cd…1234',
      botName: 'Reviewer',
      botInfoStatus: 'ok',
      botInfoRetryCount: 0
    },
    ownerStatus: 'awaiting_first_dm',
    ownerPairing: {
      expectedOwnerUnionId: 'on_aa…bbcc',
      copiedFromBotId: 'bot_coder',
      expectedOwnerAppId: 'cli_e5f6g7h8',
      expectedOwnerSetAt: NOW - 60_000
    },
    stats: { totalRequests: 3, inFlight: 0, completed: 3, failedOrTimeout: 0, notifications: 0 },
    createdAt: NOW - 3_600_000,
    updatedAt: NOW - 60_000
  }
]

const SAMPLE_REQUESTS: BridgeSnapshot['recentRequests'] = [
  {
    requestId: 'req_1',
    botId: 'bot_coder',
    botName: 'Coder',
    kind: 'request',
    messageId: 'om_1',
    chatId: 'oc_12…5678',
    chatType: 'p2p',
    conversationKey: 'conv_abc123',
    targetBot: 'CoderBot',
    senderName: 'Yak',
    status: 'dispatched',
    promptSummary: '帮我检查当前分支的类型错误',
    createdAt: NOW - 20_000,
    updatedAt: NOW - 10_000
  },
  {
    requestId: 'req_2',
    botId: 'bot_reviewer',
    botName: 'Reviewer',
    kind: 'request',
    messageId: 'om_2',
    chatId: 'oc_group_alpha',
    chatType: 'group',
    conversationKey: 'conv_def456',
    targetBot: 'ReviewBot',
    senderName: 'Yak',
    status: 'posted',
    outcome: 'completed',
    repliedToOwnerDm: true,
    promptSummary: 'review PR #12',
    answerPreview: '整体结构清晰，发现 1 处边界条件可优化。',
    createdAt: NOW - 180_000,
    updatedAt: NOW - 120_000
  },
  {
    requestId: 'ntf_3',
    botId: 'bot_coder',
    botName: 'Coder',
    kind: 'notify',
    messageId: 'om_1',
    chatId: 'oc_12…5678',
    chatType: 'p2p',
    conversationKey: 'conv_abc123',
    targetBot: 'CoderBot',
    senderName: 'CoderBot',
    status: 'posted',
    outcome: 'completed',
    promptSummary: 'CI 全部通过，测试耗时 18s。',
    createdAt: NOW - 300_000,
    updatedAt: NOW - 300_000
  }
]

export default defineCheck({
  empty: {
    requests: {
      'bridge.getSnapshot': () => BASE_SNAPSHOT
    }
  },
  multiOnline: {
    requests: {
      'bridge.getSnapshot': () => ({
        ...BASE_SNAPSHOT,
        bots: ONLINE_BOTS,
        recentRequests: SAMPLE_REQUESTS,
        stats: {
          ...BASE_SNAPSHOT.stats,
          totalRequests: 15,
          inFlight: 1,
          completed: 14,
          notifications: 2,
          connectedBots: 2,
          totalBots: 2
        }
      })
    }
  },
  ownerPairing: {
    persisted: { plugin: { selectedBotId: 'bot_reviewer', activeTab: 'bots' } },
    requests: {
      'bridge.getSnapshot': () => ({
        ...BASE_SNAPSHOT,
        bots: [
          ONLINE_BOTS[0],
          {
            ...ONLINE_BOTS[1],
            ownerStatus: 'unpaired',
            ownerPairing: {
              pendingCode: {
                code: '482910',
                createdAt: NOW - 10_000,
                expiresAt: NOW + 590_000,
                attempts: 0,
                maxAttempts: 5
              }
            }
          }
        ],
        stats: {
          ...BASE_SNAPSHOT.stats,
          connectedBots: 2,
          totalBots: 2
        }
      })
    }
  },
  oneClickRegistration: {
    persisted: { plugin: { activeTab: 'add' } },
    requests: {
      'bridge.getSnapshot': () => ({
        ...BASE_SNAPSHOT,
        bots: ONLINE_BOTS,
        registration: {
          state: 'waiting',
          verificationUrl: 'https://open.feishu.cn/page/launcher?user_code=DEMO',
          expiresAt: NOW + 500_000,
          brand: 'feishu'
        },
        stats: {
          ...BASE_SNAPSHOT.stats,
          connectedBots: 2,
          totalBots: 2
        }
      })
    }
  },
  recentRequests: {
    persisted: { plugin: { activeTab: 'activity' } },
    requests: {
      'bridge.getSnapshot': () => ({
        ...BASE_SNAPSHOT,
        bots: ONLINE_BOTS,
        recentRequests: SAMPLE_REQUESTS,
        stats: {
          ...BASE_SNAPSHOT.stats,
          totalRequests: 15,
          inFlight: 1,
          completed: 14,
          notifications: 2,
          connectedBots: 2,
          totalBots: 2,
          retainedRequests: 3
        }
      })
    }
  },
  backupImport: {
    persisted: { plugin: { activeTab: 'bots' } },
    requests: {
      'bridge.getSnapshot': () => ({
        ...BASE_SNAPSHOT,
        bots: ONLINE_BOTS,
        stats: {
          ...BASE_SNAPSHOT.stats,
          connectedBots: 2,
          totalBots: 2
        }
      }),
      'draft.get': () => ({
        activeTab: 'bots',
        importJsonDraft: '{"schemaVersion":1,"includesAppSecrets":false,"bots":[]}',
        updatedAt: NOW
      })
    }
  },
  needsAppSecret: {
    persisted: { plugin: { activeTab: 'bots', selectedBotId: 'bot_imported' } },
    requests: {
      'bridge.getSnapshot': () => ({
        ...BASE_SNAPSHOT,
        bots: [
          {
            ...ONLINE_BOTS[0],
            id: 'bot_imported',
            name: 'Imported Bot',
            appId: 'cli_imported_1',
            hasAppSecret: false,
            connection: { state: 'offline', since: NOW, botInfoStatus: 'idle', botInfoRetryCount: 0 }
          }
        ],
        stats: {
          ...BASE_SNAPSHOT.stats,
          connectedBots: 0,
          totalBots: 1
        }
      }),
      'draft.get': () => null
    }
  },
  restoredDraft: {
    requests: {
      'bridge.getSnapshot': () => ({
        ...BASE_SNAPSHOT,
        bots: ONLINE_BOTS,
        stats: {
          ...BASE_SNAPSHOT.stats,
          connectedBots: 2,
          totalBots: 2
        }
      }),
      'draft.get': () => ({
        activeTab: 'bots',
        selectedBotId: 'bot_coder',
        editingBotId: 'bot_coder',
        editDraft: {
          name: 'Coder (Draft)',
          appId: 'cli_a1b2c3d4',
          appSecret: '',
          domain: 'https://open.feishu.cn',
          targetBot: 'CoderBot',
          webhookUrl: 'https://hooks.orca.local/unsaved',
          clearWebhook: false,
          botRoutes: 'OpsBot=https://hooks.orca.local/ops',
          clearBotRoutes: false,
          allowedChatIds: 'oc_group_alpha',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'owner-dm',
          autoConnect: true
        },
        updatedAt: NOW
      })
    }
  },
  localBotPickerAdd: {
    requests: {
      'bridge.getSnapshot': () => ({
        ...BASE_SNAPSHOT,
        bots: ONLINE_BOTS,
        localOrcaBots: SAMPLE_LOCAL_ORCA_BOTS,
        knownWebhookBots: SAMPLE_KNOWN_WEBHOOKS,
        stats: {
          ...BASE_SNAPSHOT.stats,
          connectedBots: 2,
          totalBots: 2
        }
      }),
      'draft.get': () => ({
        activeTab: 'bots',
        addMode: 'manual',
        addDraft: {
          name: 'Coder Helper',
          appId: 'cli_helper',
          appSecret: '',
          domain: 'https://open.feishu.cn',
          targetBot: 'CoderBot',
          webhookUrl: '',
          copyOwnerFromBotId: ''
        },
        updatedAt: NOW
      })
    }
  },
  secondaryRoutes: {
    requests: {
      'bridge.getSnapshot': () => ({
        ...BASE_SNAPSHOT,
        bots: [
          {
            ...ONLINE_BOTS[0],
            routes: [
              { name: 'CoderBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.local/…', isDefault: true },
              { name: 'ReviewBot', webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.local/…', isDefault: false }
            ]
          },
          ONLINE_BOTS[1]
        ],
        localOrcaBots: SAMPLE_LOCAL_ORCA_BOTS,
        knownWebhookBots: SAMPLE_KNOWN_WEBHOOKS,
        stats: {
          ...BASE_SNAPSHOT.stats,
          connectedBots: 2,
          totalBots: 2
        }
      }),
      'draft.get': () => ({
        activeTab: 'bots',
        selectedBotId: 'bot_coder',
        routeDraft: {
          botId: 'bot_coder',
          routeName: 'ReviewBot',
          webhookUrl: ''
        },
        updatedAt: NOW
      })
    }
  },
  localBotPickerOneClickNoReuse: {
    requests: {
      'bridge.getSnapshot': () => ({
        ...BASE_SNAPSHOT,
        bots: ONLINE_BOTS,
        localOrcaBots: SAMPLE_LOCAL_ORCA_BOTS,
        knownWebhookBots: SAMPLE_KNOWN_WEBHOOKS,
        stats: {
          ...BASE_SNAPSHOT.stats,
          connectedBots: 2,
          totalBots: 2
        }
      }),
      'draft.get': () => ({
        activeTab: 'bots',
        addMode: 'one-click',
        addDraft: {
          name: 'Codex Helper',
          appId: '',
          appSecret: '',
          domain: 'https://open.feishu.cn',
          targetBot: 'CodexBot',
          webhookUrl: '',
          copyOwnerFromBotId: ''
        },
        updatedAt: NOW
      })
    }
  },
  localBotPickerEditReuse: {
    requests: {
      'bridge.getSnapshot': () => ({
        ...BASE_SNAPSHOT,
        bots: ONLINE_BOTS,
        localOrcaBots: SAMPLE_LOCAL_ORCA_BOTS,
        knownWebhookBots: SAMPLE_KNOWN_WEBHOOKS,
        stats: {
          ...BASE_SNAPSHOT.stats,
          connectedBots: 2,
          totalBots: 2
        }
      }),
      'draft.get': () => ({
        activeTab: 'bots',
        selectedBotId: 'bot_coder',
        editingBotId: 'bot_coder',
        editDraft: {
          name: 'Coder',
          appId: 'cli_a1b2c3d4',
          appSecret: '',
          domain: 'https://open.feishu.cn',
          targetBot: 'ReviewBot',
          webhookUrl: '',
          clearWebhook: false,
          botRoutes: '',
          clearBotRoutes: false,
          allowedChatIds: 'oc_group_alpha',
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          autoConnect: true
        },
        updatedAt: NOW
      })
    }
  },
  usageDisabled: {
    persisted: { plugin: { activeTab: 'activity' } },
    requests: {
      'bridge.getSnapshot': () => ({
        ...BASE_SNAPSHOT,
        bots: ONLINE_BOTS,
        settings: { ...BASE_SNAPSHOT.settings, enableUsageAttribution: false },
        recentRequests: SAMPLE_REQUESTS,
        stats: {
          ...BASE_SNAPSHOT.stats,
          totalRequests: 15,
          inFlight: 1,
          completed: 14,
          notifications: 2,
          connectedBots: 2,
          totalBots: 2,
          retainedRequests: 3
        }
      })
    }
  }
})
