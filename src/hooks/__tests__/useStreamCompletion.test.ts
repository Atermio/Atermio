import { describe, expect, it } from 'vitest';
import { buildCompletedInput } from '../useStreamCompletion';

describe('buildCompletedInput switch Tab trailing space', () => {
  it('appends a trailing space after unique switch keyword completion', () => {
    const first = buildCompletedInput('dis', 0, 3, 'display', true);
    expect(first).toEqual({
      nextInput: 'display ',
      cursorPos: 8,
      insertedLength: 8,
    });

    const second = buildCompletedInput('display cur', 8, 11, 'current-configuration', true);
    expect(second).toEqual({
      nextInput: 'display current-configuration ',
      cursorPos: 30,
      insertedLength: 22,
    });
  });

  it('does not insert a duplicate space when whitespace already follows replacement range', () => {
    const res = buildCompletedInput('dis interface brief', 0, 3, 'display', true);
    expect(res).toEqual({
      nextInput: 'display interface brief',
      cursorPos: 7,
      insertedLength: 7,
    });
  });

  it('does not append a trailing space after switch filesystem or path prefixes ending in / or :', () => {
    expect(buildCompletedInput('dir fla', 4, 7, 'flash:/', true)).toEqual({
      nextInput: 'dir flash:/',
      cursorPos: 11,
      insertedLength: 7,
    });
    expect(buildCompletedInput('dir fla', 4, 7, 'flash:', true)).toEqual({
      nextInput: 'dir flash:',
      cursorPos: 10,
      insertedLength: 6,
    });
  });

  it('leaves non-switch shell completions unchanged without forcing a trailing space', () => {
    const res = buildCompletedInput('ls /et', 3, 6, '/etc/', false);
    expect(res).toEqual({
      nextInput: 'ls /etc/',
      cursorPos: 8,
      insertedLength: 5,
    });
    const cmd = buildCompletedInput('syst', 0, 4, 'systemctl', false);
    expect(cmd).toEqual({
      nextInput: 'systemctl',
      cursorPos: 9,
      insertedLength: 9,
    });
  });
});
