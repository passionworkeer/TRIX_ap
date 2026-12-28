/**
 * Storage Service - 统一的本地存储服务
 *
 * 功能：
 * - 保留异步接口，按调用顺序访问同步 localStorage
 * - 内存缓存层，提升性能
 * - 自动序列化/反序列化
 * - 类型安全
 * - 统一的错误处理
 */

import { logger } from '../utils/logger';

type StorageKey = string;

interface StorageOptions {
  useCache?: boolean; // 是否使用内存缓存
  persistent?: boolean; // 是否持久化到 localStorage
}

class StorageService {
  private readonly cache = new Map<StorageKey, unknown>();

  /**
   * 获取存储的值
   */
  async get<T = any>(key: StorageKey, options: StorageOptions = {}): Promise<T | null> {
    const { useCache = true } = options;

    // 优先从缓存读取
    if (useCache && this.cache.has(key)) {
      return this.cache.get(key) as T;
    }

    // Read and update the cache in one turn. A deferred parse could resurrect
    // an earlier value after a later set(), remove() or clear().
    try {
      const serialized = localStorage.getItem(key);
      if (serialized === null) return null;
      const value = JSON.parse(serialized) as T;
      if (useCache) this.cache.set(key, value);
      return value;
    } catch {
      // A failed read may be temporary. Never erase the stored value here.
      logger.database.error(`[StorageService] 读取失败: ${key}`);
      return null;
    }
  }

  /** Report success only after the requested write has completed. */
  async set(key: StorageKey, value: unknown, options: StorageOptions = {}): Promise<void> {
    const { useCache = true, persistent = true } = options;
    if (persistent) {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) throw new TypeError('无法序列化的存储值');
      // A full origin may also hold drafts, account data or other applications'
      // records. Propagate the error to the caller instead of deleting arbitrary rows.
      localStorage.setItem(key, serialized);
    }
    if (useCache) this.cache.set(key, value);
    else if (persistent) this.cache.delete(key);
  }

  /**
   * 删除值
   */
  async remove(key: StorageKey): Promise<void> {
    // 清除缓存
    this.cache.delete(key);

    // 删除持久化数据
    try {
      localStorage.removeItem(key);
    } catch (error) {
      logger.database.error(`[StorageService] 删除失败: ${key}`, error);
    }
  }

  /**
   * 批量获取
   */
  async getMany<T = any>(keys: StorageKey[]): Promise<Map<StorageKey, T>> {
    const result = new Map<StorageKey, T>();

    await Promise.all(
      keys.map(async (key) => {
        const value = await this.get<T>(key);
        if (value !== null) {
          result.set(key, value);
        }
      })
    );

    return result;
  }

  /**
   * 批量设置
   */
  async setMany(entries: Map<StorageKey, any> | Record<string, any>): Promise<void> {
    const items = entries instanceof Map
      ? Array.from(entries.entries())
      : Object.entries(entries);

    await Promise.all(
      items.map(([key, value]) => this.set(key, value))
    );
  }

  /**
   * 清空所有数据（仅清除应用自己的数据，保留第三方库如 Supabase 的认证数据）
   */
  async clear(): Promise<void> {
    // 清空缓存
    this.cache.clear();

    // 选择性清空 localStorage - 只清除应用自己的数据
    // 保留所有非 trix_ 前缀的键（如 Supabase auth tokens）
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.startsWith('trix_') || key.startsWith('clawbot_'))) {
          keysToRemove.push(key);
        }
      }
      keysToRemove.forEach(key => localStorage.removeItem(key));
    } catch (error) {
      logger.database.error('[StorageService] 清空失败', error);
    }
  }

  /**
   * 检查键是否存在
   */
  async has(key: StorageKey): Promise<boolean> {
    // 优先检查缓存
    if (this.cache.has(key)) {
      return true;
    }

    // 检查 localStorage
    return localStorage.getItem(key) !== null;
  }

  /**
   * 获取所有键
   */
  async keys(): Promise<StorageKey[]> {
    // Use localStorage.key() iteration instead of Object.keys()
    // This works better with mocks and is more reliable
    const localStorageKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key !== null) {
        localStorageKeys.push(key);
      }
    }

    const cachedKeys = Array.from(this.cache.keys());

    // 合并并去重
    return Array.from(new Set([...localStorageKeys, ...cachedKeys]));
  }

  /**
   * 获取存储大小（估算）
   */
  async getSize(): Promise<number> {
    let totalSize = 0;

    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key) {
        const value = localStorage.getItem(key);
        if (value) {
          totalSize += key.length + value.length;
        }
      }
    }

    return totalSize;
  }

  /**
   * 清空缓存
   */
  clearCache(): void {
    this.cache.clear();
  }

  /**
   * 获取缓存统计
   */
  getCacheStats(): { size: number; keys: string[] } {
    return {
      size: this.cache.size,
      keys: Array.from(this.cache.keys())
    };
  }
}

// 导出单例
const storageService = new StorageService();

export default storageService;
export { StorageService, type StorageKey, type StorageOptions };

// ============ 常用键定义 ============
export const STORAGE_KEYS = {
  // 用户相关
  USER_ID: 'user_id',
  USER_PROFILE: 'user_profile',

  // Clawbot 相关
  CLAWBOT_DEVICE_ID: 'clawbot_device_id',
  CLAWBOT_DEVICE_TOKEN: 'clawbot_device_token',
  CLAWBOT_PAIRED: 'clawbot_paired',
  CLAWBOT_CHANNEL_URL: 'clawbot_channel_url',
  CLAWBOT_CHANNEL_DEVICE_ID: 'clawbot_channel_device_id',

  // 配置
  THEME: 'theme',
  LANGUAGE: 'language',

  // 临时数据
  TEMP_DATA: 'temp_data',
} as const;
