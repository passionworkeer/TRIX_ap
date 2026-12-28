/**
 * Component tests for HomeBotBubble.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const translations: Record<string, string> = {
        'home.greeting': 'Hello',
        'home.whatToLearn': 'what do you want to learn today?',
        'homeBotBubble.voiceOff': 'Voice off',
        'homeBotBubble.voiceOn': 'Voice on',
        'homeBotBubble.voiceBroadcastOn': 'Voice playback on',
        'homeBotBubble.voiceBroadcastOff': 'Voice playback off',
        'homeBotBubble.closeConversation': 'Close conversation',
        'homeBotBubble.startConversation': 'Start conversation',
        'homeBotBubble.listening': 'Listening',
        'homeBotBubble.sendMessage': 'Send a message',
        'homeBotBubble.stopRecording': 'Stop recording',
        'homeBotBubble.voiceInput': 'Voice input',
        'homeBotBubble.sendMessageAria': 'Send message',
        'homeBotBubble.openTrixBot': 'Open TRIX bot',
      };
      return translations[key] || key;
    },
  }),
}));

const flow = vi.hoisted(() => ({ owner: 'viewer', scope: 'pair', unlock: vi.fn(), send: vi.fn() }));
vi.mock('../features/chat/utils/nativeDraftKey', () => ({
  nativeDraftKey: (owner: string) => owner + ':' + flow.scope,
}));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: flow.owner },
    profile: {
      id: 'user-123',
      username: 'TestUser',
    },
  }),
}));

vi.mock('../contexts/ClawbotChannelContext', () => ({
  useClawbotChannel: () => ({
    botState: 'IDLE',
    latestBotMessage: null,
    idleEnteredAt: Date.now(),
    hasSessionConversationStarted: false,
    messages: [],
    isPaired: true,
    sendMessage: flow.send,
  }),
}));

vi.mock('../contexts/VoiceSettingsContext', () => ({
  useVoiceSettings: () => ({
    voiceEnabled: true,
    toggleVoiceEnabled: vi.fn(),
  }),
}));

vi.mock('../hooks/useNotification', () => ({
  useNotification: () => ({
    showError: vi.fn(),
  }),
}));

vi.mock('../hooks/useSpeechToText', () => ({
  useSpeechToText: () => ({
    isListening: false,
    transcript: '',
    interimTranscript: '',
    startListening: vi.fn(),
    stopListening: vi.fn(),
    isSupported: true,
  }),
}));

vi.mock('../services/voicePlaybackService', () => ({
  audioContextUnlock: flow.unlock,
}));

vi.mock('../utils/logger', () => ({
  logger: {
    debug: vi.fn(),
  },
}));

vi.mock('lucide-react', () => ({
  Sparkles: () => React.createElement('span', { 'data-testid': 'sparkles-icon' }, 'Sparkles'),
  Send: () => React.createElement('span', { 'data-testid': 'send-icon' }, 'Send'),
  Mic: () => React.createElement('span', { 'data-testid': 'mic-icon' }, 'Mic'),
  X: () => React.createElement('span', { 'data-testid': 'close-icon' }, 'Close'),
  Volume2: () => React.createElement('span', { 'data-testid': 'volume-on-icon' }, 'VolumeOn'),
  VolumeX: () => React.createElement('span', { 'data-testid': 'volume-off-icon' }, 'VolumeOff'),
}));

describe('HomeBotBubble', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    flow.owner = 'viewer';
    flow.scope = 'pair';
    flow.unlock.mockResolvedValue(undefined);
  });

  it('should export the component', async () => {
    const module = await import('../components/HomeBotBubble');
    expect(module.default).toBeDefined();
  });

  it('should render with greeting text', async () => {
    const HomeBotBubble = (await import('../components/HomeBotBubble')).default;

    const { container } = render(React.createElement(HomeBotBubble));

    expect(container.firstChild).not.toBeNull();
  });

  it('should render collapsed bubble by default', async () => {
    const HomeBotBubble = (await import('../components/HomeBotBubble')).default;

    const { container } = render(React.createElement(HomeBotBubble));

    expect(container.querySelector('button')).not.toBeNull();
  });

  it.each(['account', 'channel'])('does not send across a changed %s during audio preparation', async change => {
    const HomeBotBubble = (await import('../components/HomeBotBubble')).default;
    let resume!: () => void;
    const view = render(<HomeBotBubble />);
    fireEvent.click(screen.getByRole('button', { name: 'Open TRIX bot' }));
    const input = await screen.findByRole('textbox');
    flow.unlock.mockClear();
    flow.unlock.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
    fireEvent.change(input, { target: { value: 'old' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(flow.unlock).toHaveBeenCalledTimes(1);
    if (change === 'account') {
      flow.owner = 'another';
      view.rerender(<HomeBotBubble />);
      fireEvent.click(screen.getByRole('button', { name: 'Open TRIX bot' }));
      expect(await screen.findByRole('textbox')).toHaveValue('');
    } else {
      flow.scope = 'next';
    }
    await act(async () => resume());
    expect(flow.send).not.toHaveBeenCalled();
  });

  it('preserves a new draft typed before the previous message was confirmed', async () => {
    const HomeBotBubble = (await import('../components/HomeBotBubble')).default;
    let complete!: () => void;
    flow.send.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
    render(<HomeBotBubble />);
    fireEvent.click(screen.getByRole('button', { name: 'Open TRIX bot' }));
    const input = await screen.findByRole('textbox');
    fireEvent.change(input, { target: { value: 'first' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(flow.send).toHaveBeenCalledWith('first', 'text'));
    fireEvent.change(input, { target: { value: 'new' } });
    await act(async () => complete());
    expect(screen.getByRole('textbox')).toHaveValue('new');
  });

  it('should stop propagation for clicks inside the expanded bubble', async () => {
    const HomeBotBubble = (await import('../components/HomeBotBubble')).default;
    const outerClick = vi.fn();

    render(
      <div onClick={outerClick}>
        <HomeBotBubble />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open TRIX bot' }));

    const voiceToggleButton = await screen.findByRole('button', { name: 'Voice off' });
    fireEvent.click(voiceToggleButton);

    expect(outerClick).not.toHaveBeenCalled();
  });
});
