/**
 * Message Queue Service
 *
 * Provides offline-safe message sending with automatic retry.
 * Integrates the domain message queue use cases into the application layer.
 */

import {
  QueueMessageUseCase,
  RetryPendingMessagesUseCase,
  GetMessageQueueStatusUseCase,
  ClearMessageQueueUseCase,
  type PendingMessage,
  type QueueMessageInput,
  type MessageQueueStatus,
} from '../domain/messageQueue';
import { localStorageMessageQueue } from '../infrastructure/messageQueue/localStorageRepository';
import { createSupabaseMessageSendFn, createNativeChannelSendFn } from '../infrastructure/messageQueue/chatAdapter';
import trixNativeChannelClient, { type TrixNativeChannelClient } from './TrixNativeChannelClient';
import { getCurrentUserId } from './chatService';
import { logger } from '../utils/logger';

/** Chat type for routing messages */
export type ChatType = 'supabase' | 'native';

interface MessageQueueServiceConfig {
  /** Auto-retry interval in ms (default: 30 seconds) */
  autoRetryInterval?: number;
  /** Maximum concurrent retries (default: 5) */
  maxConcurrentRetries?: number;
}

type NativeClient = Pick<TrixNativeChannelClient, 'getSession' | 'isConnected' | 'sendMessage'>;
type RetrySummary = { retried: number; succeeded: number; failed: number };

function nativeTarget(client: NativeClient, conversationId: string) {
  const session = client.getSession();
  if (!session?.appUserId || session.conversationId !== conversationId) return null;
  // Only routing information belongs in the queue. Session credentials and
  // URL query parameters stay with the native channel client.
  const url = new URL(session.serverUrl);
  return {
    kind: 'native' as const,
    userId: session.appUserId,
    accountId: session.accountId,
    clientId: session.clientId,
    server: url.origin + url.pathname,
  };
}

class MessageQueueServiceImpl {
  private supabaseQueueUseCase: QueueMessageUseCase;
  private retryUseCase: RetryPendingMessagesUseCase;
  private retryInProgress: Promise<RetrySummary> | null = null;
  private nativeClient: NativeClient = trixNativeChannelClient;
  private supabaseStatusUseCase: GetMessageQueueStatusUseCase;
  private supabaseClearUseCase: ClearMessageQueueUseCase;

  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
  private listeners = new Set<(status: MessageQueueStatus) => void>();

  constructor() {
    const sendFn = createSupabaseMessageSendFn();

    this.supabaseQueueUseCase = new QueueMessageUseCase(
      localStorageMessageQueue,
      sendFn,
    );
    this.retryUseCase = new RetryPendingMessagesUseCase(localStorageMessageQueue, (message) => {
      if (message.target?.kind === 'supabase') return sendFn(message);
      return this.sendNative(message);
    });
    this.supabaseStatusUseCase = new GetMessageQueueStatusUseCase(
      localStorageMessageQueue,
    );
    this.supabaseClearUseCase = new ClearMessageQueueUseCase(
      localStorageMessageQueue,
    );

    this.setupOnlineListener();
  }

  private retryInBackground(): void {
    void this.retryPending().catch(() => {
      logger.chat.warn('MessageQueue: unable to persist background retry');
    });
  }

  private setupOnlineListener(): void {
    if (typeof window === 'undefined') return;

    window.addEventListener('online', () => {
      logger.chat.info('MessageQueue: Back online, retrying pending messages');
      this.isOnline = true;
      this.retryInBackground();
    });

    window.addEventListener('offline', () => {
      logger.chat.info('MessageQueue: Gone offline');
      this.isOnline = false;
    });
  }

  /**
   * Start auto-retry timer.
   * Call this when the app becomes active.
   */
  startAutoRetry(config: MessageQueueServiceConfig = {}): void {
    const interval = config.autoRetryInterval ?? 30000;

    this.stopAutoRetry();

    this.retryTimer = setInterval(() => {
      if (this.isOnline) {
        this.retryInBackground();
      }
    }, interval);

    // Also retry immediately when starting
    this.retryInBackground();
  }

