import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const localStorageStore: Record<string, string> = {};
const sessionStorageStore: Record<string, string> = {};
const mockFetch = vi.fn();

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  static autoOpen = true;

  readonly url: string;
  readonly protocols?: string | string[];
  readyState = MockWebSocket.CONNECTING;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  close = vi.fn(() => {
    this.readyState = MockWebSocket.CLOSING;
  });

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    MockWebSocket.instances.push(this);
    if (MockWebSocket.autoOpen) queueMicrotask(() => {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.(new Event('open'));
    });
  }

  emitClose(code = 1000) {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code } as CloseEvent);
  }
}

vi.mock('../config/clawbotEndpoints', () => ({
  getClawbotEndpoints: () => ({
    nativeServerUrl: 'http://127.0.0.1:8788',
    nativePublicUrl: 'http://127.0.0.1:8788',
  }),
}));

vi.mock('../config/supabase', () => ({
  supabase: {
    auth: {
      getSession: vi.fn(async () => ({
        data: {
          session: {
            access_token: 'supabase-access-token',
          },
        },
      })),
    },
  },
}));

vi.mock('../utils/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    clawbot: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  },
}));

const jsonResponse = (payload: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'ERROR',
    json: async () => payload,
  }) as Response;

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('TrixNativeChannelClient session switching', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    MockWebSocket.instances.length = 0;
    MockWebSocket.autoOpen = true;
    mockFetch.mockReset();

    Object.keys(localStorageStore).forEach((key) => {
      delete localStorageStore[key];
    });
    Object.keys(sessionStorageStore).forEach((key) => {
      delete sessionStorageStore[key];
    });

    vi.stubGlobal('fetch', mockFetch);
    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal('localStorage', {
      getItem: vi.fn((key: string) => localStorageStore[key] ?? null),
      setItem: vi.fn((key: string, value: string) => {
        localStorageStore[key] = value;
      }),
      removeItem: vi.fn((key: string) => {
        delete localStorageStore[key];
      }),
      clear: vi.fn(() => {
        Object.keys(localStorageStore).forEach((key) => {
          delete localStorageStore[key];
        });
      }),
      key: vi.fn((index: number) => Object.keys(localStorageStore)[index] ?? null),
      get length() {
        return Object.keys(localStorageStore).length;
      },
    });
    vi.stubGlobal('sessionStorage', {
      getItem: vi.fn((key: string) => sessionStorageStore[key] ?? null),
      setItem: vi.fn((key: string, value: string) => {
        sessionStorageStore[key] = value;
      }),
      removeItem: vi.fn((key: string) => {
        delete sessionStorageStore[key];
      }),
      clear: vi.fn(() => {
        Object.keys(sessionStorageStore).forEach((key) => {
          delete sessionStorageStore[key];
        });
      }),
      key: vi.fn((index: number) => Object.keys(sessionStorageStore)[index] ?? null),
      get length() {
        return Object.keys(sessionStorageStore).length;
      },
    });
    vi.stubGlobal('window', globalThis);

    sessionStorage.setItem(
      'trix_native_channel_sessions_v2',
      JSON.stringify({
        version: 2,
        activeAccountId: 'default',
        sessions: {
          default: {
            accountId: 'default',
            appUserId: 'user-123',
            serverUrl: 'http://127.0.0.1:8788',
            websocketUrl: 'ws://127.0.0.1:8788/ws',
            conversationId: 'conv_old',
            clientId: 'web_client_1',
            deviceName: 'TRIX-Test',
            pairingCode: 'OLD111',
          },
        },
      }),
    );
    sessionStorage.setItem('trix_native_channel_active_account', 'default');
    localStorage.setItem('trix_native_channel_client_id', 'web_client_1');
    sessionStorage.setItem('trix_native_channel_token:default:conv_old:web_client_1', 'token_old');
  });

  afterEach(async () => {
    const { default: client } = await import('./TrixNativeChannelClient');
    client.disconnect();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reconnects the realtime socket when pairing switches to a new conversation', async () => {
    mockFetch.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/conversations/conv_old/messages')) {
        return Promise.resolve(jsonResponse({ messages: [], agentOnline: true }));
      }
      if (url.endsWith('/api/conversations/conv_new/messages')) {
        return Promise.resolve(jsonResponse({ messages: [], agentOnline: true }));
      }
      if (url.includes('/api/pairings/ABC123/claim')) {
        return Promise.resolve(jsonResponse({
          accountId: 'default',
          conversationId: 'conv_new',
          clientToken: 'token_new',
          websocketUrl: 'ws://127.0.0.1:8788/ws',
          pairing: {
            code: 'ABC123',
          },
          agentOnline: true,
        }));
      }
      if (url.endsWith('/api/client/session/bind')) {
        return Promise.resolve(jsonResponse({ success: true }));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const { default: client } = await import('./TrixNativeChannelClient');
    client.setAuthUser('user-123');

    await client.connect();
    await flushMicrotasks();

    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0]?.url).toContain('conversationId=conv_old');
    expect(MockWebSocket.instances[0]?.url).not.toContain('clientToken=');
    expect(MockWebSocket.instances[0]?.protocols).toEqual(expect.arrayContaining(['trix-user']));

    const staleSocket = MockWebSocket.instances[0];
    await client.pairWithCode('ABC123', 'TRIX-Test');
    await flushMicrotasks();

    expect(MockWebSocket.instances).toHaveLength(2);
    expect(staleSocket?.close).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances[1]?.url).toContain('conversationId=conv_new');
    expect(MockWebSocket.instances[1]?.url).not.toContain('clientToken=');
    expect(client.isConnected()).toBe(true);

    staleSocket?.emitClose(1006);
    await flushMicrotasks();

    expect(client.isConnected()).toBe(true);
    expect(mockFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:8788/api/conversations/conv_new/messages',
      expect.objectContaining({
        headers: {
          'x-trix-client-token': 'token_new',
        },
      }),
    );
  });

  it('shares one handshake and one history load across concurrent callers', async () => {
    MockWebSocket.autoOpen = false;
    mockFetch.mockResolvedValue(jsonResponse({ messages: [], agentOnline: true }));
    const { default: client } = await import('./TrixNativeChannelClient');
    client.setAuthUser('user-123');
    const finished = vi.fn();
    const opening = Promise.all([client.connect().then(finished), client.connect().then(finished)]);
    await flushMicrotasks();
    expect(finished).not.toHaveBeenCalled();
    expect(MockWebSocket.instances).toHaveLength(1);
    const socket = MockWebSocket.instances[0]!;
    socket.readyState = MockWebSocket.OPEN;
    socket.onopen?.(new Event('open'));
    await opening;
    expect(finished).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects an unopened connection on close and stops retrying after a manual disconnect', async () => {
    vi.useFakeTimers();
    MockWebSocket.autoOpen = false;
    const { default: client } = await import('./TrixNativeChannelClient');
    client.setAuthUser('user-123');
    const closed = vi.fn();
    const opening = client.connect().catch(closed);
    MockWebSocket.instances[0]!.emitClose(1006);
    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toHaveBeenCalledTimes(1);
    await opening;
    client.disconnect();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('bounds a stalled handshake and reconnects only once', async () => {
    vi.useFakeTimers();
    MockWebSocket.autoOpen = false;
    const { default: client } = await import('./TrixNativeChannelClient');
    client.setAuthUser('user-123');
    const rejected = vi.fn();
    const opening = client.connect().catch(rejected);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(rejected).toHaveBeenCalledTimes(1);
    await opening;
    expect(MockWebSocket.instances[0]!.close).toHaveBeenCalledTimes(1);
    MockWebSocket.autoOpen = true;
    mockFetch.mockResolvedValue(jsonResponse({ messages: [], agentOnline: true }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(client.isConnected()).toBe(true);
  });

  it('cancels an in-progress send if the conversation changes while connecting', async () => {
    MockWebSocket.autoOpen = false;
    const { default: client } = await import('./TrixNativeChannelClient');
    client.setAuthUser('user-123');
    const cancelled = vi.fn();
    const sending = client.sendMessage({ text: 'test' }).catch(cancelled);
    client.setAuthUser('user-456');
    await flushMicrotasks();
    await flushMicrotasks();
    expect(cancelled).toHaveBeenCalledTimes(1);
    await sending;
    expect(mockFetch).not.toHaveBeenCalled();
    expect(client.isConnected()).toBe(false);
    expect(MockWebSocket.instances[0]!.close).toHaveBeenCalledTimes(1);
  });

  it('allows sends while history stalls, then expires only the history request', async () => {
    vi.useFakeTimers();
    let resolveHistory!: (value: Response) => void;
    mockFetch.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveHistory = resolve; }));
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true }));
    const { default: client } = await import('./TrixNativeChannelClient');
    client.setAuthUser('user-123');
    const error = vi.fn();
    const history = vi.fn();
    client.on('error', error);
    client.on('history', history);
    const sending = client.sendMessage({ text: 'still online', clientMessageId: 'outgoing' });
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await expect(sending).resolves.toBe('outgoing');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mockFetch.mock.calls[0]?.[1].signal.aborted).toBe(true);
    expect(client.isConnected()).toBe(true);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ code: 'HISTORY_UNAVAILABLE' }));
    resolveHistory(jsonResponse({ messages: [], agentOnline: true }));
    await flushMicrotasks();
    await flushMicrotasks();
    expect(history).not.toHaveBeenCalled();
    expect((await client.checkPairingStatus()).botOnline).toBe(false);
    client.disconnect();
  });

  it('preserves a newer presence update when the initial snapshot arrives late', async () => {
    let resolveHistory!: (value: Response) => void;
    mockFetch.mockImplementation(() => new Promise<Response>(resolve => { resolveHistory = resolve; }));
    const { default: client } = await import('./TrixNativeChannelClient');
    client.setAuthUser('user-123');
    const history = vi.fn();
    client.on('history', history);
    await client.connect();
    MockWebSocket.instances[0]!.onmessage?.({
      data: JSON.stringify({ type: 'agent.status', payload: { online: true } }),
    } as MessageEvent);
    resolveHistory(jsonResponse({ messages: [], agentOnline: false }));
    await flushMicrotasks();
    await flushMicrotasks();
    expect(history).toHaveBeenCalledWith([]);
    expect((await client.checkPairingStatus()).botOnline).toBe(true);
    client.disconnect();
  });

  it('ignores late history and online state after a disconnect, even if fetch ignores abort', async () => {
    let resolveHistory!: (value: Response) => void;
    mockFetch.mockImplementation(() => new Promise<Response>(resolve => { resolveHistory = resolve; }));
    const { default: client } = await import('./TrixNativeChannelClient');
    client.setAuthUser('user-123');
    const history = vi.fn();
    client.on('history', history);
    const opening = client.connect();
    await flushMicrotasks();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    client.disconnect();
    resolveHistory(jsonResponse({ messages: [], agentOnline: true }));
    await opening;
    expect(history).not.toHaveBeenCalled();
    expect((await client.checkPairingStatus()).botOnline).toBe(false);
    expect(mockFetch.mock.calls[0]?.[1].signal.aborted).toBe(true);
  });
});
