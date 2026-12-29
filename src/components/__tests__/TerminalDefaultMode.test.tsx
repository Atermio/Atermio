// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import {
  DEFAULT_LOCAL_SAVED_SESSION_ID,
  resolveDefaultLocalMode,
} from '../../utils/sessionStorage';
import type { AiConfig, SavedSession, Session } from '../../types';

const MOCK_AI_CONFIG: AiConfig = {
  enabled: false,
  apiKey: '',
  baseUrl: '',
  model: 'deepseek-flash',
};

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue({ recording: false, elapsedSecs: 0 }),
}));

vi.mock('../AgentStreamView', () => ({
  AgentStreamView: ({ isAgentActive }: { isAgentActive: boolean }) => (
    <div data-testid="mock-stream-view" data-agent-active={String(isAgentActive)} />
  ),
}));

vi.mock('../NativeTerminal', () => ({
  NativeTerminal: () => <div data-testid="mock-native-terminal" />,
}));

vi.mock('../FileManager', () => ({
  FileManager: () => null,
}));

vi.mock('../RemoteDesktopView', () => ({
  RemoteDesktopView: () => null,
}));

vi.mock('../X11ServerView', () => ({
  X11ServerView: () => null,
}));

import { TerminalView } from '../TerminalView';

describe('Local terminal defaultMode resolution & live TerminalView sync', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('resolves saved defaultMode for local sessions while keeping SSH sessions isolated', () => {
    const sessions: SavedSession[] = [
      {
        id: 'ssh-1',
        name: 'Prod SSH',
        type: 'ssh',
        host: '10.0.0.1',
        defaultMode: 'native',
        savedAt: 1,
      },
      {
        id: DEFAULT_LOCAL_SAVED_SESSION_ID,
        name: 'Local Terminal',
        type: 'local',
        defaultMode: 'shell',
        savedAt: 2,
      },
    ];
    expect(resolveDefaultLocalMode(sessions)).toBe('shell');

    // SSH defaultMode must never leak into local defaultMode when local has none set
    const sshOnly: SavedSession[] = [
      {
        id: 'ssh-1',
        name: 'Prod SSH',
        type: 'ssh',
        host: '10.0.0.1',
        defaultMode: 'native',
        savedAt: 1,
      },
      {
        id: DEFAULT_LOCAL_SAVED_SESSION_ID,
        name: 'Local Terminal',
        type: 'local',
        savedAt: 2,
      },
    ];
    expect(resolveDefaultLocalMode(sshOnly)).toBeUndefined();
  });

  it('syncs an already-open TerminalView when session.defaultMode is edited without overriding manual switches', async () => {
    const baseSession: Session = {
      id: 'local-1',
      savedId: DEFAULT_LOCAL_SAVED_SESSION_ID,
      name: 'Local Terminal',
      type: 'local',
      groupId: 'default',
      active: true,
      connectionStatus: 'connected',
      defaultMode: 'agent',
    };

    const { queryByTestId, getByLabelText, rerender } = render(
      <TerminalView session={baseSession} aiConfig={MOCK_AI_CONFIG} isActive />
    );

    // Initially mounted in Agent mode (stream view active, native not mounted yet)
    expect(queryByTestId('mock-stream-view')).not.toBeNull();
    expect(queryByTestId('mock-native-terminal')).toBeNull();

    // Editing the open session's defaultMode -> 'native' immediately switches & mounts NativeTerminal
    rerender(
      <TerminalView session={{ ...baseSession, defaultMode: 'native' }} aiConfig={MOCK_AI_CONFIG} isActive />
    );
    await waitFor(() => {
      expect(queryByTestId('mock-native-terminal')).not.toBeNull();
    });
    expect(localStorage.getItem('atermio_mode_local-1')).toBe('native');

    // Manual toolbar click back to Modern/Shell works and is not reverted on unrelated rerenders
    const modernBtn = getByLabelText(/现代终端|Modern/i);
    fireEvent.click(modernBtn);
    await waitFor(() => {
      expect(localStorage.getItem('atermio_mode_local-1')).toBe('shell');
    });

    // Unrelated prop rerender with unchanged defaultMode keeps manual 'shell' choice intact
    rerender(
      <TerminalView
        session={{ ...baseSession, defaultMode: 'native', name: 'Local Renamed' }}
        aiConfig={MOCK_AI_CONFIG}
        isActive
      />
    );
    expect(localStorage.getItem('atermio_mode_local-1')).toBe('shell');
  });
});
