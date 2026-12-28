/**
 * StorageService Tests
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import storageService from './StorageService';

function createLocalStorageMock() {
  const values = new Map<string, string>();
  return {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
    removeItem: vi.fn((key: string) => { values.delete(key); }),
    clear: vi.fn(() => values.clear()),
    key: vi.fn((index: number) => [...values.keys()][index] ?? null),
    get length() { return values.size; },
  };
}

describe('StorageService', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createLocalStorageMock());
    storageService.clearCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('set', () => {
    it('reports quota exhaustion without discarding existing data or caching a failed update', async () => {
      localStorage.setItem('external', 'keep');
      await storageService.set('trix_draft', 'previous');
      const full = new DOMException('quota', 'QuotaExceededError');
      vi.mocked(localStorage.setItem).mockImplementationOnce(() => { throw full; });
      await expect(storageService.set('trix_draft', 'next')).rejects.toBe(full);
      expect(localStorage.removeItem).not.toHaveBeenCalled();
      expect(localStorage.getItem('external')).toBe('keep');
      expect(await storageService.get('trix_draft')).toBe('previous');
      expect(await storageService.get('trix_draft', { useCache: false })).toBe('previous');
    });

    it('invalidates a prior cached value on a storage-only update', async () => {
      await storageService.set('trix_draft', 'old');
      await storageService.set('trix_draft', 'latest', { useCache: false });
      expect(await storageService.get('trix_draft')).toBe('latest');
    });

    it('does not cache a value that persistence cannot serialize', async () => {
      await expect(storageService.set('trix_draft', undefined)).rejects.toThrow(TypeError);
      expect(localStorage.setItem).not.toHaveBeenCalled();
      expect(await storageService.has('trix_draft')).toBe(false);
    });

    it('should store value in localStorage', async () => {
      await storageService.set('testKey', 'testValue');

      expect(localStorage.setItem).toHaveBeenCalledWith(
        'testKey',
        JSON.stringify('testValue')
      );
    });

    it('should store object values correctly', async () => {
      const obj = { name: 'test', value: 123 };
      await storageService.set('objectKey', obj);

      expect(localStorage.setItem).toHaveBeenCalledWith(
        'objectKey',
        JSON.stringify(obj)
      );
    });

    it('should update cache when useCache is true', async () => {
      await storageService.set('cachedKey', 'value', { useCache: true });

      const cached = await storageService.get('cachedKey');
      expect(cached).toBe('value');
    });

    it('should not persist when persistent is false', async () => {
      await storageService.set('nonPersistent', 'value', { persistent: false });

      expect(localStorage.setItem).not.toHaveBeenCalled();
    });
  });

  describe('get', () => {
    it('cannot restore a deleted value from an earlier pending read', async () => {
      localStorage.setItem('trix_draft', '"previous"');
      const read = storageService.get('trix_draft');
      await storageService.remove('trix_draft');
      expect(await read).toBe('previous');
      expect(await storageService.get('trix_draft')).toBeNull();
    });

    it('preserves non-JSON records when parsing fails', async () => {
      localStorage.setItem('external', 'plain text');
      expect(await storageService.get('external')).toBeNull();
      expect(localStorage.getItem('external')).toBe('plain text');
    });

    it('should retrieve value from localStorage', async () => {
      vi.mocked(localStorage.getItem).mockReturnValue(JSON.stringify('storedValue'));

      const result = await storageService.get('testKey');

      expect(result).toBe('storedValue');
    });

    it('should return null for non-existent keys', async () => {
      vi.mocked(localStorage.getItem).mockReturnValue(null);

      const result = await storageService.get('nonExistent');

      expect(result).toBeNull();
    });

    it('should return cached value when available', async () => {
      await storageService.set('cachedKey', 'cachedValue', { useCache: true });

      const result = await storageService.get('cachedKey');

      expect(result).toBe('cachedValue');
      expect(localStorage.getItem).not.toHaveBeenCalled();
    });

    it('should bypass cache when useCache is false', async () => {
      // First set the value with cache
      await storageService.set('key1', 'value1', { useCache: true });

      // Now get without cache - should read from localStorage
      // Need to mock localStorage to return the value
      vi.mocked(localStorage.getItem).mockReturnValue(JSON.stringify('value1'));

      const result = await storageService.get('key1', { useCache: false });

      expect(result).toBe('value1');
    });

    it('should parse JSON objects correctly', async () => {
      const obj = { name: 'test', count: 42 };
      vi.mocked(localStorage.getItem).mockReturnValue(JSON.stringify(obj));

      const result = await storageService.get('objectKey');

      expect(result).toEqual(obj);
    });
  });

  describe('remove', () => {
    it('should remove value from localStorage', async () => {
      await storageService.remove('testKey');

      expect(localStorage.removeItem).toHaveBeenCalledWith('testKey');
    });

    it('should remove from cache', async () => {
      await storageService.set('toRemove', 'value', { useCache: true });
      await storageService.remove('toRemove');

      // After removal, get should return null
      // Need to mock that localStorage.getItem returns null
      vi.mocked(localStorage.getItem).mockReturnValue(null);

      const result = await storageService.get('toRemove');
      expect(result).toBeNull();
    });
  });

  describe('clear', () => {
    it('clears every application entry and leaves other localStorage data intact', async () => {
      await storageService.set('trix_one', 'first');
      await storageService.set('clawbot_two', 'second');
      await storageService.set('trix_three', 'third');
      localStorage.setItem('external', 'keep');
      await storageService.clear();
      expect(localStorage.clear).not.toHaveBeenCalled();
      expect(localStorage.removeItem).toHaveBeenCalledTimes(3);
      expect(await storageService.keys()).toEqual(['external']);
      expect(localStorage.getItem('external')).toBe('keep');
      expect(storageService.getCacheStats().size).toBe(0);
    });

    it('should clear cache', async () => {
      await storageService.set('cached', 'value', { persistent: false });
      await storageService.clear();
      const result = await storageService.get('cached');
      expect(result).toBeNull();
    });
  });

  describe('has', () => {
    it('should return true for existing key', async () => {
      vi.mocked(localStorage.getItem).mockReturnValue('value');

      const result = await storageService.has('testKey');

      expect(result).toBe(true);
    });

    it('should return false for non-existing key', async () => {
      vi.mocked(localStorage.getItem).mockReturnValue(null);

      const result = await storageService.has('nonExistent');

      expect(result).toBe(false);
    });

    it('should check cache first', async () => {
      await storageService.set('cachedOnly', 'value', { useCache: true, persistent: false });

      const result = await storageService.has('cachedOnly');

      expect(result).toBe(true);
      expect(localStorage.getItem).not.toHaveBeenCalled();
    });
  });

  describe('keys', () => {
    it('should return all keys from localStorage and cache', async () => {
      localStorage.setItem('localKey1', 'first');
      localStorage.setItem('localKey2', 'second');

      // Set a cached-only key
      await storageService.set('cachedKey', 'value', { persistent: false });

      const result = await storageService.keys();

      expect(result).toContain('localKey1');
      expect(result).toContain('localKey2');
      expect(result).toContain('cachedKey');
    });
  });

  describe('getMany', () => {
    it('should batch get multiple keys', async () => {
      vi.mocked(localStorage.getItem)
        .mockReturnValueOnce(JSON.stringify('value1'))
        .mockReturnValueOnce(JSON.stringify('value2'))
        .mockReturnValueOnce(null);

      const result = await storageService.getMany(['key1', 'key2', 'key3']);

      expect(result.size).toBe(2);
      expect(result.get('key1')).toBe('value1');
      expect(result.get('key2')).toBe('value2');
      expect(result.has('key3')).toBe(false);
    });
  });

  describe('setMany', () => {
    it('should batch set multiple values from record', async () => {
      await storageService.setMany({ key1: 'value1', key2: 'value2' });

      expect(localStorage.setItem).toHaveBeenCalledTimes(2);
    });

    it('should batch set multiple values from Map', async () => {
      const map = new Map([
        ['mapKey1', 'mapValue1'],
        ['mapKey2', 'mapValue2'],
      ]);

      await storageService.setMany(map);

      expect(localStorage.setItem).toHaveBeenCalledTimes(2);
    });
  });

  describe('getSize', () => {
    it('should calculate storage size correctly', async () => {
      localStorage.setItem('key1', 'value1');
      localStorage.setItem('key2', 'value2');

      const size = await storageService.getSize();

      expect(size).toBe(20); // 4+6 + 4+6 = 20
    });
  });

  describe('clearCache', () => {
    it('should clear only cache without affecting localStorage', async () => {
      await storageService.set('cached', 'value', { useCache: true });

      storageService.clearCache();
      expect(storageService.getCacheStats().size).toBe(0);
      expect(await storageService.get('cached')).toBe('value');
      expect(localStorage.getItem).toHaveBeenCalledWith('cached');
    });
  });

  describe('getCacheStats', () => {
    it('should return cache statistics', async () => {
      await storageService.set('key1', 'value1', { useCache: true });
      await storageService.set('key2', 'value2', { useCache: true });

      const stats = storageService.getCacheStats();

      expect(stats.size).toBe(2);
      expect(stats.keys).toContain('key1');
      expect(stats.keys).toContain('key2');
    });
  });
});