  /**
   * Stop auto-retry timer.
   * Call this when the app goes to background.
   */
  stopAutoRetry(): void {
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /**
   * Queue a message for sending via Supabase (friend chat).
   * If online, sends immediately. If offline, queues for later retry.
   *
   * @returns The queued message with its status
   */
  async queueMessage(input: QueueMessageInput): Promise<{ sentImmediately: boolean; messageId: string }> {
    if (!this.isOnline) {
      logger.chat.info('MessageQueue: Offline, queuing message', { id: input.id });
    }

    const userId = await getCurrentUserId();
    const result = await this.supabaseQueueUseCase.execute({
      ...input, target: { kind: 'supabase', userId },
    }, this.isOnline);

    // Notify listeners
    void this.notifyStatusChange();

    return {
      sentImmediately: result.sentImmediately,
      messageId: result.message.id,
    };
  }

  /**
   * Queue a message for sending via TrixNativeChannel (AI companion chat).
   *
   * @param input - Message to queue
   * @param channelClient - The native channel client instance
   */
  async queueNativeChannelMessage(
    input: QueueMessageInput,
    channelClient: NativeClient,
  ): Promise<{ sentImmediately: boolean; messageId: string }> {
    const target = nativeTarget(channelClient, input.conversationId);
    if (!target) throw new Error('当前配对与消息会话不匹配');
    this.nativeClient = channelClient;
    const queue = new QueueMessageUseCase(localStorageMessageQueue, (message) => this.sendNative(message));
    const result = await queue.execute({ ...input, target }, this.isOnline && channelClient.isConnected());
    void this.notifyStatusChange();
    return { sentImmediately: result.sentImmediately, messageId: result.message.id };
  }

  private matchesNative(message: PendingMessage): boolean {
    const target = message.target;
    if (target?.kind !== 'native' || !this.nativeClient.isConnected()) return false;
    const session = nativeTarget(this.nativeClient, message.conversationId);
    return session !== null && target.userId === session.userId && target.accountId === session.accountId &&
      target.clientId === session.clientId && target.server === session.server;
  }

  private sendNative(message: PendingMessage): Promise<string> {
    if (!this.matchesNative(message)) throw new Error('当前配对与消息会话不匹配');
    return createNativeChannelSendFn(this.nativeClient)(message);
  }

  /** Network recovery and the interval can fire together. Share one retry pass. */
  retryPending(): Promise<RetrySummary> {
    if (!this.isOnline) return Promise.resolve({ retried: 0, succeeded: 0, failed: 0 });
    if (this.retryInProgress) return this.retryInProgress;
    this.retryInProgress = this.retryUseCase.execute(async message => {
      // Historical records have no trustworthy destination. Keep them for
      // manual review rather than forwarding companion text to friend chat.
      if (!message.target || !this.isOnline) return false;
      if (message.target.kind === 'native') return this.matchesNative(message);
      if (message.target.kind !== 'supabase') return false;
      return (await getCurrentUserId().catch(() => null)) === message.target.userId;
    }).then(result => {
      void this.notifyStatusChange();
      return result;
    }).finally(() => {
      this.retryInProgress = null;
    });
    return this.retryInProgress;
  }

  /**
   * Get the current queue status.
   */
  async getStatus(): Promise<MessageQueueStatus> {
    const owner = await getCurrentUserId().catch(() => null);
    return this.supabaseStatusUseCase.execute(message => Boolean(owner) && message.target?.userId === owner);
  }

  /**
   * Clear this account’s unsent messages before logout. Leave unowned historical rows untouched.
   */
  async clearQueue(): Promise<void> {
    const owner = await getCurrentUserId().catch(() => null);
    if (!owner) return;
    await this.supabaseClearUseCase.execute(message => message.target?.userId === owner);
    void this.notifyStatusChange();
  }

  /**
   * Subscribe to queue status changes.
   */
  subscribe(listener: (status: MessageQueueStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Check if there are pending messages.
   */
  async hasPendingMessages(): Promise<boolean> {
    const status = await this.getStatus();
    return status.pendingCount > 0 || status.sendingCount > 0 || status.unconfirmed.length > 0;
  }

  private async notifyStatusChange(): Promise<void> {
    if (!this.listeners.size) return;
    const status = await this.getStatus().catch(() => null);
    if (!status) return;
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch (error) {
        logger.chat.error('MessageQueue: Listener error', error);
      }
    }
  }
}

/** Singleton instance */
export const messageQueueService = new MessageQueueServiceImpl();
