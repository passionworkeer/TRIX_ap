/**
 * Message Queue Infrastructure - LocalStorage Repository
 *
 * Implements the PendingMessageRepository port using localStorage.
 * This is the adapter that persists pending messages between sessions.
 */

import { DEFAULT_RETRY_POLICY, type PendingMessage, type PendingMessageRepository } from '../../domain/messageQueue';

const STORAGE_KEY = 'trix_message_queue';
const SENT_CLEANUP_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/** Raw storage format - array of serialized messages */
interface StoragePayload {
  messages: PendingMessage[];
  version: 1;
}

function isQueuedMessage(value: unknown): value is PendingMessage {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<PendingMessage>;
  return typeof row.id === 'string' && typeof row.conversationId === 'string' &&
    typeof row.text === 'string' && typeof row.createdAt === 'string' &&
    typeof row.retryCount === 'number' && Number.isSafeInteger(row.retryCount) && row.retryCount >= 0 &&
    ['pending', 'failed', 'sending', 'sent'].includes(row.status ?? '') &&
    ['text', 'voice', 'image', 'video', 'file', 'mixed'].includes(row.messageType ?? '');
}

export class LocalStorageMessageQueueRepository implements PendingMessageRepository {
  private messages: PendingMessage[] = [];

  constructor(private readonly storage?: Pick<Storage, 'getItem' | 'setItem'>) {}

  private load(): void {
    // Reload on each operation so a second tab cannot write a stale snapshot.
    // A storage read failure must not be interpreted as an empty queue.
    const raw = (this.storage ?? localStorage).getItem(STORAGE_KEY);
    try {
      const payload: StoragePayload | null = raw ? JSON.parse(raw) : null;
      this.messages = Array.isArray(payload?.messages) ? payload.messages.filter(isQueuedMessage) : [];
    } catch {
      this.messages = [];
    }
  }

  private async mutate<T>(change: () => T): Promise<T> {
    const run = () => {
      this.load();
      return change();
    };
    // No network operations while holding the lock. Older WebViews fall
    // back to a synchronous read/modify/write in the current document.
    if (typeof navigator !== 'undefined' && navigator.locks?.request) {
      return navigator.locks.request(STORAGE_KEY, run);
    }
    return run();
  }

  private persist(next: PendingMessage[]): void {
    const write = (messages: PendingMessage[]) => {
      const payload: StoragePayload = { messages, version: 1 };
      (this.storage ?? localStorage).setItem(STORAGE_KEY, JSON.stringify(payload));
      this.messages = messages;
    };
    try {
      write(next);
    } catch {
      // Retry once without sent records. Keep the last durable view if
      // storage is unavailable so callers never report a lost draft as queued.
      try {
        write(next.filter(message => message.status !== 'sent'));
      } catch {
        throw new Error('本地存储不可用，消息队列未保存');
      }
    }
  }

  private write(id: string, replacement: PendingMessage | null): void {
    if (replacement && replacement.id !== id) throw new Error('消息编号不一致');
    const next = [...this.messages];
    const index = next.findIndex(row => row.id === id);
    if (!replacement) {
      if (index < 0) return;
      next.splice(index, 1);
    } else if (index >= 0) next[index] = replacement;
    else next.push(replacement);
    this.persist(next);
  }

  async save(message: PendingMessage): Promise<void> {
    await this.mutate(() => this.write(message.id, message));
  }

  async compareAndSet(id: string, expected: PendingMessage | null, next: PendingMessage | null): Promise<boolean> {
    return this.mutate(() => {
      const stored = this.messages.find(row => row.id === id) ?? null;
      // Compare the serialized snapshot, including its target and attempt.
      if (JSON.stringify(stored) !== JSON.stringify(expected)) return false;
      this.write(id, next);
      return true;
    });
  }

  async findById(id: string): Promise<PendingMessage | null> {
    this.load();
    return this.messages.find((m) => m.id === id) ?? null;
  }

  async findByConversationId(conversationId: string): Promise<PendingMessage[]> {
    this.load();
    return this.messages.filter(
      (m) => m.conversationId === conversationId && m.status !== 'sent',
    );
  }

  async findRetryable(): Promise<PendingMessage[]> {
    this.load();
    return this.messages.filter(
      (m) =>
        (m.status === 'pending' || m.status === 'failed') &&
        m.retryCount < DEFAULT_RETRY_POLICY.maxRetries,
    );
  }

  async findByStatus(status: PendingMessage['status']): Promise<PendingMessage[]> {
    this.load();
    return this.messages.filter((m) => m.status === status);
  }

  async delete(id: string): Promise<void> {
    await this.mutate(() => this.write(id, null));
  }

  async cleanupSent(maxAgeMs?: number): Promise<number> {
    return this.mutate(() => {
      const cutoff = Date.now() - (maxAgeMs ?? SENT_CLEANUP_AGE_MS);
      const retained = this.messages.filter(message => {
        if (message.status !== 'sent') return true;
        const sentAt = message.lastAttemptAt ? Date.parse(message.lastAttemptAt) : 0;
        return sentAt > cutoff;
      });
      const removed = this.messages.length - retained.length;
      if (removed > 0) this.persist(retained);
      return removed;
    });
  }

  async countPending(): Promise<number> {
    this.load();
    return this.messages.filter((m) => m.status !== 'sent').length;
  }
}

/** Singleton instance */
export const localStorageMessageQueue = new LocalStorageMessageQueueRepository();
