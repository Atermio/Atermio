// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SessionLogsModal } from '../SessionLogsModal';
import { setLanguage, t } from '../../utils/i18n';
import type { Session } from '../../types';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const demoSession: Session = {
  id: 'ssh-prod-1',
  name: 'Prod API Node',
  type: 'ssh',
  host: '10.0.2.200',
  port: 22,
  user: 'ops',
  active: true,
};

describe('SessionLogsModal', () => {
  beforeEach(() => {
    localStorage.clear();
    setLanguage('en-US');
    invokeMock.mockReset();
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'list_session_logs' || cmd === 'list_all_session_logs') {
        return Promise.resolve([
          {
            name: 'ssh_10_0_2_200_2026-12-06.log',
            path: 'C:/Atermio/logs/ssh_10_0_2_200_2026-12-06.log',
            size: 2048,
            modified: 1796550000,
          },
          {
            name: 'local_powershell_2026-12-05.log',
            path: 'C:/Atermio/logs/local_powershell_2026-12-05.log',
            size: 512,
            modified: 1796460000,
          },
        ]);
      }
      if (cmd === 'read_session_log_content') {
        if (String(args?.path).includes('local_powershell')) {
          return Promise.resolve('[10:00:01] PS> Get-Date\nSunday, December 6, 2026');
        }
        return Promise.resolve('[09:12:34] $ uname -s\nLinux prod-api-01');
      }
      if (cmd === 'list_recordings') {
        return Promise.resolve([]);
      }
      if (cmd === 'get_default_log_dir') {
        return Promise.resolve('C:/Atermio/logs');
      }
      return Promise.resolve(null);
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('loads session logs on open, auto-selects first log, and switches content on click', async () => {
    render(<SessionLogsModal session={demoSession} isOpen={true} onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getAllByText('ssh_10_0_2_200_2026-12-06.log').length).toBeGreaterThan(0);
    });
    await waitFor(() => {
      expect(screen.getByText(/Linux prod-api-01/)).toBeTruthy();
    });

    fireEvent.click(screen.getAllByText('local_powershell_2026-12-05.log')[0]);
    await waitFor(() => {
      expect(screen.getByText(/Get-Date/)).toBeTruthy();
    });
  });

  it('filters log filenames by search input', async () => {
    render(<SessionLogsModal session={demoSession} isOpen={true} onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getAllByText('ssh_10_0_2_200_2026-12-06.log').length).toBeGreaterThan(0);
      expect(screen.getAllByText('local_powershell_2026-12-05.log').length).toBeGreaterThan(0);
    });

    const searchInput = screen.getByPlaceholderText(t('search_log_placeholder'));
    fireEvent.change(searchInput, { target: { value: 'powershell' } });

    expect(screen.getAllByText('local_powershell_2026-12-05.log').length).toBeGreaterThan(0);
    // In the filtered log list, the non-matching log button is removed (header still displays currently selected log)
    expect(screen.queryAllByText('ssh_10_0_2_200_2026-12-06.log').length).toBeLessThan(2);
  });

  it('renders cleanly when no logs exist yet', async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'list_session_logs' || cmd === 'list_all_session_logs' || cmd === 'list_recordings') {
        return Promise.resolve([]);
      }
      if (cmd === 'get_default_log_dir') {
        return Promise.resolve('C:/Atermio/logs');
      }
      return Promise.resolve(null);
    });

    render(<SessionLogsModal session={demoSession} isOpen={true} onClose={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText(t('session_logs_title'))).toBeTruthy();
    });
    expect(screen.queryByText('ssh_10_0_2_200_2026-12-06.log')).toBeNull();
  });

  it('renders AI review Markdown tables in Markdown mode and switches cleanly to Raw Log mode', async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'list_session_logs' || cmd === 'list_all_session_logs') {
        return Promise.resolve([
          {
            name: 'ssh_ai_review.log',
            path: 'C:/Atermio/logs/ssh_ai_review.log',
            size: 1024,
            modified: 1796550000,
          },
        ]);
      }
      if (cmd === 'read_session_log_content') {
        return Promise.resolve(
          [
            '[09:12:34] [AI REVIEW] (GOAL MET | Step 1/30)',
            'Summary: Disk usage is healthy.',
            'Details Table:',
            '| Mount | Usage |',
            '| --- | --- |',
            '| / | 24% |',
          ].join('\n')
        );
      }
      if (cmd === 'list_recordings') return Promise.resolve([]);
      if (cmd === 'get_default_log_dir') return Promise.resolve('C:/Atermio/logs');
      return Promise.resolve(null);
    });

    render(<SessionLogsModal session={demoSession} isOpen={true} onClose={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole('table')).toBeTruthy();
      expect(screen.getByText(/Disk usage is healthy\./)).toBeTruthy();
    });

    fireEvent.click(screen.getByText(t('log_view_raw')));
    await waitFor(() => {
      expect(screen.queryByRole('table')).toBeNull();
      expect(screen.getByText(/Details Table:/)).toBeTruthy();
    });
  });

  it('renders MySQL ASCII box tables inside command log blocks as Markdown tables', async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'list_session_logs' || cmd === 'list_all_session_logs') {
        return Promise.resolve([
          {
            name: 'mysql_query.log',
            path: 'C:/Atermio/logs/mysql_query.log',
            size: 1024,
            modified: 1796550000,
          },
        ]);
      }
      if (cmd === 'read_session_log_content') {
        return Promise.resolve(
          [
            '[14:53:52] mysql> SELECT id, name FROM users;',
            '+----+-------+',
            '| id | name  |',
            '+----+-------+',
            '|  1 | alice |',
            '+----+-------+',
            '1 row in set (0.00 sec)',
          ].join('\n')
        );
      }
      if (cmd === 'list_recordings') return Promise.resolve([]);
      if (cmd === 'get_default_log_dir') return Promise.resolve('C:/Atermio/logs');
      return Promise.resolve(null);
    });

    const { container } = render(
      <SessionLogsModal session={demoSession} isOpen={true} onClose={vi.fn()} />
    );
    await waitFor(() => {
      expect(screen.getByRole('table')).toBeTruthy();
      expect(screen.getByText('alice')).toBeTruthy();
      expect(container.textContent).toContain('1 row in set (0.00 sec)');
    });
  });

  it('renders 1-column MySQL box tables (SHOW DATABASES) and tilde-fenced code blocks cleanly', async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'list_session_logs' || cmd === 'list_all_session_logs') {
        return Promise.resolve([
          {
            name: 'mysql_show_dbs.log',
            path: 'C:/Atermio/logs/mysql_show_dbs.log',
            size: 512,
            modified: 1796550000,
          },
        ]);
      }
      if (cmd === 'read_session_log_content') {
        return Promise.resolve(
          [
            '[下午2:55:00] mysql> SHOW DATABASES;',
            '+----------+',
            '| Database |',
            '+----------+',
            '| aitest   |',
            '+----------+',
            '1 row in set (0.00 sec)',
            '',
            '[下午2:55:10] $ cat snippet.md',
            '```bash',
            'echo hello',
            '```',
          ].join('\n')
        );
      }
      if (cmd === 'list_recordings') return Promise.resolve([]);
      if (cmd === 'get_default_log_dir') return Promise.resolve('C:/Atermio/logs');
      return Promise.resolve(null);
    });

    const { container } = render(
      <SessionLogsModal session={demoSession} isOpen={true} onClose={vi.fn()} />
    );
    await waitFor(() => {
      expect(screen.getByRole('table')).toBeTruthy();
      expect(screen.getByText('aitest')).toBeTruthy();
      expect(container.textContent).toContain('echo hello');
      expect(container.textContent).not.toContain('~~~~');
    });
  });
});
