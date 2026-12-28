import { useState, useCallback, useRef, useEffect } from 'react';
import type { ClawbotChannelMessage } from '../types/clawbotChannel';
import { logger } from '../utils/logger';
import { channelMessageId, mergeChannelMessages } from '../utils/channelMessages';

interface UseClawbotMessagesOptions {
  /** 用户 ID（用于加载历史） */
  userId?: string;
  /** 加载历史消息 */
  loadHistory?: (userId: string) => Promise<ClawbotChannelMessage[]>;
  /** 保存消息 */
  saveMessage?: (userId: string, message: ClawbotChannelMessage) => Promise<void>;
  /** 删除消息 */
  deleteMessage?: (userId: string, messageId: string) => Promise<void>;
}

interface UseClawbotMessagesReturn {
  /** 消息列表 */
  messages: ClawbotChannelMessage[];
  /** 添加或更新消息 */
  upsertMessage: (message: ClawbotChannelMessage) => void;
  /** 批量添加消息 */
  addMessages: (newMessages: ClawbotChannelMessage[]) => void;
  /** 删除消息 */
  removeMessage: (messageId: string) => void;
  /** 清空所有消息 */
  clearMessages: () => void;
  /** 加载历史消息 */
  loadHistoryMessages: () => Promise<void>;
  /** 保存消息到持久化 */
  persistMessage: (message: ClawbotChannelMessage) => Promise<void>;
}

/**
 * useClawbotMessages - Clawbot 消息管理 Hook
 *
 * 管理消息列表的增删改查和持久化
 */
export function useClawbotMessages(options: UseClawbotMessagesOptions = {}): UseClawbotMessagesReturn {
  const { userId, loadHistory, saveMessage } = options;

  const [messages, setMessages] = useState<ClawbotChannelMessage[]>([]);
  const revision = useRef(0);
  useEffect(() => {
    setMessages([]);
    return () => { revision.current += 1; };
  }, [userId]);

  const upsertMessage = useCallback((message: ClawbotChannelMessage) => {
    setMessages(prev => mergeChannelMessages(prev, [message], 'live'));
  }, []);

  const addMessages = useCallback((batch: ClawbotChannelMessage[]) => {
    setMessages(prev => mergeChannelMessages(prev, batch, 'history'));
  }, []);

  /**
   * 删除消息
   */
  const removeMessage = useCallback((messageId: string) => {
    setMessages((prev) => prev.filter((msg) => {
      const id = channelMessageId(msg);
      return id !== messageId;
    }));
  }, []);

  /**
   * 清空所有消息
   */
  const clearMessages = useCallback(() => {
    revision.current += 1;
    setMessages([]);
  }, []);

  /**
   * 加载历史消息
   */
  const loadHistoryMessages = useCallback(async () => {
    if (!userId || !loadHistory) return;

    try {
      const requestRevision = revision.current;
      const history = await loadHistory(userId);
      if (requestRevision === revision.current && history.length > 0) {
        setMessages(prev => mergeChannelMessages(prev, history, 'history'));
      }
    } catch (error) {
      logger.error('useClawbotMessages', '加载历史失败:', error);
    }
  }, [userId, loadHistory]);

  /**
   * 保存消息到持久化
   */
  const persistMessage = useCallback(async (message: ClawbotChannelMessage) => {
    if (!userId || !saveMessage) return;

    try {
      await saveMessage(userId, {
        ...message,
        id: channelMessageId(message)
      });
    } catch (error) {
      logger.error('useClawbotMessages', '保存消息失败:', error);
    }
  }, [userId, saveMessage]);

  return {
    messages,
    upsertMessage,
    addMessages,
    removeMessage,
    clearMessages,
    loadHistoryMessages,
    persistMessage
  };
}
