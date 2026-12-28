/**
 * Message Queue Domain - Use Cases (Application Layer)
 *
 * Application services that orchestrate the message queue workflow:
 * - QueueMessageUseCase: enqueue a new message for offline delivery
 * - RetryPendingMessagesUseCase: process and retry all eligible messages
 * - GetMessageQueueStatusUseCase: query queue state for UI display
 */

import type { PendingMessage, RetryPolicy } from './entities';
import {
  createPendingMessage,
  markMessageSent,
  markMessageFailed,
  markMessageSending,
  DEFAULT_RETRY_POLICY,
  canRetry,
} from './entities';
import type { PendingMessageRepository } from './repository';

/** Input for queuing a new message */
export interface QueueMessageInput {
  id: string;
  conversationId: string;
  target?: PendingMessage['target'];
  text: string;
  messageType?: 'text' | 'image' | 'video' | 'file' | 'voice' | 'mixed';
  mediaUri?: string;
  mediaType?: string;
  mediaSize?: number;
  mediaMetadata?: Record<string, unknown>;
}

/** Send function interface - abstracts the actual sending mechanism */
export type MessageSendFn = (message: PendingMessage) => Promise<string>;

/** Result of queuing a message */
export interface QueueMessageResult {
  message: PendingMessage;
  /** Whether the message was sent immediately (online) or queued (offline) */
  sentImmediately: boolean;
}

/** Status summary of the message queue for UI display */
export interface MessageQueueStatus {
  pendingCount: number;
  failedCount: number;
  sendingCount: number;
  /** Interrupted requests may have reached the server. Do not replay blindly. */
  unconfirmed: PendingMessage[];
  /** Messages that failed all retries and need manual intervention */
  permanentlyFailed: PendingMessage[];
}

/** A storage error after a successful delivery is not a failed send.
 * Do not reinsert a message removed during logout or a manual clear. */
async function deliver(
  repository: PendingMessageRepository,
  send: MessageSendFn,
  pending: PendingMessage,
  policy: RetryPolicy,
  expected: PendingMessage | null,
): Promise<PendingMessage | null> {
  const sending = markMessageSending(pending);
  // Session checks are asynchronous. A clear, replacement or another retry
  // can happen before they resolve. Claim only the exact queued record.
  if (!await repository.compareAndSet(pending.id, expected, sending)) return null;
  let result: PendingMessage;
  try {
    result = markMessageSent(sending, await send(sending));
  } catch (error) {
    result = markMessageFailed(sending, error instanceof Error ? error.message : String(error), policy);
  }
  await repository.compareAndSet(pending.id, sending, result);
  return result;
}

export class QueueMessageUseCase {
  constructor(
    private repository: PendingMessageRepository,
    private sendFn: MessageSendFn,
    private retryPolicy: RetryPolicy = DEFAULT_RETRY_POLICY,
  ) {}

  async execute(input: QueueMessageInput, sendNow = true): Promise<QueueMessageResult> {
    const pending = createPendingMessage(input);
    if (!sendNow) {
      if (!await this.repository.compareAndSet(pending.id, null, pending)) throw new Error('消息编号已存在');
      return { message: pending, sentImmediately: false };
    }
    const message = await deliver(this.repository, this.sendFn, pending, this.retryPolicy, null);
    if (!message) throw new Error('消息编号已存在');
    return { message, sentImmediately: message.status === 'sent' };
  }
}

export class RetryPendingMessagesUseCase {
  constructor(
    private repository: PendingMessageRepository,
    private sendFn: MessageSendFn,
    private retryPolicy: RetryPolicy = DEFAULT_RETRY_POLICY,
  ) {}

  async execute(
    eligible: (message: PendingMessage) => boolean | Promise<boolean> = () => true,
  ): Promise<{ retried: number; succeeded: number; failed: number }> {
    const messages = await this.repository.findRetryable();
    let succeeded = 0;
    let failed = 0;

    for (const queued of messages) {
      // A clear or an earlier retry may have made the original snapshot obsolete.
      const msg = await this.repository.findById(queued.id);
      if (!msg || !canRetry(msg, this.retryPolicy) || !(await eligible(msg))) continue;
      const result = await deliver(this.repository, this.sendFn, msg, this.retryPolicy, msg);
      if (!result) continue;
      if (result.status === 'sent') succeeded++;
      else failed++;
    }
    return { retried: succeeded + failed, succeeded, failed };
  }
}

/**
 * Use Case: Get the current status of the message queue.
 * Used by UI to show offline indicators and failed message badges.
 */
export class GetMessageQueueStatusUseCase {
  constructor(private repository: PendingMessageRepository) {}

  async execute(include: (message: PendingMessage) => boolean = () => true): Promise<MessageQueueStatus> {
    const pending = (await this.repository.findByStatus('pending')).filter(include);
    const sending = (await this.repository.findByStatus('sending')).filter(include);
    const failed = (await this.repository.findByStatus('failed')).filter(include);
    const cutoff = Date.now() - 5 * 60_000;
    const unconfirmed = sending.filter(message => {
      const attempted = Date.parse(message.lastAttemptAt ?? '');
      return !Number.isFinite(attempted) || attempted <= cutoff;
    });
    return {
      pendingCount: pending.length,
      failedCount: failed.length,
      sendingCount: sending.length - unconfirmed.length,
      unconfirmed,
      permanentlyFailed: failed,
    };
  }
}

/**
 * Use Case: Clear the message queue (e.g., on logout).
 */
export class ClearMessageQueueUseCase {
  constructor(private repository: PendingMessageRepository) {}

  async execute(include: (message: PendingMessage) => boolean = () => true): Promise<void> {
    const pending = await this.repository.findByStatus('pending');
    const failed = await this.repository.findByStatus('failed');
    const sending = await this.repository.findByStatus('sending');

    for (const msg of [...pending, ...failed, ...sending]) {
      if (include(msg)) await this.repository.compareAndSet(msg.id, msg, null);
    }
  }
}
