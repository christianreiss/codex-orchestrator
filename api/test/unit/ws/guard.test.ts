import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { whileThere } from '../../../src/ws/guard.js';

describe('whileThere', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const socket = () => Object.assign(new EventEmitter(), { ping: vi.fn(), terminate: vi.fn() });

  it('keeps a socket that answers its pings or sends something', () => {
    const one = socket(), end = vi.fn();
    whileThere(one as never, end);
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(10_000);
      one.emit(i % 2 ? 'pong' : 'message');
    }
    expect(one.ping).toHaveBeenCalledTimes(6);
    expect(end).not.toHaveBeenCalled();
    expect(one.terminate).not.toHaveBeenCalled();
  });

  it('ends one that is gone, once, and stops when told', () => {
    const gone = socket(), end = vi.fn(), closed = socket(), never = vi.fn();
    whileThere(gone as never, end);
    whileThere(closed as never, never)();
    vi.advanceTimersByTime(60_000);
    expect(gone.ping).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(gone.terminate).toHaveBeenCalledTimes(1);
    expect(closed.ping).not.toHaveBeenCalled();
    expect(never).not.toHaveBeenCalled();
  });
});
