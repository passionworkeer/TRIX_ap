import type { ClawbotChannelMessage } from '../types/clawbotChannel';

/** A server acknowledgement and its optimistic local message share the same UI key. */
export function channelMessageId(message: ClawbotChannelMessage): string {
  const clientId = message.metadata?.clientMessageId;
  if (message.sender === 'user' && typeof clientId === 'string' && clientId) return clientId;
  return message.id || `${message.sender}-${message.timestamp}`;
}

/** Merge one batch into a timeline. A late snapshot can acknowledge an optimistic
 * entry, but must never replace newer realtime data with stale content. */
export function mergeChannelMessages(
  current: ClawbotChannelMessage[],
  incoming: ClawbotChannelMessage[],
  source: 'live' | 'history',
): ClawbotChannelMessage[] {
  const entries = new Map(current.map(message => [channelMessageId(message), message]));
  let changed = false;
  for (const message of incoming) {
    const id = channelMessageId(message);
    const existing = entries.get(id);
    if (source === 'history' && existing) {
      const acknowledgesLocal = message.metadata?.serverMessageId && !existing.metadata?.serverMessageId;
      if (!acknowledgesLocal) continue;
    }
    entries.set(id, { ...existing, ...message, id });
    changed = true;
  }
  if (!changed) return current;
  return [...entries.values()].sort((left, right) => left.timestamp - right.timestamp);
}
