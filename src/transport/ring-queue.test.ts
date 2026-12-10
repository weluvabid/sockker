import { describe, expect, it } from 'vitest';
import { RingQueue } from './ring-queue.js';

describe('RingQueue', () => {
  it('preserves FIFO order across wraparound and growth', () => {
    const queue = new RingQueue<number>(32);

    for (let value = 1; value <= 16; value += 1) {
      queue.push(value);
    }

    expect(Array.from({ length: 8 }, () => queue.shift())).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    for (let value = 17; value <= 40; value += 1) {
      queue.push(value);
    }

    expect(queue.size).toBe(32);
    expect(queue.full).toBe(true);
    expect(queue.push(41)).toBe(false);
    expect(Array.from({ length: 32 }, () => queue.shift())).toEqual(
      Array.from({ length: 32 }, (_, index) => index + 9),
    );
    expect(queue.empty).toBe(true);
  });

  it('releases references when shifted and cleared', () => {
    const queue = new RingQueue<object>(2);
    const first = {};

    queue.push(first);
    queue.push({});
    expect(queue.shift()).toBe(first);
    queue.clear();
    expect(queue.size).toBe(0);
    expect(queue.shift()).toBeUndefined();
  });

  it('validates its capacity', () => {
    expect(() => new RingQueue(0)).toThrow(RangeError);
  });
});
