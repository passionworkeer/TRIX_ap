import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPendingMessage, markMessageSending } from '../domain/messageQueue';
import { localStorageMessageQueue } from '../infrastructure/messageQueue/localStorageRepository';
import { messageQueueService } from './messageQueueService';

const friend = vi.hoisted(() => ({
  getCurrentUserId: vi.fn(),
  sendMessage: vi.fn(),
  sendMessageWithMedia: vi.fn(),
}));
vi.mock('./chatService', () => friend);
vi.mock('./TrixNativeChannelClient', () => ({ default: {} }));

const session = {
  appUserId: 'first', accountId: 'bot', conversationId: 'conversation', clientId: 'client',
  serverUrl: 'https://example.test/chat?temporary=sample', websocketUrl: 'wss://example.test',
  clientToken: 'fictional-credential',
};
const native = {
  getSession: vi.fn(() => ({ ...session })),
  sendMessage: vi.fn(),
  isConnected: vi.fn(),
};
const input = { id: 'm1', conversationId: 'conversation', text: 'draft' };

describe('message queue delivery', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    friend.getCurrentUserId.mockResolvedValue('first');
    friend.sendMessage.mockResolvedValue('friend-response');
    native.getSession.mockReturnValue({ ...session });
    native.sendMessage.mockResolvedValue('native-response');
    native.isConnected.mockReturnValue(false);
    await messageQueueService.clearQueue();
  });

  afterEach(async () => {
    await messageQueueService.clearQueue();
    await localStorageMessageQueue.delete('m1');
    await localStorageMessageQueue.delete('m2');
    vi.useRealTimers();
  });

  it('keeps a disconnected draft, then retries only to its original paired channel', async () => {
    const queued = await messageQueueService.queueNativeChannelMessage(input, native);
    expect(queued.sentImmediately).toBe(false);
    expect(native.sendMessage).not.toHaveBeenCalled();
    const pending = await localStorageMessageQueue.findById('m1');
    expect(pending?.retryCount).toBe(0);
    expect(JSON.stringify(pending)).not.toContain(session.clientToken);
    expect(JSON.stringify(pending)).not.toContain('temporary');
    native.isConnected.mockReturnValue(true);
    for (const change of [
      { appUserId: 'second' }, { accountId: 'different' }, { clientId: 'other' },
      { conversationId: 'different' }, { serverUrl: 'https://elsewhere.test' },
    ]) {
      native.getSession.mockReturnValue({ ...session, ...change });
      expect((await messageQueueService.retryPending()).retried).toBe(0);
    }
    expect(native.sendMessage).not.toHaveBeenCalled();
    native.getSession.mockReturnValue({ ...session });
    const results = await Promise.all([messageQueueService.retryPending(), messageQueueService.retryPending()]);
    expect(results[0]).toEqual({ retried: 1, succeeded: 1, failed: 0 });
    expect(results[1]).toEqual(results[0]);
    expect(native.sendMessage).toHaveBeenCalledTimes(1);
    expect(native.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ clientMessageId: 'm1', text: 'draft' }));
    expect(friend.sendMessage).not.toHaveBeenCalled();
    expect(await messageQueueService.hasPendingMessages()).toBe(false);
  });

  it('does not dispatch legacy drafts or miscount delayed retries', async () => {
    vi.useFakeTimers();
    await localStorageMessageQueue.save(createPendingMessage({ ...input, id: 'm2' }));
    native.isConnected.mockReturnValue(true);
    native.sendMessage.mockRejectedValueOnce(new Error('offline'));
    const queued = await messageQueueService.queueNativeChannelMessage(input, native);
    expect(queued.sentImmediately).toBe(false);
    expect((await messageQueueService.retryPending()).retried).toBe(0);
    vi.advanceTimersByTime(5000);
    expect((await messageQueueService.retryPending()).succeeded).toBe(1);
    expect((await localStorageMessageQueue.findById('m1'))?.lastError).toBeUndefined();
    expect((await localStorageMessageQueue.findById('m2'))?.status).toBe('pending');
    expect(friend.sendMessage).not.toHaveBeenCalled();
  });

  it('does not restore or send a cleared message after an asynchronous user check', async () => {
    const waiting = createPendingMessage({
      ...input, conversationId: 'first_other', target: { kind: 'supabase', userId: 'first' },
    });
    await localStorageMessageQueue.save(waiting);
    let release!: () => void;
    const checking = new Promise<void>(started => {
      friend.getCurrentUserId.mockImplementationOnce(() => new Promise(resolve => {
        release = () => resolve('first');
        started();
      }));
    });
    const retry = messageQueueService.retryPending();
    await checking;
    await messageQueueService.clearQueue();
    release();
    expect(await retry).toEqual({ retried: 0, succeeded: 0, failed: 0 });
    expect(friend.sendMessage).not.toHaveBeenCalled();
    expect(await localStorageMessageQueue.findById('m1')).toBeNull();
  });

  it('restricts queue status, clearance and colliding message IDs to the active owner', async () => {
    const first = createPendingMessage({ ...input, target: { kind: 'supabase', userId: 'first' } });
    const second = { ...first, id: 'm2', text: 'second private draft', target: { kind: 'supabase' as const, userId: 'second' } };
    await localStorageMessageQueue.save(first);
    await localStorageMessageQueue.save({ ...second, status: 'failed', retryCount: 5 });
    expect(await messageQueueService.getStatus()).toMatchObject({ pendingCount: 1, failedCount: 0, permanentlyFailed: [] });
    await expect(messageQueueService.queueMessage({ ...input, id: 'm2' })).rejects.toThrow('消息编号已存在');
    expect(friend.sendMessage).not.toHaveBeenCalled();
    await messageQueueService.clearQueue();
    expect(await localStorageMessageQueue.findById('m1')).toBeNull();
    expect((await localStorageMessageQueue.findById('m2'))?.text).toBe('second private draft');
    friend.getCurrentUserId.mockResolvedValue('second');
    expect(await messageQueueService.getStatus()).toMatchObject({ failedCount: 1, permanentlyFailed: [{ id: 'm2' }] });
  });

  it('reports interrupted sends as unconfirmed after five minutes without submitting them twice', async () => {
    vi.useFakeTimers();
    const message = markMessageSending(createPendingMessage({
      ...input, conversationId: 'first_other', target: { kind: 'supabase', userId: 'first' },
    }));
    await localStorageMessageQueue.save(message);
    expect(await messageQueueService.getStatus()).toMatchObject({ sendingCount: 1, unconfirmed: [] });
    vi.advanceTimersByTime(300_000);
    expect(await messageQueueService.getStatus()).toMatchObject({ sendingCount: 0, unconfirmed: [{ id: 'm1' }] });
    expect(await messageQueueService.hasPendingMessages()).toBe(true);
    expect((await messageQueueService.retryPending()).retried).toBe(0);
    expect(friend.sendMessage).not.toHaveBeenCalled();
  });

  it('keeps cleared messages gone when a send finishes late', async () => {
    native.isConnected.mockReturnValue(true);
    native.sendMessage.mockImplementationOnce(async () => {
      await messageQueueService.clearQueue();
      return 'late';
    });
    await messageQueueService.queueNativeChannelMessage(input, native);
    expect(await localStorageMessageQueue.findById('m1')).toBeNull();
  });

  it('routes both orderings of a friend conversation to the peer and verifies the active user', async () => {
    vi.useFakeTimers();
    friend.sendMessage.mockRejectedValueOnce(new Error('retry'));
    await messageQueueService.queueMessage({ ...input, conversationId: 'other_first' });
    await messageQueueService.queueMessage({ ...input, id: 'm2', conversationId: 'first_other' });
    vi.advanceTimersByTime(5000);
    friend.getCurrentUserId.mockResolvedValue('second');
    expect((await messageQueueService.retryPending()).retried).toBe(0);
    friend.getCurrentUserId.mockResolvedValue('first');
    expect((await messageQueueService.retryPending()).succeeded).toBe(1);
    expect(friend.sendMessage.mock.calls).toEqual(Array(3).fill(['other', 'user', 'draft', 'first']));
    expect(native.sendMessage).not.toHaveBeenCalled();
  });

  it('rejects a mismatched conversation before storing or delivering it', async () => {
    native.isConnected.mockReturnValue(true);
    await expect(messageQueueService.queueNativeChannelMessage({
      ...input, conversationId: 'other',
    }, native)).rejects.toThrow('配对');
    expect(native.sendMessage).not.toHaveBeenCalled();
    expect(await localStorageMessageQueue.findById('m1')).toBeNull();
  });
});
