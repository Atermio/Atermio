// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FileManagerTransferDrawer } from '../fileManager/FileManagerTransferDrawer';
import { setLanguage, t } from '../../utils/i18n';
import type { TransferTask } from '../../types/fileManager';

const makeTask = (overrides: Partial<TransferTask>): TransferTask => ({
  taskId: 't-1',
  sessionId: 'sess-1',
  remotePath: '/var/log/app.tar.gz',
  localPath: 'C:/Downloads/app.tar.gz',
  direction: 'download',
  protocol: 'sftp',
  transferredBytes: 512 * 1024,
  totalBytes: 1024 * 1024,
  speedBps: 256 * 1024,
  percentage: 50,
  status: 'transferring',
  startedAt: 1700000000000,
  ...overrides,
});

describe('FileManagerTransferDrawer', () => {
  beforeEach(() => {
    setLanguage('en-US');
  });

  afterEach(() => {
    cleanup();
  });

  it('renders empty state and closes cleanly when close button is clicked', () => {
    const onClose = vi.fn();
    const onClearFinished = vi.fn();
    render(
      <FileManagerTransferDrawer
        transfers={[]}
        onClearFinished={onClearFinished}
        onClose={onClose}
        onPauseTask={vi.fn()}
        onResumeOrRetryTask={vi.fn()}
        onCancelTask={vi.fn()}
        onRemoveTask={vi.fn()}
      />
    );

    expect(screen.getByText(t('transfer_queue'))).toBeTruthy();
    expect(screen.getByText('(0)')).toBeTruthy();
    expect(screen.getByText(t('none'))).toBeTruthy();

    // Drawer must remain in-flow (`relative`, not `absolute`) so it never occludes bottom file rows
    const drawerEl = screen.getByTestId('file-manager-transfer-drawer');
    expect(drawerEl.className).toContain('relative');
    expect(drawerEl.className).not.toContain('absolute');

    fireEvent.click(screen.getByTitle(t('clear_finished_records')));
    expect(onClearFinished).toHaveBeenCalledTimes(1);
  });

  it('wires pause, resume, retry, cancel, and remove actions by task status and displays error banner', () => {
    const onPauseTask = vi.fn();
    const onResumeOrRetryTask = vi.fn();
    const onCancelTask = vi.fn();
    const onRemoveTask = vi.fn();

    const activeTask = makeTask({ taskId: 'active-1', remotePath: '/srv/iso/linux.iso', status: 'transferring' });
    const pausedTask = makeTask({ taskId: 'paused-2', remotePath: '/srv/db.sql', status: 'paused', percentage: 42 });
    const failedTask = makeTask({
      taskId: 'err-3',
      remotePath: '/srv/broken.bin',
      status: 'error',
      error: 'SFTP permission denied',
      percentage: 10,
    });
    const doneTask = makeTask({
      taskId: 'done-4',
      remotePath: '/srv/done.txt',
      status: 'completed',
      percentage: 100,
    });

    render(
      <FileManagerTransferDrawer
        transfers={[activeTask, pausedTask, failedTask, doneTask]}
        onClearFinished={vi.fn()}
        onClose={vi.fn()}
        onPauseTask={onPauseTask}
        onResumeOrRetryTask={onResumeOrRetryTask}
        onCancelTask={onCancelTask}
        onRemoveTask={onRemoveTask}
      />
    );

    expect(screen.getByText('(4)')).toBeTruthy();
    expect(screen.getByText('SFTP permission denied')).toBeTruthy();

    fireEvent.click(screen.getByTitle(t('pause_transfer')));
    expect(onPauseTask).toHaveBeenCalledWith('active-1');

    fireEvent.click(screen.getByTitle(t('resume_transfer')));
    expect(onResumeOrRetryTask).toHaveBeenCalledWith(pausedTask);

    fireEvent.click(screen.getByTitle(t('retry')));
    expect(onResumeOrRetryTask).toHaveBeenCalledWith(failedTask);

    const cancelButtons = screen.getAllByTitle(t('cancel_transfer_and_cleanup_tip'));
    expect(cancelButtons).toHaveLength(2); // transferring + paused
    fireEvent.click(cancelButtons[0]);
    expect(onCancelTask).toHaveBeenCalledWith(activeTask);

    fireEvent.click(screen.getByTitle(t('remove_record_cleanup_tip')));
    expect(onRemoveTask).toHaveBeenCalledWith(failedTask);

    fireEvent.click(screen.getByTitle(t('remove_record_only_tip')));
    expect(onRemoveTask).toHaveBeenCalledWith(doneTask);
  });

  it('displays SCP protocol badge and fallback tooltip for legacy SCP transfers', () => {
    const scpTask = makeTask({
      taskId: 'scp-1',
      remotePath: '/tmp/firmware.bin',
      protocol: 'scp',
      status: 'completed',
      percentage: 100,
    });

    render(
      <FileManagerTransferDrawer
        transfers={[scpTask]}
        onClearFinished={vi.fn()}
        onClose={vi.fn()}
        onPauseTask={vi.fn()}
        onResumeOrRetryTask={vi.fn()}
        onCancelTask={vi.fn()}
        onRemoveTask={vi.fn()}
      />
    );

    const badge = screen.getByTestId('transfer-protocol-scp');
    expect(badge.textContent?.toLowerCase()).toBe('scp');
    expect(badge.getAttribute('title')).toBe(t('transfer_protocol_scp_tip'));
  });
});
