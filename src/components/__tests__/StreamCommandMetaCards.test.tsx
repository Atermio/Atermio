// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StreamCommandPostFixCards } from '../StreamCommandMetaCards';
import { setLanguage } from '../../utils/i18n';

describe('StreamCommandPostFixCards AI assist button layout', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('keeps the Ask AI button single-line (whitespace-nowrap shrink-0) even on long multiline commands', () => {
    const onAskAiPrompt = vi.fn();
    const multilineCmd = [
      'cat <<EOF > /etc/nginx/conf.d/app.conf',
      'server { listen 80; server_name example.internal; location / { proxy_pass http://127.0.0.1:8080; } }',
      'EOF',
      'nginx -t && systemctl reload nginx',
    ].join('\n');

    render(
      <StreamCommandPostFixCards
        command={multilineCmd}
        output="nginx: [emerg] unknown directive"
        status="error"
        exitCode={1}
        isAgentActive={true}
        isReplIdle={true}
        isExecuting={false}
        aiEnabled={true}
        isCommandNotFound={false}
        formatFixReason={() => ''}
        onRunQuickFix={vi.fn()}
        onFillQuickFix={vi.fn()}
        onAskAiPrompt={onAskAiPrompt}
      />
    );

    const btn = screen.getByRole('button');
    expect(btn.className).toContain('whitespace-nowrap');
    expect(btn.className).toContain('shrink-0');

    // Clicking still forwards the full untruncated multiline command to AI diagnosis
    fireEvent.click(btn);
    expect(onAskAiPrompt).toHaveBeenCalledTimes(1);
    expect(onAskAiPrompt.mock.calls[0][0]).toContain('nginx -t && systemctl reload nginx');
  });
});
