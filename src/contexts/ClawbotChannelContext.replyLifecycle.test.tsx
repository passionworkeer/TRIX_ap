import React from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listeners = new Map<string, Set<(payload: any) => void>>();

vi.mock('./AuthContext', () => ({
  useAuth: () => ({
    user: {
      id: 'test-user-123',
      email: 'test@example.com',
    },
  }),
}));

vi.mock('./VoiceSettingsContext', () => ({
  useVoiceSettings: () => ({
    voiceEnabled: false,
  }),
}));

vi.mock('../services/TrixNativeChannelClient', () => {
  const on = vi.fn((event: string, callback: (payload: unknown) => void) => {
    if (!listeners.has(event)) {
      listeners.set(event, new Set());
    }
    listeners.get(event)?.add(callback as (payload: any) => void);
  });
  const off = vi.fn((event: string, callback: (payload: unknown) => void) => {
    listeners.get(event)?.delete(callback as (payload: any) => void);
  });

  return {
    default: {
      on,
      off,
      setAuthUser: vi.fn(),
      bindCurrentSessionToAuthUser: vi.fn(async () => true),
      getSession: vi.fn(() => ({
        accountId: 'default',
        appUserId: 'test-user-123',
        serverUrl: 'https://trix.love',
        websocketUrl: 'wss://trix.love/ws',
        conversationId: 'conv_test',
        clientToken: 'client-token',
        clientId: 'web_client_1',
        pairingCode: 'ABC123',
      })),
      restoreSession: vi.fn(async () => null),
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(),
      checkPairingStatus: vi.fn(async () => ({ paired: true, botOnline: true, deviceId: 'web_client_1' })),
      pairWithCode: vi.fn(),
      pairWithQR: vi.fn(),
      sendMessage: vi.fn(async () => undefined),
      uploadMedia: vi.fn(async () => 'https://example.com/media.jpg'),
      uploadAttachment: vi.fn(async () => ({
        attachmentId: 'att_1',
        url: 'https://example.com/media.jpg',
        kind: 'image',
        mimeType: 'image/jpeg',
        fileName: 'upload.jpg',
        size: 1,
      })),
      unpair: vi.fn(),
      getOrCreateClientId: vi.fn(() => 'web_client_1'),
      isPaired: vi.fn(() => true),
    },
  };
});

