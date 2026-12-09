// @vitest-environment happy-dom
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  FtpSettingsModal,
  SftpSettingsModal,
  type SftpDraftConfig,
} from '../fileManager/FileManagerProtocolModals';
import { setLanguage } from '../../utils/i18n';
import type { FtpConfig } from '../../types/fileManager';

const FtpHarness: React.FC<{
  onConnect: (cfg: FtpConfig) => void;
  onSwitchProtocol?: (p: 'sftp' | 'ftp') => void;
  onClose?: () => void;
}> = ({ onConnect, onSwitchProtocol, onClose = vi.fn() }) => {
  const [cfg, setCfg] = useState<FtpConfig>({
    host: '10.0.0.27',
    port: 21,
    user: 'admin',
    password: 'secret',
  });
  const [portInput, setPortInput] = useState('21');
  return (
    <FtpSettingsModal
      ftpConfig={cfg}
      ftpPortInput={portInput}
      onChangeFtpConfig={setCfg}
      onChangeFtpPortInput={setPortInput}
      onSwitchProtocol={onSwitchProtocol}
      onClose={onClose}
      onConnect={onConnect}
    />
  );
};

const SftpHarness: React.FC<{
  onConnect: (cfg: { host: string; port: number; user: string; password: string; keyPath: string }) => void;
  onSwitchProtocol?: (p: 'sftp' | 'ftp') => void;
  onReset?: () => void;
}> = ({ onConnect, onSwitchProtocol, onReset = vi.fn() }) => {
  const [draft, setDraft] = useState<SftpDraftConfig>({
    host: '10.0.2.200',
    port: '22',
    user: 'root',
    password: 'pw',
    keyPath: '',
  });
  return (
    <SftpSettingsModal
      sftpDraft={draft}
      canResetToSessionDefaults
      onChangeSftpDraft={setDraft}
      onResetToDefaults={onReset}
      onSwitchProtocol={onSwitchProtocol}
      onClose={vi.fn()}
      onConnect={onConnect}
    />
  );
};

describe('FileManagerProtocolModals (FTP / SFTP connection settings)', () => {
  afterEach(() => {
    cleanup();
    setLanguage('zh-CN');
  });

  it('toggles password visibility, switches protocol tabs, and submits parsed FTP port', () => {
    setLanguage('en-US');
    const onConnect = vi.fn();
    const onSwitchProtocol = vi.fn();
    const onClose = vi.fn();

    render(
      <FtpHarness
        onConnect={onConnect}
        onSwitchProtocol={onSwitchProtocol}
        onClose={onClose}
      />
    );

    expect(screen.getByText('FTP Connection Settings')).toBeTruthy();
    expect(
      screen.getByText(/FTP transmits credentials and files in plaintext/i)
    ).toBeTruthy();

    // Toggle password reveal button
    const pwdInput = document.querySelector('input[type="password"]') as HTMLInputElement;
    expect(pwdInput).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(pwdInput.type).toBe('text');

    // Switch protocol tab to SFTP
    fireEvent.click(screen.getByRole('button', { name: 'SFTP (SSH)' }));
    expect(onSwitchProtocol).toHaveBeenCalledWith('sftp');

    // Update port and submit
    const portInput = screen.getByPlaceholderText('21');
    fireEvent.change(portInput, { target: { value: '2121' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect FTP' }));
    expect(onConnect).toHaveBeenCalledWith({
      host: '10.0.0.27',
      port: 2121,
      user: 'admin',
      password: 'secret',
    });

    // Escape closes modal cleanly
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders localized zh-CN SFTP modal, allows reset to defaults, and submits overrides', () => {
    setLanguage('zh-CN');
    const onConnect = vi.fn();
    const onSwitchProtocol = vi.fn();
    const onReset = vi.fn();

    render(
      <SftpHarness
        onConnect={onConnect}
        onSwitchProtocol={onSwitchProtocol}
        onReset={onReset}
      />
    );

    expect(screen.getByText('SFTP 连接设置')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复会话默认' }));
    expect(onReset).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'FTP' }));
    expect(onSwitchProtocol).toHaveBeenCalledWith('ftp');

    fireEvent.click(screen.getByRole('button', { name: '连接 SFTP' }));
    expect(onConnect).toHaveBeenCalledWith({
      host: '10.0.2.200',
      port: 22,
      user: 'root',
      password: 'pw',
      keyPath: '',
    });
  });
});
