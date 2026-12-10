import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { SequenceBuffer } from './sequence-buffer.js';

describe('SequenceBuffer', () => {
  it('accepts the next event and exposes it for processing', () => {
    const buffer = new SequenceBuffer<string>();

    expect(buffer.accept({ sequence: 1, payload: 'one' })).toEqual({
      status: 'accepted',
      ready: true,
    });
    expect(buffer.peekNext()).toEqual({ sequence: 1, payload: 'one' });
    expect(buffer.committedSequence).toBe(0);
  });

  it('does not advance the cursor until explicitly committed', () => {
    const buffer = new SequenceBuffer<string>();

    buffer.accept({ sequence: 1, payload: 'one' });

    buffer.commit(1);

    expect(buffer.committedSequence).toBe(1);
    expect(buffer.peekNext()).toBeUndefined();
    expect(buffer.bufferedCount).toBe(0);
  });

  it('buffers out-of-order events and reports the missing range', () => {
    const buffer = new SequenceBuffer<string>();

    buffer.accept({ sequence: 5, payload: 'five' });
    buffer.accept({ sequence: 3, payload: 'three' });

    expect(buffer.gap).toEqual({ from: 1, through: 2 });
    expect(buffer.peekNext()).toBeUndefined();

    buffer.accept({ sequence: 1, payload: 'one' });
    expect(buffer.gap).toBeUndefined();
    expect(buffer.peekNext()?.sequence).toBe(1);

    buffer.commit(1);
    expect(buffer.gap).toEqual({ from: 2, through: 2 });
  });

  it('finds missing ranges after already-buffered contiguous events', () => {
    const buffer = new SequenceBuffer<string>();

    buffer.accept({ sequence: 1, payload: 'one' });
    buffer.accept({ sequence: 2, payload: 'two' });
    buffer.accept({ sequence: 5, payload: 'five' });
    buffer.accept({ sequence: 8, payload: 'eight' });

    expect(buffer.missingRange(8)).toEqual({ from: 3, through: 4 });

    buffer.accept({ sequence: 3, payload: 'three' });
    buffer.accept({ sequence: 4, payload: 'four' });

    expect(buffer.missingRange(8)).toEqual({ from: 6, through: 7 });
    expect(buffer.missingRange(5)).toBeUndefined();
    expect(() => buffer.missingRange(-1)).toThrow(RangeError);
  });

  it('ignores committed and buffered duplicates', () => {
    const buffer = new SequenceBuffer<string>();

    buffer.accept({ sequence: 1, payload: 'first' });
    expect(buffer.accept({ sequence: 1, payload: 'duplicate' })).toEqual({
      status: 'duplicate',
      committed: false,
    });

    buffer.commit(1);
    expect(buffer.accept({ sequence: 1, payload: 'late duplicate' })).toEqual({
      status: 'duplicate',
      committed: true,
    });
  });

  it('rejects commits that are missing or out of order', () => {
    const buffer = new SequenceBuffer<string>();

    buffer.accept({ sequence: 2, payload: 'two' });

    expect(() => buffer.commit(2)).toThrow('expected 1');
    expect(() => buffer.commit(1)).toThrow('event is not buffered');
    expect(buffer.committedSequence).toBe(0);
  });

  it('enforces the configured memory bound without evicting accepted events', () => {
    const buffer = new SequenceBuffer<string>({ maxBufferedEvents: 2 });

    expect(buffer.accept({ sequence: 3, payload: 'three' }).status).toBe('accepted');
    expect(buffer.accept({ sequence: 4, payload: 'four' }).status).toBe('accepted');
    expect(buffer.accept({ sequence: 5, payload: 'five' })).toEqual({
      status: 'buffer-full',
      capacity: 2,
    });
    expect(buffer.bufferedCount).toBe(2);
  });

  it('validates cursor, capacity and incoming sequence numbers', () => {
    expect(() => new SequenceBuffer({ initialSequence: -1 })).toThrow(RangeError);
    expect(() => new SequenceBuffer({ maxBufferedEvents: 0 })).toThrow(RangeError);

    const buffer = new SequenceBuffer();

    expect(() => buffer.accept({ sequence: 0, payload: 'zero' })).toThrow(RangeError);
    expect(() => buffer.accept({ sequence: Number.MAX_SAFE_INTEGER + 1, payload: 'bad' })).toThrow(
      RangeError,
    );
  });

  it('preserves committed ordering for arbitrary permutations', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100 }).chain((length) =>
          fc.shuffledSubarray(
            Array.from({ length }, (_, index) => index + 1),
            { minLength: length, maxLength: length },
          ),
        ),
        (sequences) => {
          const ordered = [...sequences].sort((a, b) => a - b);
          const buffer = new SequenceBuffer<number>({
            maxBufferedEvents: sequences.length,
          });

          for (const sequence of sequences) {
            expect(buffer.accept({ sequence, payload: sequence }).status).toBe('accepted');
          }

          for (const sequence of ordered) {
            expect(buffer.peekNext()?.sequence).toBe(sequence);
            buffer.commit(sequence);
          }

          expect(buffer.committedSequence).toBe(ordered.at(-1));
          expect(buffer.bufferedCount).toBe(0);
        },
      ),
      { numRuns: 250 },
    );
  });

  it('reports sequence-space exhaustion after committing the maximum safe sequence', () => {
    const buffer = new SequenceBuffer({ initialSequence: Number.MAX_SAFE_INTEGER - 1 });

    buffer.accept({ sequence: Number.MAX_SAFE_INTEGER, payload: 'last' });
    buffer.commit(Number.MAX_SAFE_INTEGER);

    expect(buffer.peekNext()).toBeUndefined();
    expect(buffer.gap).toBeUndefined();
    expect(buffer.missingRange(Number.MAX_SAFE_INTEGER)).toBeUndefined();
    expect(() => buffer.nextSequence).toThrow(RangeError);
  });
});
