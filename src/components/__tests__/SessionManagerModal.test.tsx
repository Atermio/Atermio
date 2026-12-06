// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SessionManagerModal } from '../SessionManagerModal';
import { setLanguage, t } from '../../utils/i18n';
import type { SavedSession, SessionGroup } from '../../types';

const groups: SessionGroup[] = [
  { id: 'default', name: 'Default Group', isDefault: true, collapsed: false },
  { id: 'net', name: 'Network Switches', isDefault: false, collapsed: false },
];

const savedSessions: SavedSession[] = [
  {
    id: 'saved-1',
    name: 'App Server Alpha',
    type: 'ssh',
    groupId: 'default',
    host: '10.0.2.200',
    port: 22,
    user: 'ops',
    savedAt: 1700000001000,
  },
  {
    id: 'saved-2',
    name: 'Core Switch H3C',
    type: 'telnet',
    groupId: 'net',
    host: '10.0.0.27',
    port: 23,
    user: 'admin',
    savedAt: 1700000002000,
  },
];

describe('SessionManagerModal', () => {
  beforeEach(() => {
    localStorage.clear();
    setLanguage('en-US');
  });

  afterEach(() => {
    cleanup();
  });

  it('lists saved sessions, filters by search query, and opens selected session', () => {
    const onOpenSavedSession = vi.fn();
    const onClose = vi.fn();

    render(
      <SessionManagerModal
        isOpen={true}
        onClose={onClose}
        activeSessions={[]}
        activeSessionId=""
        groups={groups}
        savedSessions={savedSessions}
        onSelectActiveSession={vi.fn()}
        onOpenSavedSession={onOpenSavedSession}
        onNewSessionInGroup={vi.fn()}
        onEditSavedSession={vi.fn()}
        onDeleteSavedSession={vi.fn()}
        onAddGroup={vi.fn()}
        onRenameGroup={vi.fn()}
        onDeleteGroup={vi.fn()}
      />
    );

    expect(screen.getByText('App Server Alpha')).toBeTruthy();
    expect(screen.getByText('Core Switch H3C')).toBeTruthy();

    const searchInput = screen.getByPlaceholderText(t('session_manager_search_placeholder'));
    fireEvent.change(searchInput, { target: { value: '10.0.0.27' } });

    expect(screen.queryByText('App Server Alpha')).toBeNull();
    expect(screen.getByText('Core Switch H3C')).toBeTruthy();

    fireEvent.doubleClick(screen.getByText('Core Switch H3C'));
    expect(onOpenSavedSession).toHaveBeenCalledWith(savedSessions[1]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('supports protocol filtering and batch deletion confirmation', () => {
    const onBatchDelete = vi.fn();

    render(
      <SessionManagerModal
        isOpen={true}
        onClose={vi.fn()}
        activeSessions={[]}
        activeSessionId=""
        groups={groups}
        savedSessions={savedSessions}
        onSelectActiveSession={vi.fn()}
        onOpenSavedSession={vi.fn()}
        onNewSessionInGroup={vi.fn()}
        onEditSavedSession={vi.fn()}
        onDeleteSavedSession={vi.fn()}
        onBatchDeleteSavedSessions={onBatchDelete}
        onAddGroup={vi.fn()}
        onRenameGroup={vi.fn()}
        onDeleteGroup={vi.fn()}
      />
    );

    // Filter to the Network Switches group via sidebar button
    fireEvent.click(screen.getAllByText('Network Switches')[0]);
    expect(screen.queryByText('App Server Alpha')).toBeNull();
    expect(screen.getByText('Core Switch H3C')).toBeTruthy();

    // Select all filtered rows and confirm batch delete
    fireEvent.click(screen.getByTitle(t('session_manager_select_all')));

    const deleteBtn = screen.getByText(t('session_manager_batch_delete'));
    fireEvent.click(deleteBtn);
    const confirmBtn = screen.getByText(t('session_manager_confirm_delete'));
    fireEvent.click(confirmBtn);

    expect(onBatchDelete).toHaveBeenCalledWith(['saved-2']);
  });

  it('triggers batch move to another group for selected sessions', () => {
    const onBatchMove = vi.fn();

    render(
      <SessionManagerModal
        isOpen={true}
        onClose={vi.fn()}
        activeSessions={[]}
        activeSessionId=""
        groups={groups}
        savedSessions={savedSessions}
        onSelectActiveSession={vi.fn()}
        onOpenSavedSession={vi.fn()}
        onNewSessionInGroup={vi.fn()}
        onEditSavedSession={vi.fn()}
        onDeleteSavedSession={vi.fn()}
        onBatchMoveSessionsToGroup={onBatchMove}
        onAddGroup={vi.fn()}
        onRenameGroup={vi.fn()}
        onDeleteGroup={vi.fn()}
      />
    );

    fireEvent.click(screen.getByTitle(t('session_manager_select_all')));
    const moveSelect = screen.getByDisplayValue(`${t('session_manager_batch_move')}...`);
    fireEvent.change(moveSelect, { target: { value: 'net' } });

    expect(onBatchMove).toHaveBeenCalledWith(['saved-1', 'saved-2'], 'net');
  });
});
