import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChangeEvent } from 'react';
import ChatDetail from './ChatDetail';

// Exercise the screen itself. Replace its navigation, media, transport and
// presentation boundaries so no device, account or browser service is needed.
const fixtures = vi.hoisted(() => ({
  owner: 'reader-1',
  speechResult: vi.fn() as (text: string) => void,
  recipient: 'clawbot',
  historyState: {} as Record<string, unknown>,
  showWarning: vi.fn(),
  uploadFriend: vi.fn(),
  sendMedia: vi.fn(),
  account: 'pair-1',
  channelMessages: [{ id: 'one', sender: 'bot', content: 'welcome', timestamp: 1200 }],
  send: vi.fn(),
  sendFriend: vi.fn(),
  upload: vi.fn(),
  history: vi.fn(),
  markRead: vi.fn(),
  showError: vi.fn(),
  handleError: vi.fn(),
  removeChannel: vi.fn(),
}));

vi.mock('react-router-dom', () => ({
  useLocation: () => ({ state: { ...fixtures.historyState, name: fixtures.recipient, isBot: fixtures.recipient === 'clawbot' } }),
  useParams: () => ({ friendId: fixtures.recipient }),
  useNavigate: () => vi.fn(),
}));
vi.mock('../constants', () => ({ IMAGES: {} }));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: fixtures.owner } }) }));
vi.mock('../contexts/ClawbotChannelContext', () => ({
  useClawbotChannel: () => ({
    messages: fixtures.channelMessages,
    sendMessage: fixtures.send,
    uploadAttachment: fixtures.upload,
    isPaired: true,
  }),
}));
vi.mock('../services/TrixNativeChannelClient', () => ({
  default: {
    getSession: () => ({
      appUserId: fixtures.owner,
      accountId: fixtures.account,
      clientId: 'viewer',
      conversationId: 'thread',
      serverUrl: 'https://example.invalid/channel?unused=query',
    }),
  },
}));
vi.mock('../config/supabase', () => ({
  getUsersLastActive: async () => ({}),
  supabase: {
    auth: { getSession: async () => ({ data: { session: { user: { id: fixtures.owner } } } }) },
    channel: () => ({ on: () => ({ subscribe: vi.fn() }) }),
    removeChannel: fixtures.removeChannel,
  },
}));
vi.mock('../services/databaseService', () => ({
  sendMessage: fixtures.sendFriend,
  sendMessageWithMedia: fixtures.sendMedia,
  getChatHistory: fixtures.history,
  markMessagesAsRead: fixtures.markRead,
}));
vi.mock('../services/uploadService', () => ({ resolveFileCategory: () => 'file', uploadFile: fixtures.uploadFriend }));
vi.mock('browser-image-compression', () => ({ default: vi.fn() }));
vi.mock('../features/chat/utils/aiPrompt', () => ({ detectAIActionFromInput: () => 'chat' }));
vi.mock('../hooks/useNotification', () => ({ useNotification: () => ({ showError: fixtures.showError, showWarning: fixtures.showWarning }) }));
vi.mock('../hooks/useSpeechToText', () => ({
  useSpeechToText: (callbacks: { onResult: (text: string) => void }) => {
    fixtures.speechResult = callbacks.onResult;
    return {};
  },
}));
vi.mock('../hooks/useConfirmModal', () => ({ useConfirmModal: () => ({ ConfirmModalRenderer: () => null }) }));
vi.mock('../utils/errorHandler', () => ({ useErrorHandler: () => ({ handleError: fixtures.handleError }) }));
vi.mock('../utils/dateFormat', () => ({ formatTime: () => '12:00' }));
vi.mock('../components/VoiceRecorder', () => ({ default: () => null }));
vi.mock('../components/chat/ChatHeader', () => ({ default: ({ name }: { name: string }) => <h1>{name}</h1> }));
vi.mock('../components/chat/MessageList', async () => {
  const { forwardRef } = await import('react');
  return {
    default: forwardRef<HTMLDivElement, { messages: { text: string }[] }>(({ messages }, ref) => (
      <div ref={ref} data-testid="messages">{messages.map(item => item.text).join('|')}</div>
    )),
  };
});
interface ComposerProps {
  input: string;
  attachmentPreviews: unknown[];
  onInputChange: (value: string) => void;
  onSend: () => void;
  onFileSelect: (event: ChangeEvent<HTMLInputElement>) => void;
}
vi.mock('../components/chat/MessageInput', () => ({
  default: ({ input, onInputChange, onSend, onFileSelect, attachmentPreviews }: ComposerProps) => (
    <>
      <input aria-label="draft" value={input} onChange={event => onInputChange(event.target.value)} />
      <input aria-label="files" type="file" onChange={onFileSelect} />
      <button onClick={() => onSend()}>send</button>
      <output>{attachmentPreviews.length}</output>
    </>
  ),
}));

