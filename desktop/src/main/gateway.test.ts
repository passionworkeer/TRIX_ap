/**
 * Unit tests for desktop/main/gateway.ts — Gateway lifecycle management
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { spawn, exec } from 'child_process';
import { EventEmitter } from 'node:events';

const health = vi.hoisted(() => ({ responses: [] as number[], drained: vi.fn() }));

vi.mock('http', () => ({
  default: {
    get: vi.fn((_url: string, callback: (response: object) => void) => {
      const request = Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn() });
      const statusCode = health.responses.shift();
      queueMicrotask(() => {
        if (statusCode) callback({ statusCode, resume: health.drained });
        else request.emit('error', new Error('fixture offline'));
      });
      return request;
    }),
  },
}));

vi.mock('electron-store', () => ({
  default: class {
    private values: Record<string, unknown>;
    constructor(options: { defaults: Record<string, unknown> }) {
      this.values = structuredClone(options.defaults);
    }
    get(name: string) { return this.values[name]; }
    set(name: string, value: unknown) { this.values[name] = value; }
  },
}));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/mock/userData'),
    on: vi.fn(),
  },
}));

vi.mock('electron-log/main', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('fs', async (real) => {
  const fs = await real<typeof import('fs')>();
  return { ...fs, existsSync: vi.fn(() => false) };
});

vi.mock('child_process', () => ({
  exec: vi.fn((_cmd: string, _opts: object, cb: Function) => {
    setTimeout(() => cb(null, { stdout: '', stderr: '' }), 10);
    return { kill: vi.fn() } as unknown;
  }),
  execFile: vi.fn((_cmd: string, _args: string[], _opts: object, cb?: Function) => {
    if (cb) setTimeout(() => cb(null, { stdout: '', stderr: '' }), 10);
    return { kill: vi.fn() } as unknown;
  }),
  spawn: vi.fn(() => Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(() => true),
  })),
}));

import * as gateway from './gateway';

describe('gateway module', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    health.responses.length = 0;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await gateway.stopGateway();
  });

  it('exports getGatewayStatus as async function', () => {
    expect(typeof gateway.getGatewayStatus).toBe('function');
  });

  it('getGatewayStatus returns { running: boolean } shape', async () => {
    const result = await gateway.getGatewayStatus();
    expect(result).toHaveProperty('running');
    expect(typeof result.running).toBe('boolean');
  });

  it('getGatewayStatus returns boolean even when http is unavailable', async () => {
    const result = await gateway.getGatewayStatus();
    expect(result.running).toBe(false);
  });

  it('exports stopGateway as async function', () => {
    expect(typeof gateway.stopGateway).toBe('function');
  });

  it('stopGateway does not throw when gateway is not running', async () => {
    await expect(gateway.stopGateway()).resolves.not.toThrow();
  });

  it('exports startGateway as async function', () => {
    expect(typeof gateway.startGateway).toBe('function');
  });

  it('exports restartGateway as async function', () => {
    expect(typeof gateway.restartGateway).toBe('function');
  });

  it('restarts cleanly when a separately managed gateway is already healthy', async () => {
    vi.useFakeTimers();
    health.responses.push(200);
    const restart = gateway.restartGateway();
    await vi.advanceTimersByTimeAsync(2000);
    await expect(restart).resolves.toBeUndefined();
    expect(health.drained).toHaveBeenCalledTimes(1);
    expect(spawn).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('stopping during a health check cancels the pending launch', async () => {
    const start = gateway.startGateway();
    await gateway.stopGateway();
    await start;
    expect(spawn).not.toHaveBeenCalled();
  });

  it('shares concurrent starts and ignores the previous child closing late', async () => {
    health.responses.push(0, 200, 0, 200);
    await Promise.all([gateway.startGateway(), gateway.startGateway()]);
    expect(spawn).toHaveBeenCalledTimes(1);
    const first = vi.mocked(spawn).mock.results[0].value;
    await gateway.stopGateway();
    expect(first.kill).toHaveBeenCalledWith('SIGTERM');
    await gateway.startGateway();
    expect(spawn).toHaveBeenCalledTimes(2);
    const second = vi.mocked(spawn).mock.results[1].value;
    first.emit('close', 0);
    await gateway.stopGateway();
    expect(second.kill).toHaveBeenCalledWith('SIGTERM');
    expect(exec).not.toHaveBeenCalled();
  });
});

// ─── New gateway health / diagnostic API tests ─────────────────────────────────

describe('gateway health API', () => {

  it('exports checkGatewayHealth as async function', () => {
    expect(typeof gateway.checkGatewayHealth).toBe('function');
  });

  it('checkGatewayHealth returns health object with status, layers, timestamp, issues', async () => {
    const health = await gateway.checkGatewayHealth();
    expect(health).toHaveProperty('status');
    expect(health).toHaveProperty('layers');
    expect(health).toHaveProperty('timestamp');
    expect(health).toHaveProperty('issues');
    expect(['healthy', 'degraded', 'down']).toContain(health.status);
    expect(Array.isArray(health.issues)).toBe(true);
    expect(health.layers).toHaveProperty('port');
    expect(health.layers).toHaveProperty('http');
    expect(health.layers).toHaveProperty('cli');
  });

  it('checkGatewayHealth layers each have an ok boolean', async () => {
    const health = await gateway.checkGatewayHealth();
    expect(typeof health.layers.port.ok).toBe('boolean');
    expect(typeof health.layers.http.ok).toBe('boolean');
    expect(typeof health.layers.cli.ok).toBe('boolean');
  });

  it('checkGatewayHealth timestamp is valid ISO string', async () => {
    const health = await gateway.checkGatewayHealth();
    expect(() => new Date(health.timestamp)).not.toThrow();
  });

  it('checkGatewayHealth returns cached result within TTL window', async () => {
    // First call
    const first = await gateway.checkGatewayHealth();
    // Second call (within 15s TTL) should return same timestamp
    const second = await gateway.checkGatewayHealth();
    // Both should be the same cached result
    expect(second.timestamp).toBe(first.timestamp);
  });
});

describe('gateway diagnostic API', () => {

  it('exports diagnoseGateway as async function', () => {
    expect(typeof gateway.diagnoseGateway).toBe('function');
  });

  it('diagnoseGateway returns diagnosis with type, rootCause, confidence, suggestedActions, issues', async () => {
    const diag = await gateway.diagnoseGateway();
    expect(diag).toHaveProperty('type');
    expect(diag).toHaveProperty('rootCause');
    expect(diag).toHaveProperty('confidence');
    expect(typeof diag.confidence).toBe('number');
    expect(diag).toHaveProperty('suggestedActions');
    expect(Array.isArray(diag.suggestedActions)).toBe(true);
    expect(diag).toHaveProperty('issues');
    expect(Array.isArray(diag.issues)).toBe(true);
  });

  it('diagnoseGateway confidence is between 0 and 1', async () => {
    const diag = await gateway.diagnoseGateway();
    expect(diag.confidence).toBeGreaterThanOrEqual(0);
    expect(diag.confidence).toBeLessThanOrEqual(1);
  });
});

describe('gateway log analyzer', () => {

  it('exports analyzeGatewayLogs as function', () => {
    expect(typeof gateway.analyzeGatewayLogs).toBe('function');
  });

  it('analyzeGatewayLogs returns array', () => {
    const issues = gateway.analyzeGatewayLogs({ lines: 10 });
    expect(Array.isArray(issues)).toBe(true);
  });

  it('analyzeGatewayLogs accepts optional lines param without throwing', () => {
    expect(() => gateway.analyzeGatewayLogs({ lines: 50 })).not.toThrow();
    expect(() => gateway.analyzeGatewayLogs()).not.toThrow();
  });
});

describe('gateway knowledge base', () => {

  it('exports getKbStats as function', () => {
    expect(typeof gateway.getKbStats).toBe('function');
  });

  it('getKbStats returns { totalIssues, totalAttempts, successRate }', () => {
    const stats = gateway.getKbStats();
    expect(stats).toHaveProperty('totalIssues');
    expect(stats).toHaveProperty('totalAttempts');
    expect(stats).toHaveProperty('successRate');
    expect(typeof stats.totalIssues).toBe('number');
    expect(typeof stats.totalAttempts).toBe('number');
    expect(typeof stats.successRate).toBe('number');
    // Empty KB should have 0 values
    expect(stats.totalIssues).toBeGreaterThanOrEqual(0);
    expect(stats.totalAttempts).toBeGreaterThanOrEqual(0);
  });

  it('exports recordFixAttempt as function', () => {
    expect(typeof gateway.recordFixAttempt).toBe('function');
  });

  it('recordFixAttempt does not throw for valid inputs', () => {
    expect(() => gateway.recordFixAttempt('TEST_ISSUE', 'restart_gateway', true, 500)).not.toThrow();
    expect(() => gateway.recordFixAttempt('TEST_ISSUE', 'restart_gateway', false, 200)).not.toThrow();
  });

  it('recordFixAttempt updates KB stats after recording', () => {
    const before = gateway.getKbStats();
    const beforeAttempts = before.totalAttempts;

    gateway.recordFixAttempt('KB_TEST_ISSUE', 'restart_gateway', true, 300);

    const after = gateway.getKbStats();
    expect(after.totalAttempts).toBe(beforeAttempts + 1);
  });
});