vi.mock('react-hot-toast', () => ({
  __esModule: true,
  default: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

import { ClawbotChannelProvider, useClawbotChannel } from './ClawbotChannelContext';
import trixNativeChannelClient from '../services/TrixNativeChannelClient';

function emit(event: string, payload: unknown) {
  listeners.get(event)?.forEach((callback) => callback(payload));
}

const Consumer = () => {
  const context = useClawbotChannel();
  return (
    <div>
      <span data-testid="bot-state">{context.botState}</span>
      <span data-testid="connection">{context.status}</span>
      <span data-testid="error">{context.lastError}</span>
      <span data-testid="transcript">{context.messages.map(entry => entry.content).join("|")}</span>
      <button data-testid="clear" onClick={context.clearMessages}>clear</button>
      <span data-testid="message-count">{context.messages.length}</span>
      <button
        data-testid="send-first"
        onClick={() => {
          void context.sendMessage('first');
        }}
      >
        send first
      </button>
      <button
        data-testid="send-second"
        onClick={() => {
          void context.sendMessage('second');
        }}
      >
        send second
      </button>
    </div>
  );
};

describe('ClawbotChannelContext reply lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('keeps the server-confirmed message when its HTTP reply is lost', async () => {
    const { result } = renderHook(() => useClawbotChannel(), { wrapper: ClawbotChannelProvider });
    await act(async () => {});
    vi.mocked(trixNativeChannelClient.sendMessage).mockImplementationOnce(async ({ clientMessageId }) => {
      emit('message', {
        id: 'persisted', sender: 'user', content: 'confirmed', contentType: 'text', timestamp: 12,
        metadata: { clientMessageId, serverMessageId: 'server-1' },
      });
      throw new Error('response lost');
    });
    await act(async () => {
      await expect(result.current.sendMessage('confirmed')).resolves.toBeUndefined();
    });
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].metadata).toMatchObject({ serverMessageId: 'server-1' });
    expect(result.current.lastError).toBeNull();
    expect(result.current.botState).toBe('THINKING');
  });

  it('still rejects an unconfirmed send when a different message was saved', async () => {
    const { result } = renderHook(() => useClawbotChannel(), { wrapper: ClawbotChannelProvider });
    await act(async () => {});
    vi.mocked(trixNativeChannelClient.sendMessage).mockImplementationOnce(async () => {
      emit('message', {
        id: 'persisted', sender: 'user', content: 'previous', contentType: 'text', timestamp: 12,
        metadata: { clientMessageId: 'older', serverMessageId: 'server-1' },
      });
      throw new Error('offline');
    });
    await act(async () => {
      await expect(result.current.sendMessage('new')).rejects.toThrow();
    });
    expect(result.current.messages.map(message => message.content)).toEqual(['previous']);
  });

  it('ignores an earlier pairing error after the new pairing succeeded', async () => {
    const { result } = renderHook(() => useClawbotChannel(), { wrapper: ClawbotChannelProvider });
    await act(async () => {});
    let fail!: () => void;
    vi.mocked(trixNativeChannelClient.pairWithCode).mockImplementationOnce(() =>
      new Promise((_resolve, reject) => { fail = () => reject(new Error('stale')); }));
    vi.mocked(trixNativeChannelClient.pairWithQR).mockImplementationOnce(async () => {
      emit('pairing_success', { deviceId: 'next', deviceName: 'next' });
      return { success: true };
    });
    await act(async () => {
      const first = result.current.pairWithCode('first');
      expect(await result.current.pairWithQR('next')).toBe(true);
      fail();
      expect(await first).toBe(false);
    });
    expect(result.current.isPaired).toBe(true);
    expect(result.current.status).toBe('PAIRED');
    expect(result.current.lastError).toBeNull();
  });

  it('keeps bot state active until every pending user message receives a reply', async () => {
    const { getByTestId } = render(
      <ClawbotChannelProvider>
        <Consumer />
      </ClawbotChannelProvider>,
    );

    await act(async () => {
      emit('connected', { agentOnline: true });
    });

    await act(async () => {
      getByTestId('send-first').click();
      getByTestId('send-second').click();
    });

    expect(getByTestId('bot-state').textContent).toBe('THINKING');

    const sendCalls = vi.mocked(trixNativeChannelClient.sendMessage).mock.calls;
    expect(sendCalls).toHaveLength(2);
    const firstClientMessageId = sendCalls[0]?.[0]?.clientMessageId as string;
    const secondClientMessageId = sendCalls[1]?.[0]?.clientMessageId as string;

    await act(async () => {
      emit('message', {
        id: 'srv_user_1',
        replyToMessageId: null,
        content: 'first',
        contentType: 'text',
        timestamp: Date.now(),
        sender: 'user',
        metadata: {
          clientMessageId: firstClientMessageId,
          serverMessageId: 'srv_user_1',
          serviceDispatchPending: true,
        },
      });
      emit('message', {
        id: 'srv_user_2',
        replyToMessageId: null,
        content: 'second',
        contentType: 'text',
        timestamp: Date.now() + 1,
        sender: 'user',
        metadata: {
          clientMessageId: secondClientMessageId,
          serverMessageId: 'srv_user_2',
          serviceDispatchPending: true,
        },
      });
      emit('message', {
        id: 'srv_bot_1',
        replyToMessageId: 'srv_user_1',
        content: 'reply one',
        contentType: 'text',
        timestamp: Date.now() + 2,
        sender: 'bot',
      });
    });

    expect(getByTestId('bot-state').textContent).toBe('SPEAKING');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(getByTestId('bot-state').textContent).toBe('THINKING');

    await act(async () => {
      emit('message', {
        id: 'srv_bot_2',
        replyToMessageId: 'srv_user_2',
        content: 'reply two',
        contentType: 'text',
        timestamp: Date.now() + 3,
        sender: 'bot',
      });
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(getByTestId('bot-state').textContent).toBe('IDLE');
    expect(getByTestId('message-count').textContent).toBe('4');
  }, 15_000);

  it('merges a late, duplicated snapshot with same-tick realtime events and pending replies', async () => {
    const { getByTestId } = render(<ClawbotChannelProvider><Consumer /></ClawbotChannelProvider>);
    await act(async () => { getByTestId('send-first').click(); });
    const id = vi.mocked(trixNativeChannelClient.sendMessage).mock.calls[0]![0].clientMessageId;
    const question = {
      id: 'server1', content: 'first', contentType: 'text', timestamp: 10, sender: 'user',
      metadata: { clientMessageId: id, serverMessageId: 'server1', serviceDispatchPending: true },
    };
    await act(async () => {
      emit('message', { id: 'reply', content: 'answer', contentType: 'text', replyToMessageId: 'server1', sender: 'bot', timestamp: 20 });
      emit('history', [question, question]);
    });
    expect(getByTestId('transcript').textContent).toBe('first|answer');
    expect(getByTestId('bot-state').textContent).toBe('SPEAKING');
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(getByTestId('bot-state').textContent).toBe('IDLE');
  });

  it('keeps unsent messages while reconnecting and resets pending state on clear', async () => {
    const { getByTestId } = render(<ClawbotChannelProvider><Consumer /></ClawbotChannelProvider>);
    await act(async () => {
      getByTestId('send-first').click();
      emit('history', []);
    });
    expect(getByTestId('transcript').textContent).toBe('first');
    expect(getByTestId('bot-state').textContent).toBe('THINKING');
    await act(async () => {
      getByTestId('clear').click();
      emit('history', [{ id: 'old', content: 'delayed', sender: 'bot', timestamp: 10 }]);
    });
    expect(getByTestId('transcript').textContent).toBe('');
    expect(getByTestId('bot-state').textContent).toBe('IDLE');
  });

  it('keeps the live connection available when only the history load fails', async () => {
    const { getByTestId } = render(<ClawbotChannelProvider><Consumer /></ClawbotChannelProvider>);
    await act(async () => {});
    await act(async () => {
      emit('connected', { agentOnline: true });
      emit('error', { code: 'HISTORY_UNAVAILABLE', message: 'history unavailable' });
      emit('message', { id: 'live', content: 'new', sender: 'bot', timestamp: 12 });
    });
    expect(getByTestId('connection').textContent).toBe('CONNECTED');
    expect(getByTestId('error').textContent).toBe('history unavailable');
    expect(getByTestId('transcript').textContent).toBe('new');
  });

  it('orders and bounds snapshots and isolates a new pairing', async () => {
    const { getByTestId } = render(<ClawbotChannelProvider><Consumer /></ClawbotChannelProvider>);
    await act(async () => {
      emit('history', Array.from({ length: 520 }, (_, i) => ({
        id: 'bot-' + i, sender: 'bot', timestamp: 520 - i, content: String(520 - i), contentType: 'text',
      })));
    });
    expect(getByTestId('message-count').textContent).toBe('500');
    expect(getByTestId('transcript').textContent).toMatch(/^21\|22.*519\|520$/);
    await act(async () => { emit('pairing_success', { deviceId: 'new', deviceName: 'new' }); });
    expect(getByTestId('message-count').textContent).toBe('0');
  });
});
