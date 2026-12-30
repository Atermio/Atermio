// @vitest-environment happy-dom
import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import { TerminalContextMenu } from '../TerminalContextMenu';

afterEach(() => {
  cleanup();
});

describe('TerminalContextMenu split pane actions', () => {
  it('separates unsplit pane (keep tab), close pane (+ tab cleanup), and restore single pane maximize', () => {
    const onSplitScreen = vi.fn();
    const onUnsplitPane = vi.fn();
    const onCloseSplit = vi.fn();
    const onRestoreSingle = vi.fn();
    const onClose = vi.fn();

    const { getAllByRole } = render(
      <TerminalContextMenu
        x={100}
        y={100}
        hasSelection={false}
        isSplitMode={true}
        onSplitScreen={onSplitScreen}
        onUnsplitPane={onUnsplitPane}
        onCloseSplit={onCloseSplit}
        onRestoreSingle={onRestoreSingle}
        onCopy={() => {}}
        onPaste={() => {}}
        onClear={() => {}}
        onSelectAll={() => {}}
        showAiProcess={false}
        onToggleAiProcess={() => {}}
        onClose={onClose}
      />
    );

    const buttons = getAllByRole('button');
    const unsplitPaneBtn = buttons.find((b) =>
      /取消分屏|Unsplit Pane/i.test(b.textContent || '')
    );
    const closePaneBtn = buttons.find((b) =>
      /关闭此分屏|Close This Pane/i.test(b.textContent || '')
    );
    const restoreSingleBtn = buttons.find((b) =>
      /恢复单屏|Restore Single Pane/i.test(b.textContent || '')
    );
    const splitRightBtn = buttons.find((b) =>
      /向右分屏|Split Right/i.test(b.textContent || '')
    );

    expect(unsplitPaneBtn).toBeTruthy();
    expect(closePaneBtn).toBeTruthy();
    expect(restoreSingleBtn).toBeTruthy();
    expect(splitRightBtn).toBeTruthy();

    fireEvent.click(unsplitPaneBtn!);
    expect(onUnsplitPane).toHaveBeenCalledTimes(1);
    expect(onCloseSplit).not.toHaveBeenCalled();
    expect(onRestoreSingle).not.toHaveBeenCalled();

    fireEvent.click(closePaneBtn!);
    expect(onCloseSplit).toHaveBeenCalledTimes(1);
    expect(onRestoreSingle).not.toHaveBeenCalled();

    fireEvent.click(restoreSingleBtn!);
    expect(onRestoreSingle).toHaveBeenCalledTimes(1);

    fireEvent.click(splitRightBtn!);
    expect(onSplitScreen).toHaveBeenCalledWith('right');
  });
});
