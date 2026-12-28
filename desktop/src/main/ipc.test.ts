/**
 * Unit tests for desktop/main/ipc.ts — input validation helpers
 * These are the pure validation functions used by IPC handlers.
 */
import { describe, expect, it } from 'vitest';

import {
  isSafeString,
  isValidBotState,
  isAllowedCommand,
  sanitizeSkillName,
  sanitizeBackupId,
} from './ipc-input';

// ── isSafeString ─────────────────────────────────────────────────────────────
describe('isSafeString', () => {
  it('returns the string when valid', () => {
    expect(isSafeString('hello')).toBe('hello');
    expect(isSafeString('')).toBe('');
    expect(isSafeString('中文测试')).toBe('中文测试');
  });

  it('accepts boundary length (256 chars)', () => {
    const s = 'a'.repeat(256);
    expect(isSafeString(s)).toBe(s);
  });

  it('throws when value is not a string', () => {
    expect(() => isSafeString(null)).toThrow('Expected string');
    expect(() => isSafeString(undefined)).toThrow('Expected string');
    expect(() => isSafeString(42)).toThrow('Expected string');
    expect(() => isSafeString({})).toThrow('Expected string');
  });

  it('throws when value exceeds maxLen', () => {
    expect(() => isSafeString('a'.repeat(257))).toThrow('Input too long');
    expect(() => isSafeString('a'.repeat(300), 128)).toThrow('Input too long');
  });

  it('respects custom maxLen', () => {
    expect(isSafeString('abc', 3)).toBe('abc');
    expect(() => isSafeString('abcd', 3)).toThrow('Input too long');
  });
});

// ── isValidBotState ─────────────────────────────────────────────────────────
describe('isValidBotState', () => {
  it('returns valid states', () => {
    expect(isValidBotState('IDLE')).toBe('IDLE');
    expect(isValidBotState('THINKING')).toBe('THINKING');
    expect(isValidBotState('SPEAKING')).toBe('SPEAKING');
  });

  it('throws for invalid states', () => {
    expect(() => isValidBotState('RUNNING')).toThrow('Invalid bot state');
    expect(() => isValidBotState('idle')).toThrow('Invalid bot state');
    expect(() => isValidBotState('')).toThrow('Invalid bot state');
    expect(() => isValidBotState('IDLE_THINKING')).toThrow('Invalid bot state');
  });

  it('throws for non-string values', () => {
    expect(() => isValidBotState(null)).toThrow('Expected string');
    expect(() => isValidBotState(123)).toThrow('Expected string');
  });
});

// ── isAllowedCommand ────────────────────────────────────────────────────────
describe('isAllowedCommand', () => {
  it('returns true for whitelisted commands', () => {
    expect(isAllowedCommand('status')).toBe(true);
    expect(isAllowedCommand('doctor')).toBe(true);
    expect(isAllowedCommand('agents list')).toBe(true);
    expect(isAllowedCommand('skills list')).toBe(true);
    expect(isAllowedCommand('pairing create')).toBe(true);
    expect(isAllowedCommand('backup list')).toBe(true);
    expect(isAllowedCommand('backup create')).toBe(true);
  });

  it('is case-insensitive for the primary command', () => {
    expect(isAllowedCommand('STATUS')).toBe(true);
    expect(isAllowedCommand('Doctor')).toBe(true);
    // Args are also lowercased
    expect(isAllowedCommand('AGENTS LIST')).toBe(true);
  });

  it('returns false for non-whitelisted commands', () => {
    expect(isAllowedCommand('rm -rf /')).toBe(false);
    expect(isAllowedCommand('exec')).toBe(false);
    expect(isAllowedCommand('shell')).toBe(false);
    expect(isAllowedCommand('agents delete')).toBe(false);
    expect(isAllowedCommand('skills install')).toBe(false); // needs arg
    expect(isAllowedCommand('uninstall')).toBe(false);
    expect(isAllowedCommand('')).toBe(false);
  });

  it('returns false for commands with extra args', () => {
    expect(isAllowedCommand('agents list --verbose')).toBe(false);
    expect(isAllowedCommand('backup list extra')).toBe(false);
  });

  it('handles whitespace correctly', () => {
    expect(isAllowedCommand('  status  ')).toBe(true);
    // Source uses trim() which removes newlines too
    expect(isAllowedCommand('doctor\n')).toBe(true);
  });
});

// ── sanitizeSkillName ───────────────────────────────────────────────────────
describe('sanitizeSkillName', () => {
  it('accepts valid names', () => {
    expect(sanitizeSkillName('my-skill')).toBe('my-skill');
    expect(sanitizeSkillName('my_skill')).toBe('my_skill');
    expect(sanitizeSkillName('MySkill123')).toBe('MySkill123');
    expect(sanitizeSkillName('a')).toBe('a');
  });

  it('throws for invalid characters', () => {
    expect(() => sanitizeSkillName('my skill')).toThrow('Invalid skill name');
    expect(() => sanitizeSkillName('my/skill')).toThrow('Invalid skill name');
    expect(() => sanitizeSkillName('skill@tool')).toThrow('Invalid skill name');
    expect(() => sanitizeSkillName('skill<script>')).toThrow('Invalid skill name');
    expect(() => sanitizeSkillName('')).toThrow('Invalid skill name');
  });

  it('throws for names exceeding 128 chars', () => {
    const longName = 'a'.repeat(129);
    expect(() => sanitizeSkillName(longName)).toThrow('Skill name too long');
    // 128 is OK
    expect(sanitizeSkillName('a'.repeat(128))).toBe('a'.repeat(128));
  });

  it('allows hyphens, underscores, alphanumerics', () => {
    expect(sanitizeSkillName('skill-1_2-A')).toBe('skill-1_2-A');
  });
});

// ── sanitizeBackupId ────────────────────────────────────────────────────────
describe('sanitizeBackupId', () => {
  it('accepts valid IDs', () => {
    expect(sanitizeBackupId('backup-001')).toBe('backup-001');
    expect(sanitizeBackupId('backup_001')).toBe('backup_001');
    expect(sanitizeBackupId('ABC123')).toBe('ABC123');
  });

  it('throws for invalid IDs', () => {
    expect(() => sanitizeBackupId('backup 001')).toThrow('Invalid backup ID');
    expect(() => sanitizeBackupId('backup/001')).toThrow('Invalid backup ID');
    expect(() => sanitizeBackupId('backup@001')).toThrow('Invalid backup ID');
    expect(() => sanitizeBackupId('')).toThrow('Invalid backup ID');
  });

  it('throws for IDs exceeding 128 chars', () => {
    const longId = 'a'.repeat(129);
    expect(() => sanitizeBackupId(longId)).toThrow('Backup ID too long');
    expect(sanitizeBackupId('a'.repeat(128))).toBe('a'.repeat(128));
  });
});
