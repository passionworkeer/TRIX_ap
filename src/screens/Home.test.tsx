/**
 * Unit tests for Home screen
 *
 * Minimal tests to verify the Home screen renders without crashing.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n';
import Home from './Home';

// Mock react-router-dom before component import
const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

const channel = vi.hoisted(() => ({
  paired: false, scope: 'pair', send: vi.fn(), success: vi.fn(), warning: vi.fn(),
}));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'viewer' } }) }));
vi.mock('../features/chat/utils/nativeDraftKey', () => ({
  nativeDraftKey: () => channel.paired ? channel.scope : null,
}));

// Mock ClawbotChannelContext
vi.mock('../contexts/ClawbotChannelContext', () => ({
  useClawbotChannel: () => ({
    isConnected: channel.paired,
    isPaired: channel.paired,
    isReady: false,
    botState: 'idle',
    messages: [],
    sendMessage: channel.send,
    pairWithCode: vi.fn(),
    pairWithQR: vi.fn(),
    unpair: vi.fn(),
    uploadAttachment: vi.fn(),
    status: 'disconnected',
    botOnline: false,
    lastError: null,
  }),
}));

vi.mock('../hooks/useNotification', () => ({
  useNotification: () => ({
    showWarning: channel.warning,
    showSuccess: channel.success,
    showError: vi.fn(),
  }),
}));

vi.mock('../utils/logger', () => ({
  logger: {
    ui: { debug: vi.fn(), error: vi.fn(), info: vi.fn() },
    pairing: { debug: vi.fn(), error: vi.fn() },
  },
}));

vi.mock('../components/MailPanel', () => ({
  default: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="mail-panel">MailPanel</div> : null,
}));
vi.mock('../components/NotificationPanel', () => ({
  default: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="notification-panel">NotificationPanel</div> : null,
}));
vi.mock('../components/StudyRoom', () => ({
  default: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="study-room">StudyRoom</div> : null,
}));
vi.mock('../components/HomeBotBubble', () => ({
  default: () => <div data-testid="home-bot-bubble">HomeBotBubble</div>,
}));
vi.mock('../components/WorkbenchModal', () => ({
  default: ({ isOpen, onCardClick }: { isOpen: boolean; onCardClick: (id: string) => void }) =>
    isOpen ? (
      <div data-testid="workbench-modal">
        <button data-testid="workbench-snapshot" onClick={() => onCardClick('snapshot')}>Snapshot</button>
        <button data-testid="workbench-location" onClick={() => onCardClick('location')}>Location</button>
        <button data-testid="workbench-schedule" onClick={() => onCardClick('schedule')}>Schedule</button>
        <button data-testid="workbench-todo" onClick={() => onCardClick('todo')}>Todo</button>
      </div>
    ) : null,
}));

vi.mock('../features/todo', () => ({
  TodoList: () => <div data-testid="todo-list">TodoList</div>,
  TodoProvider: ({ children }: { children: React.ReactNode }) => <div data-testid="todo-provider">{children}</div>,
}));
vi.mock('../features/schedule', () => ({
  ScheduleList: () => <div data-testid="schedule-list">ScheduleList</div>,
  ScheduleProvider: ({ children }: { children: React.ReactNode }) => <div data-testid="schedule-provider">{children}</div>,
}));
vi.mock('../features/location', () => ({
  LocationPicker: ({ isOpen, onClose, onLocationSelected }: {
    isOpen: boolean; onClose: () => void;
    onLocationSelected: (selection: { name: string; latitude: number; longitude: number }) => void;
  }) =>
    isOpen ? (
      <div data-testid="location-picker">
        <button onClick={() => onLocationSelected({ name: 'fixture', latitude: 0, longitude: 0 })}>select</button>
        <button data-testid="location-close" onClick={onClose}>Close</button>
      </div>
    ) : null,
}));

const TestWrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <MemoryRouter>
    <I18nextProvider i18n={i18n}>
      {children}
    </I18nextProvider>
  </MemoryRouter>
);

describe('Home', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    channel.paired = false;
    channel.scope = 'pair';
  });

  it('renders without crashing', async () => {
    render(
      <TestWrapper>
        <Home />
      </TestWrapper>
    );

    await waitFor(() => {
      expect(screen.getByTestId('home-bot-bubble')).toBeInTheDocument();
    });
  });

  it('renders workbench modal when isUIVisible is true', async () => {
    render(
      <TestWrapper>
        <Home isUIVisible={true} />
      </TestWrapper>
    );

    await waitFor(() => {
      expect(screen.getByTestId('workbench-modal')).toBeInTheDocument();
    });
  });

  it('navigates to pairing when snapshot clicked without pairing', async () => {
    render(
      <TestWrapper>
        <Home isUIVisible={true} />
      </TestWrapper>
    );

    await waitFor(() => {
      expect(screen.getByTestId('workbench-modal')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('workbench-snapshot'));

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalled();
    });
  });

  it('only confirms location delivery after a successful send and keeps the picker open on failure', async () => {
    channel.paired = true;
    let fail!: () => void;
    channel.send.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error('offline')); }));
    render(<TestWrapper><Home isUIVisible /></TestWrapper>);
    fireEvent.click(await screen.findByTestId('workbench-location'));
    fireEvent.click(await screen.findByText('select'));
    fireEvent.click(screen.getByText('select'));
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(channel.success).not.toHaveBeenCalled();
    await act(async () => fail());
    expect(channel.warning).toHaveBeenCalledWith(expect.stringContaining('失败'));
    expect(channel.success).not.toHaveBeenCalled();
    expect(screen.getByTestId('location-picker')).toBeInTheDocument();
    fireEvent.click(screen.getByText('select'));
    await waitFor(() => expect(channel.success).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('location-picker')).toBeNull();
  });

  it('discards a late location selection after the pairing changed', async () => {
    channel.paired = true;
    render(<TestWrapper><Home isUIVisible /></TestWrapper>);
    fireEvent.click(await screen.findByTestId('workbench-location'));
    const selection = await screen.findByText('select');
    channel.scope = 'next';
    fireEvent.click(selection);
    expect(channel.send).not.toHaveBeenCalled();
  });

  it('opens location picker when location card clicked', async () => {
    render(
      <TestWrapper>
        <Home isUIVisible={true} />
      </TestWrapper>
    );

    await waitFor(() => {
      expect(screen.getByTestId('workbench-modal')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('workbench-location'));

    await waitFor(() => {
      expect(screen.getByTestId('location-picker')).toBeInTheDocument();
    });
  });
});
