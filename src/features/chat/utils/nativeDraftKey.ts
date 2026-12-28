import nativeClient from '../../../services/TrixNativeChannelClient';

// Stable per user, channel and conversation. Omit credentials and URL queries.
export function nativeDraftKey(userId?: string): string | null {
  const session = nativeClient.getSession();
  if (!userId || session?.appUserId !== userId || !session.conversationId) return null;
  try {
    const url = new URL(session.serverUrl);
    const scope = [userId, session.accountId, session.clientId, session.conversationId, url.origin, url.pathname];
    return `trix_clawbot_draft_attachments_v2:${JSON.stringify(scope)}`;
  } catch {
    return null;
  }
}
