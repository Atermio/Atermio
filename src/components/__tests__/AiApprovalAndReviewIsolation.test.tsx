// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import { AiApprovalCard } from '../AiApprovalCard';
import { AiReviewCard } from '../AiReviewCard';

afterEach(() => {
  cleanup();
});

describe('AiApprovalCard & AiReviewCard cross-tab keyboard isolation', () => {
  it('blocks capture-phase Enter/Tab/Escape when AiApprovalCard is in an inactive tab', () => {
    const onApprove = vi.fn();
    const onFillIn = vi.fn();
    const onCancel = vi.fn();

    const { rerender } = render(
      <AiApprovalCard
        isActive={false}
        suggestion={{
          prompt: 'restart nginx',
          command: 'systemctl restart nginx',
          explanation: 'Restart nginx service',
          risk_level: 'warning',
        }}
        onApprove={onApprove}
        onFillIn={onFillIn}
        onCancel={onCancel}
      />
    );

    fireEvent.keyDown(window, { key: 'Enter' });
    fireEvent.keyDown(window, { key: 'Tab' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onApprove).not.toHaveBeenCalled();
    expect(onFillIn).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    // Once the tab becomes active, shortcuts work normally
    rerender(
      <AiApprovalCard
        isActive={true}
        suggestion={{
          prompt: 'restart nginx',
          command: 'systemctl restart nginx',
          explanation: 'Restart nginx service',
          risk_level: 'warning',
        }}
        onApprove={onApprove}
        onFillIn={onFillIn}
        onCancel={onCancel}
      />
    );

    fireEvent.keyDown(window, { key: 'Tab' });
    expect(onFillIn).toHaveBeenCalledWith('systemctl restart nginx');
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onApprove).toHaveBeenCalledWith('systemctl restart nginx');
  });

  it('blocks capture-phase Enter/Escape when AiReviewCard is in an inactive tab', () => {
    const onApproveNext = vi.fn();
    const onDismiss = vi.fn();

    const { rerender } = render(
      <AiReviewCard
        isActive={false}
        review={{
          goal: 'check disk space',
          executed_command: 'df -h',
          summary: 'Disk almost full',
          analysis: ['/var/log is at 95%'],
          recommendation: 'Inspect large log files',
          is_goal_met: false,
          next_command: 'du -sh /var/log/*',
        }}
        onApproveNext={onApproveNext}
        onDismiss={onDismiss}
      />
    );

    fireEvent.keyDown(window, { key: 'Enter' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onApproveNext).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();

    rerender(
      <AiReviewCard
        isActive={true}
        review={{
          goal: 'check disk space',
          executed_command: 'df -h',
          summary: 'Disk almost full',
          analysis: ['/var/log is at 95%'],
          recommendation: 'Inspect large log files',
          is_goal_met: false,
          next_command: 'du -sh /var/log/*',
        }}
        onApproveNext={onApproveNext}
        onDismiss={onDismiss}
      />
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
