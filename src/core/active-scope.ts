import { createHash } from 'node:crypto'
import type { BotProfile, OwnerPairingState } from '../types'
import { buildBotScope } from './guard'

export const activeDigest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

// Like a conversation key, this is a scoped routing reference, not proof of the calling process.
export function activeRef(bot: BotProfile, owner: OwnerPairingState): string | undefined {
  if (!bot.enableActiveMessaging || !bot.activeNonce || !owner.ownerOpenId) return undefined
  return 'active_' + activeDigest(buildBotScope(bot.domain, bot.id, bot.appId), bot.targetBot,
    bot.activeNonce, owner.ownerOpenId, owner.ownerDmChatId, owner.pairedAt).slice(0, 32)
}
