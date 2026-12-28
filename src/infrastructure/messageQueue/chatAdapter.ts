/**
 * Message Queue Infrastructure - Chat Service Adapter
 *
 * Bridges the domain use cases with the actual Supabase chat service.
 * Provides the MessageSendFn implementation.
 */

import * as chatService from '../../services/chatService';
import type { MessageSendFn } from '../../domain/messageQueue';
import type { TrixNativeChannelClient } from '../../services/TrixNativeChannelClient';

/**
 * Create a MessageSendFn that delegates to the Supabase chat service.
 * This adapter translates domain parameters to the chat service API.
 */
export function createSupabaseMessageSendFn(): MessageSendFn {
  return async (params) => {
    const { conversationId, text, messageType, mediaUri, mediaType, mediaSize, mediaMetadata } = params;

    if (params.target?.kind !== 'supabase') throw new Error('缺少好友消息的投递目标');
    const { userId } = params.target;
    // Conversation keys sort the UUIDs lexicographically. Either participant
    // may occupy the first position, and a bare friend ID is also supported.
    const parts = conversationId.split('_');
    const friendId = parts.length === 1 ? conversationId
      : parts.length === 2 && parts.includes(userId) ? parts.find(id => id !== userId) : undefined;
    if (!friendId || friendId === userId) throw new Error('好友会话不匹配');

    if (messageType !== 'text' && mediaUri) {
      const resolvedMediaType = mediaType || 'application/octet-stream';
      const resolvedMediaSize = mediaSize || 0;
      const category = resolvedMediaType.startsWith('image/') ? 'image' : resolvedMediaType.startsWith('video/') ? 'video' : resolvedMediaType.startsWith('audio/') ? 'audio' : 'file';

      const result = await chatService.sendMessageWithMedia(
        friendId,
        'user',
        text,
        {
          uri: mediaUri,
          type: resolvedMediaType,
          size: resolvedMediaSize,
          category,
          metadata: mediaMetadata,
        },
        messageType,
        userId,
      );

      if (!result) {
        throw new Error('发送媒体消息失败');
      }
      return result;
    }

    const result = await chatService.sendMessage(friendId, 'user', text, userId);
    if (!result) {
      throw new Error('发送消息失败');
    }
    return result;
  };
}

/**
 * Create a MessageSendFn for the TrixNativeChannel (WebSocket-based).
 * Used for the AI companion chat, not friend chat.
 */
export function createNativeChannelSendFn(client: Pick<TrixNativeChannelClient, 'sendMessage'>): MessageSendFn {
  return (message) => client.sendMessage({
    text: message.text,
    contentType: message.messageType,
    mediaUrl: message.mediaUri,
    mediaMimeType: message.mediaType,
    mediaMetadata: message.mediaMetadata,
    clientMessageId: message.id,
  });
}
