// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TerminalFlowBlock } from '../TerminalFlowBlock';
import { setLanguage } from '../../utils/i18n';

describe('TerminalFlowBlock DOM interactions', () => {
  beforeEach(() => {
    localStorage.clear();
    setLanguage('en-US');
  });

  afterEach(() => {
    cleanup();
  });

  it('renders colorized output for df -h, toggles Raw <-> Smart Structured Card with persisted preference, and invokes AI Analyze by blockId', () => {
    const onAnalyzeBlockById = vi.fn();
    const dfOutput = [
      'Filesystem      Size  Used Avail Use% Mounted on',
      '/dev/sda1        50G   46G  4.0G  92% /',
      '/dev/sdb1       200G   20G  180G  10% /data',
    ].join('\n');

    render(
      <TerminalFlowBlock
        blockId="blk-df-1"
        command="df -h"
        output={dfOutput}
        status="success"
        executionTimeMs={18}
        onAnalyzeBlockById={onAnalyzeBlockById}
      />
    );

    // Colorized raw rows and non-copyable CSS pseudo-element execution time badge are rendered
    expect(screen.getByText('/dev/sda1')).toBeTruthy();
    expect(screen.getByText('/dev/sdb1')).toBeTruthy();
    expect(screen.getByLabelText('18ms')).toBeTruthy();
    expect(screen.queryByText('18ms')).toBeNull();

    // Clicking AI Analyze in toolbar invokes parent callback with stable blockId
    const rawAiBtn = screen.getByTitle(/AI Analyze/i);
    fireEvent.click(rawAiBtn);
    expect(onAnalyzeBlockById).toHaveBeenCalledWith('blk-df-1');

    // Toggle into Smart Structured Card view via the inline hint bar and verify table + preference persistence
    const hintBar = screen.getByTestId('structured-card-hint-bar');
    expect(hintBar.textContent).toContain('Disk Usage');
    expect(hintBar.textContent).toContain('2 rows');
    expect(hintBar.textContent).toContain('1 alerts');
    const switchHintBtn = screen.getByRole('button', { name: /Switch to Smart Table/i });
    fireEvent.click(switchHintBtn);
    expect(screen.getByRole('button', { name: /Raw/i })).toBeTruthy();
    expect(screen.queryByTestId('structured-card-hint-bar')).toBeNull();
    expect(localStorage.getItem('atermio_structured_card_prefs')).toContain('"df":"card"');

    // Toggle back to Raw view
    fireEvent.click(screen.getByRole('button', { name: /Raw/i }));
    expect(screen.getByLabelText('18ms')).toBeTruthy();
    expect(screen.queryByText('18ms')).toBeNull();
    expect(screen.getByTestId('structured-card-hint-bar')).toBeTruthy();
    expect(localStorage.getItem('atermio_structured_card_prefs')).toContain('"df":"raw"');
  });

  it('dismisses the Smart Table hint bar across sibling blocks of the same kind while keeping hover toggle', () => {
    const dfOutput = [
      'Filesystem      Size  Used Avail Use% Mounted on',
      '/dev/sda1        50G   10G   40G  20% /',
    ].join('\n');

    render(
      <>
        <TerminalFlowBlock blockId="blk-df-a" command="df -h" output={dfOutput} status="success" />
        <TerminalFlowBlock blockId="blk-df-b" command="df -h" output={dfOutput} status="success" />
      </>
    );

    expect(screen.getAllByTestId('structured-card-hint-bar')).toHaveLength(2);

    const dismissBtns = screen.getAllByRole('button', { name: /Don't show hint/i });
    fireEvent.click(dismissBtns[0]);

    expect(screen.queryByTestId('structured-card-hint-bar')).toBeNull();
    expect(localStorage.getItem('atermio_structured_card_hint_dismissed')).toContain('"df":true');
    // Hover toolbar toggle button remains accessible even after dismissing the hint bar
    expect(screen.getAllByTitle(/Smart Card/i)).toHaveLength(2);
  });

  it('does not show the Smart Table hint bar while command is still running or during search highlighting', () => {
    const dfOutput = [
      'Filesystem      Size  Used Avail Use% Mounted on',
      '/dev/sda1        50G   10G   40G  20% /',
    ].join('\n');

    const { rerender } = render(
      <TerminalFlowBlock blockId="blk-df-run" command="df -h" output={dfOutput} status="running" />
    );
    expect(screen.queryByTestId('structured-card-hint-bar')).toBeNull();

    rerender(
      <TerminalFlowBlock
        blockId="blk-df-run"
        command="df -h"
        output={dfOutput}
        status="success"
        searchQuery="/dev/sda1"
      />
    );
    expect(screen.queryByTestId('structured-card-hint-bar')).toBeNull();
  });

  it('collapses and expands block output cleanly via blockId callback', () => {
    const onToggleCollapseById = vi.fn();
    render(
      <TerminalFlowBlock
        blockId="blk-log-2"
        command="echo hello"
        output={'hello line 1\nhello line 2'}
        status="success"
        isCollapsed={false}
        onToggleCollapseById={onToggleCollapseById}
      />
    );

    expect(screen.getByText(/hello line 1/)).toBeTruthy();
    const collapseBtn = screen.getByTitle(/Collapse output/i);
    fireEvent.click(collapseBtn);
    expect(onToggleCollapseById).toHaveBeenCalledWith('blk-log-2');
  });
});
