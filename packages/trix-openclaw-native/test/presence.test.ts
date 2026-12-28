import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import WebSocket from 'ws';
import { TrixNativeServer } from '../src/server/TrixNativeServer.js';
import type { PairingClaimResponse } from '../src/types.js';

async function close(socket: WebSocket) {
  const closed = once(socket, 'close');
  socket.close();
  await closed;
}

it('scopes presence to the paired account across user sockets, both history routes and reconnects', async () => {
  const storageDir = await mkdtemp(join(tmpdir(), 'trix-presence-'));
  const server = new TrixNativeServer({ host: '127.0.0.1', port: 8826, storageDir });
  const base = 'http://127.0.0.1:8826';
  const ws = 'ws://127.0.0.1:8826';
  const sockets: WebSocket[] = [];
  const accounts = { alpha: randomUUID(), beta: randomUUID() };

  async function connect(socket: WebSocket) {
    sockets.push(socket);
    const [frame] = await once(socket, 'message');
    const event = JSON.parse(String(frame));
    expect(event.type).toBe('connected');
    return event.payload;
  }

  async function service(accountId: keyof typeof accounts) {
    const socket = new WebSocket(`${ws}/api/service/ws?accountId=${accountId}`, {
      headers: { authorization: `Bearer ${accounts[accountId]}` },
    });
    expect(await connect(socket)).toMatchObject({ role: 'service', accountId, agentOnline: true });
    return socket;
  }

  async function user(accountId: keyof typeof accounts, online: boolean, query = '') {
    const clientId = randomUUID();
    const { code, secret } = await server.createPairing({ accountId });
    const response = await fetch(`${base}/api/pairings/${code}/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId, secret, clientId }),
    });
    expect(response.status).toBe(200);
    const { conversationId, clientToken, agentOnline } = await response.json() as PairingClaimResponse;
    expect(agentOnline).toBe(online);
    // Web and iOS normally omit accountId. A stale query must not override the pairing.
    const socket = new WebSocket(`${ws}/ws?role=user&conversationId=${conversationId}&clientId=${clientId}${query}`, [
      'trix-user', `trix-auth.${Buffer.from(clientToken).toString('base64url')}`,
    ]);
    const updates: unknown[] = [];
    socket.on('message', (raw) => {
      const event = JSON.parse(String(raw));
      if (event.type === 'agent.status') updates.push(event.payload);
    });
    expect.soft(await connect(socket)).toEqual({ role: 'user', accountId, conversationId, agentOnline: online });

    async function checkHistory(expected: boolean) {
      for (const route of [`conversations/${conversationId}/messages`, `messages/${conversationId}`]) {
        const history = await fetch(`${base}/api/${route}`, { headers: { 'x-trix-client-token': clientToken } });
        expect(history.status).toBe(200);
        expect.soft(await history.json(), `${accountId}: ${route}`).toEqual({ messages: [], agentOnline: expected });
      }
    }
    return { socket, updates, checkHistory };
  }

  await server.start();
  try {
    await server.stateStore.update((state) => ({
      ...state, serviceTokens: { ...state.serviceTokens, ...accounts },
    }));
    const alpha = await user('alpha', false);
    const beta = await user('beta', false, '&accountId=alpha');
    const first = await service('alpha');
    await alpha.checkHistory(true);
    await beta.checkHistory(false);
    const late = await user('alpha', true);
    const second = await service('alpha');
    await close(first);
    await alpha.checkHistory(true);
    const other = await service('beta');
    await close(second);
    await alpha.checkHistory(false);
    await beta.checkHistory(true);
    expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ agentOnline: true });
    await close(other);
    await beta.checkHistory(false);
    expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ agentOnline: false });

    // Disconnect immediately after the handshake, while replay may still be in flight.
    await close(await service('alpha'));
    await alpha.checkHistory(false);
    await beta.checkHistory(false);

    // Flush queued frames before checking for duplicate or unrelated transitions.
    await Promise.all([alpha, beta, late].map(({ socket }) => close(socket)));
    expect.soft(alpha.updates).toEqual([{ online: true }, { online: false }, { online: true }, { online: false }]);
    expect.soft(beta.updates).toEqual([{ online: true }, { online: false }]);
    expect.soft(late.updates).toEqual([{ online: false }, { online: true }, { online: false }]);
  } finally {
    for (const socket of sockets) socket.terminate();
    await server.stop();
    await rm(storageDir, { recursive: true, force: true });
  }
});
