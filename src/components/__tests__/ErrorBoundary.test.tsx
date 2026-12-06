// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ErrorBoundary } from '../ErrorBoundary';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

function ExplodingChild({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) {
    throw new Error('simulated modal crash');
  }
  return <div>healthy-content</div>;
}

describe('ErrorBoundary modal & pane isolation', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    consoleErrorSpy.mockRestore();
  });

  it('isolates modal crashes in a fixed overlay and recovers via onRecover without affecting siblings', () => {
    const onRecoverSpy = vi.fn();
    let triggerThrow = true;

    function DynamicChild() {
      return <ExplodingChild shouldThrow={triggerThrow} />;
    }

    render(
      <div>
        <div>live-ssh-session-stays-mounted</div>
        <ErrorBoundary
          scope="modal"
          scopeLabel="SettingsModal"
          onRecover={() => {
            triggerThrow = false;
            onRecoverSpy();
          }}
        >
          <DynamicChild />
        </ErrorBoundary>
      </div>
    );

    expect(screen.getByText('live-ssh-session-stays-mounted')).toBeTruthy();
    expect(screen.getAllByText(/simulated modal crash/).length).toBeGreaterThan(0);
    expect(screen.getByText(/SettingsModal/)).toBeTruthy();

    // Flip failure flag before triggering recovery (mirrors parent closing/resetting failed modal)
    triggerThrow = false;
    const recoverBtn = screen.getAllByRole('button').find((b) =>
      /恢复|recover|重试|retry/i.test(b.textContent || '')
    );
    expect(recoverBtn).toBeTruthy();
    if (recoverBtn) {
      fireEvent.click(recoverBtn);
    }

    expect(onRecoverSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText('healthy-content')).toBeTruthy();
  });
});
