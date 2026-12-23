// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StructuredOutputCard } from '../StructuredOutputCard';
import { parseStructuredCommandOutput } from '../../utils/structuredOutput';
import { setLanguage } from '../../utils/i18n';

describe('StructuredOutputCard component interactions', () => {
  const writeTextMock = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    setLanguage('en-US');
    writeTextMock.mockClear();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('filters by search & alerts, sorts human byte sizes on column click, copies CSV, and switches to raw view', () => {
    const raw = [
      'IMAGE               ID             DISK USAGE   CONTENT SIZE   EXTRA',
      'mysql:8.0           7dcddc01f13b   1.1GB        249MB          U',
      '<none>:<none>       9f8e7d6c5b4a   21.8kB       9.49kB',
      'nginx:alpine        7fc0fb4af7bf   102MB        29.7MB',
      'alpine:latest       f59abe4656b9   12.7MB       3.94MB         U',
    ].join('\n');
    const parsed = parseStructuredCommandOutput('docker images', raw)!;
    const onSwitchToRaw = vi.fn();
    const onRunCommand = vi.fn();

    render(
      <StructuredOutputCard
        data={parsed}
        command="docker images"
        executionTimeMs={42}
        onSwitchToRaw={onSwitchToRaw}
        onRunCommand={onRunCommand}
      />
    );

    // Renders all 4 rows initially
    expect(screen.getByText('mysql:8.0')).toBeTruthy();
    expect(screen.getByText('<none>:<none>')).toBeTruthy();
    expect(screen.getByText('nginx:alpine')).toBeTruthy();
    expect(screen.getByText('alpine:latest')).toBeTruthy();

    // Sort by DISK USAGE ascending -> 21.8kB < 12.7MB < 102MB < 1.1GB
    fireEvent.click(screen.getByText('DISK USAGE'));
    const bodyRows = Array.from(document.querySelectorAll('tbody tr')).map(
      (tr) => tr.textContent || ''
    );
    expect(bodyRows[0]).toContain('<none>:<none>');
    expect(bodyRows[1]).toContain('alpine:latest');
    expect(bodyRows[2]).toContain('nginx:alpine');
    expect(bodyRows[3]).toContain('mysql:8.0');

    // Toggle Alerts filter -> shows only dangling <none>:<none> image
    const alertsBtn = screen.getByRole('button', { name: /Alerts/i });
    fireEvent.click(alertsBtn);
    expect(screen.getByText('<none>:<none>')).toBeTruthy();
    expect(screen.queryByText('mysql:8.0')).toBeNull();

    // Switch back to All and filter by search input
    fireEvent.click(screen.getByRole('button', { name: /^All$/i }));
    const searchInput = screen.getByPlaceholderText(/Filter/i);
    fireEvent.change(searchInput, { target: { value: 'nginx' } });
    expect(screen.getByText('nginx:alpine')).toBeTruthy();
    expect(screen.queryByText('mysql:8.0')).toBeNull();

    // Click CSV button copies valid RFC-4180 CSV of visible rows
    const csvBtn = screen.getByRole('button', { name: /^CSV$/i });
    fireEvent.click(csvBtn);
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    const copiedCsv = writeTextMock.mock.calls[0][0] as string;
    expect(copiedCsv).toContain('IMAGE,ID,DISK USAGE,CONTENT SIZE,EXTRA');
    expect(copiedCsv).toContain('nginx:alpine,7fc0fb4af7bf,102MB,29.7MB');

    // Click Raw Text button calls onSwitchToRaw
    const rawBtn = screen.getByRole('button', { name: /Raw/i });
    fireEvent.click(rawBtn);
    expect(onSwitchToRaw).toHaveBeenCalledTimes(1);
  });
});