function changeDraft(value: string) {
  fireEvent.change(screen.getByLabelText('draft'), { target: { value } });
}
function send() {
  fireEvent.click(screen.getByText('send'));
}
function attach() {
  fireEvent.change(screen.getByLabelText('files'), { target: { files: [new File(['x'], 'note.txt')] } });
}

describe('ChatDetail', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sessionStorage.clear();
    fixtures.owner = 'reader-1';
    fixtures.recipient = 'clawbot';
    fixtures.account = 'pair-1';
    fixtures.historyState = {};
    fixtures.upload.mockResolvedValue({ attachmentId: 'upload-1', url: '/local/file', kind: 'file' });
    fixtures.history.mockResolvedValue({ messages: [], hasMore: false });
  });

  it('sends bot messages on the native channel only', async () => {
    render(<ChatDetail />);
    expect(await screen.findByText('welcome')).toBeInTheDocument();
    changeDraft('  hello  ');
    send();
    expect(fixtures.send).toHaveBeenCalledWith('hello', 'text', undefined, undefined, undefined, []);
    expect(fixtures.sendFriend).not.toHaveBeenCalled();
    expect(fixtures.history).not.toHaveBeenCalled();
    expect(screen.getByLabelText('draft')).toHaveValue('');
  });

  it('does not overwrite new typing with a delayed send failure', async () => {
    let fail!: () => void;
    fixtures.send.mockImplementation(() => new Promise((_resolve, reject) => { fail = () => reject(new Error('offline')); }));
    render(<ChatDetail />);
    changeDraft('first');
    send();
    changeDraft('next');
    await act(async () => fail());
    expect(fixtures.showError).toHaveBeenCalled();
    expect(screen.getByLabelText('draft')).toHaveValue('next');
  });

  it('keeps dictated text when a previous send fails after speech recognition', async () => {
    let fail!: () => void;
    fixtures.send.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error('offline')); }));
    render(<ChatDetail />);
    changeDraft('first');
    send();
    act(() => fixtures.speechResult('dictated next'));
    await act(async () => fail());
    expect(fixtures.showError).toHaveBeenCalled();
    expect(screen.getByLabelText('draft')).toHaveValue('dictated next');
  });

  it('restores a rejected draft when no newer edit exists', async () => {
    fixtures.send.mockRejectedValueOnce(new Error('offline'));
    render(<ChatDetail />);
    changeDraft('unsent');
    send();
    await waitFor(() => expect(screen.getByLabelText('draft')).toHaveValue('unsent'));
  });

  it('keeps uploaded drafts scoped to the original user and pairing across remounts', async () => {
    const view = render(<ChatDetail />);
    attach();
    expect(await screen.findByText('1')).toBeInTheDocument();
    expect(sessionStorage.key(0)).not.toContain('unused=query');
    fixtures.account = 'pair-2';
    view.rerender(<ChatDetail />);
    expect(screen.getByText('0')).toBeInTheDocument();
    fixtures.account = 'pair-1';
    fixtures.owner = 'reader-2';
    view.rerender(<ChatDetail />);
    expect(screen.getByText('0')).toBeInTheDocument();
    fixtures.owner = 'reader-1';
    view.rerender(<ChatDetail />);
    expect(screen.getByText('1')).toBeInTheDocument();
    send();
    expect(fixtures.send.mock.calls[0][5]).toMatchObject([{ uploadId: 'upload-1' }]);
    expect(sessionStorage.length).toBe(0);
  });

  it('ignores old snapshot history entries and preserves independent uploaded attachments', async () => {
    const view = render(<ChatDetail />);
    attach();
    await screen.findByText('1');
    attach();
    await screen.findByText('2');
    view.unmount();
    fixtures.historyState = { photoUri: '/old/photo', autoSendPrompt: 'legacy snapshot' };
    render(<ChatDetail />);
    await screen.findByText('2');
    expect(screen.getByLabelText('draft')).toHaveValue('');
    expect(fixtures.send).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(1);
  });

  it('keeps the first friend attachment and explains the one-file limit', async () => {
    fixtures.recipient = 'friend';
    fixtures.uploadFriend.mockResolvedValue({ uri: '/one', type: 'text/plain', size: 1 });
    fixtures.sendMedia.mockResolvedValue('saved');
    render(<ChatDetail />);
    await waitFor(() => expect(fixtures.markRead).toHaveBeenCalledWith('friend'));
    attach();
    await screen.findByText('1');
    attach();
    expect(fixtures.uploadFriend).toHaveBeenCalledTimes(1);
    expect(fixtures.showWarning).toHaveBeenCalledWith(expect.stringContaining('一个附件'));
    expect(screen.getByText('1')).toBeInTheDocument();
    send();
    await waitFor(() => expect(fixtures.sendMedia).toHaveBeenCalledWith(
      'friend', 'user', '', expect.objectContaining({ uri: '/one' }), 'file', 'reader-1',
    ));
    expect(screen.getByText('0')).toBeInTheDocument();
  });

  it('does not send a partial draft while an upload is still active', async () => {
    let finish!: () => void;
    fixtures.upload.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ attachmentId: 'a', url: '/a', kind: 'file' });
    }));
    render(<ChatDetail />);
    changeDraft('note');
    attach();
    send();
    expect(fixtures.send).not.toHaveBeenCalled();
    expect(screen.getByLabelText('draft')).toHaveValue('note');
    await act(async () => finish());
    await screen.findByText('1');
    send();
    expect(fixtures.send.mock.calls[0][5]).toMatchObject([{ uploadId: 'a' }]);
  });

  it('keeps previous uploads when another fails', async () => {
    render(<ChatDetail />);
    attach();
    await screen.findByText('1');
    fixtures.upload.mockRejectedValueOnce(new Error('offline'));
    attach();
    await waitFor(() => expect(fixtures.handleError).toHaveBeenCalled());
    expect(screen.getByText('1')).toBeInTheDocument();
  });

  it('rolls back optimistic messages if the database returns no confirmation', async () => {
    fixtures.recipient = 'friend';
    fixtures.sendFriend.mockResolvedValueOnce(null);
    render(<ChatDetail />);
    await waitFor(() => expect(fixtures.markRead).toHaveBeenCalledWith('friend'));
    changeDraft('draft');
    send();
    await waitFor(() => expect(fixtures.showError).toHaveBeenCalled());
    expect(fixtures.sendFriend).toHaveBeenCalledWith('friend', 'user', 'draft', 'reader-1');
    expect(screen.getByLabelText('draft')).toHaveValue('draft');
    expect(screen.getByTestId('messages')).toHaveTextContent(/^$/);
  });

  it('does not mark a closed conversation read when its history arrives late', async () => {
    let done!: () => void;
    fixtures.history.mockImplementationOnce(() => new Promise(resolve => {
      done = () => resolve({ messages: [], hasMore: false });
    }));
    fixtures.recipient = 'friend';
    const view = render(<ChatDetail />);
    await waitFor(() => expect(fixtures.history).toHaveBeenCalledWith('friend'));
    fixtures.recipient = 'clawbot';
    view.rerender(<ChatDetail />);
    await act(async () => done());
    expect(screen.getByTestId('messages')).toHaveTextContent('welcome');
    expect(fixtures.markRead).not.toHaveBeenCalled();
    expect(fixtures.removeChannel).toHaveBeenCalledOnce();
  });
});
