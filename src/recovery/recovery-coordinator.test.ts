import { describe, expect, it, vi } from 'vitest';
import { SequenceBuffer } from '../sequence/sequence-buffer.js';
import { RecoveryCoordinator } from './recovery-coordinator.js';
import { RecoveryAbortedError, RecoveryProtocolError } from './types.js';

describe('RecoveryCoordinator', () => {
  it('fills missing ranges without committing events', async () => {
    const buffer = new SequenceBuffer<string>();

    buffer.accept({ sequence: 5, payload: 'five' });

    const replay = vi.fn(async ({ fromSequence, throughSequence }) => ({
      events: Array.from({ length: throughSequence - fromSequence + 1 }, (_, index) => ({
        sequence: fromSequence + index,
        payload: String(fromSequence + index),
      })),
      complete: true,
    }));

    const coordinator = new RecoveryCoordinator(buffer, { replay });

    await coordinator.recover(5);

    expect(replay).toHaveBeenCalledWith(
      expect.objectContaining({ fromSequence: 1, throughSequence: 4 }),
    );
    expect(buffer.committedSequence).toBe(0);
    expect(buffer.peekNext()?.sequence).toBe(1);
    expect(coordinator.status).toEqual({ state: 'completed', throughSequence: 5 });
  });

  it('continues across partial replay responses', async () => {
    const buffer = new SequenceBuffer<string>();

    buffer.accept({ sequence: 6, payload: 'six' });

    const replay = vi
      .fn()
      .mockResolvedValueOnce({
        events: [
          { sequence: 1, payload: 'one' },
          { sequence: 2, payload: 'two' },
        ],
        complete: false,
      })
      .mockResolvedValueOnce({
        events: [
          { sequence: 3, payload: 'three' },
          { sequence: 4, payload: 'four' },
          { sequence: 5, payload: 'five' },
        ],
        complete: true,
      });

    const coordinator = new RecoveryCoordinator(buffer, { replay });

    await coordinator.recover(6);

    expect(replay).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ fromSequence: 3, throughSequence: 5 }),
    );
    expect(buffer.bufferedCount).toBe(6);
  });

  it('retries transient replay failures with injected delay', async () => {
    const buffer = new SequenceBuffer<string>();
    const delay = vi.fn(async () => undefined);
    const replay = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary'))
      .mockResolvedValueOnce({
        events: [{ sequence: 1, payload: 'one' }],
        complete: true,
      });

    const coordinator = new RecoveryCoordinator(buffer, {
      replay,
      maxAttempts: 2,
      retryDelayMs: 10,
      delay,
    });

    await coordinator.recover(1);

    expect(replay).toHaveBeenCalledTimes(2);
    expect(delay).toHaveBeenCalledWith(10, expect.any(AbortSignal));
  });

  it('fails after the configured retry limit', async () => {
    const replay = vi.fn().mockRejectedValue(new Error('offline'));
    const coordinator = new RecoveryCoordinator(new SequenceBuffer(), {
      replay,
      maxAttempts: 2,
      delay: async () => undefined,
    });

    await expect(coordinator.recover(1)).rejects.toThrow('offline');
    expect(replay).toHaveBeenCalledTimes(2);
    expect(coordinator.status.state).toBe('failed');
  });

  it('rejects malformed replay response shapes as protocol errors', async () => {
    const replay = vi.fn().mockResolvedValue({ events: null, complete: true });
    const coordinator = new RecoveryCoordinator(new SequenceBuffer(), { replay });

    await expect(coordinator.recover(1)).rejects.toBeInstanceOf(RecoveryProtocolError);
  });

  it('does not let status observer failures interrupt recovery', async () => {
    const coordinator = new RecoveryCoordinator(new SequenceBuffer(), {
      replay: async () => ({ events: [{ sequence: 1, payload: 'one' }], complete: true }),
      onStatusChange: () => {
        throw new Error('observer failed');
      },
    });

    await expect(coordinator.recover(1)).resolves.toBeUndefined();
    expect(coordinator.status).toEqual({ state: 'completed', throughSequence: 1 });
  });

  it('rejects a replay response that claims completion with missing events', async () => {
    const replay = vi.fn().mockResolvedValue({
      events: [{ sequence: 1, payload: 'one' }],
      complete: true,
    });
    const coordinator = new RecoveryCoordinator(new SequenceBuffer(), { replay });

    await expect(coordinator.recover(2)).rejects.toBeInstanceOf(RecoveryProtocolError);
  });

  it('rejects a replay response that makes no progress', async () => {
    const replay = vi.fn().mockResolvedValue({ events: [], complete: false });
    const coordinator = new RecoveryCoordinator(new SequenceBuffer(), { replay });

    await expect(coordinator.recover(1)).rejects.toBeInstanceOf(RecoveryProtocolError);
  });

  it('rejects events outside the requested replay range', async () => {
    const replay = vi.fn().mockResolvedValue({
      events: [{ sequence: 99, payload: 'unexpected' }],
      complete: true,
    });
    const coordinator = new RecoveryCoordinator(new SequenceBuffer(), { replay });

    await expect(coordinator.recover(1)).rejects.toBeInstanceOf(RecoveryProtocolError);
  });

  it('aborts and ignores a late replay response', async () => {
    let resolveReplay!: (value: {
      events: { sequence: number; payload: string }[];
      complete: boolean;
    }) => void;

    const replay = vi.fn(
      () =>
        new Promise<{
          events: { sequence: number; payload: string }[];
          complete: boolean;
        }>((resolve) => {
          resolveReplay = resolve;
        }),
    );

    const buffer = new SequenceBuffer<string>();
    const coordinator = new RecoveryCoordinator(buffer, { replay });
    const pending = coordinator.recover(1);

    coordinator.abort();
    resolveReplay({
      events: [{ sequence: 1, payload: 'late' }],
      complete: true,
    });

    await expect(pending).rejects.toBeInstanceOf(RecoveryAbortedError);
    expect(buffer.bufferedCount).toBe(0);
    expect(coordinator.status.state).toBe('aborted');
  });

  it('queues a larger target behind the active recovery', async () => {
    let resolveFirst!: (value: {
      events: { sequence: number; payload: string }[];
      complete: boolean;
    }) => void;

    const replay = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{
            events: { sequence: number; payload: string }[];
            complete: boolean;
          }>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementation(async ({ fromSequence, throughSequence }) => ({
        events: Array.from({ length: throughSequence - fromSequence + 1 }, (_, index) => ({
          sequence: fromSequence + index,
          payload: String(fromSequence + index),
        })),
        complete: true,
      }));

    const coordinator = new RecoveryCoordinator(new SequenceBuffer<string>(), { replay });
    const first = coordinator.recover(1);
    const extended = coordinator.recover(2);

    resolveFirst({ events: [{ sequence: 1, payload: 'one' }], complete: true });
    await Promise.all([first, extended]);

    expect(replay).toHaveBeenCalledTimes(2);
    expect(coordinator.status).toEqual({ state: 'completed', throughSequence: 2 });
  });

  it('does not let an aborted stale recovery overwrite a newer recovery status', async () => {
    let resolveOld!: (value: {
      events: { sequence: number; payload: string }[];
      complete: boolean;
    }) => void;

    const replay = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{
            events: { sequence: number; payload: string }[];
            complete: boolean;
          }>((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockResolvedValueOnce({
        events: [{ sequence: 1, payload: 'new' }],
        complete: true,
      });

    const buffer = new SequenceBuffer<string>();
    const coordinator = new RecoveryCoordinator(buffer, { replay });
    const oldRecovery = coordinator.recover(1);

    coordinator.abort();

    const newRecovery = coordinator.recover(1);

    resolveOld({ events: [{ sequence: 1, payload: 'old' }], complete: true });

    await expect(oldRecovery).rejects.toBeInstanceOf(RecoveryAbortedError);
    await newRecovery;

    expect(buffer.peekNext()?.payload).toBe('new');
    expect(coordinator.status).toEqual({ state: 'completed', throughSequence: 1 });
  });

  it('merges out-of-order replay with live events arriving during recovery', async () => {
    const buffer = new SequenceBuffer<string>();

    buffer.accept({ sequence: 4, payload: 'live-four' });

    let resolveSecondReplay!: (value: {
      events: { sequence: number; payload: string }[];
      complete: boolean;
    }) => void;
    const replay = vi
      .fn()
      .mockResolvedValueOnce({
        events: [
          { sequence: 2, payload: 'replay-two' },
          { sequence: 1, payload: 'replay-one' },
        ],
        complete: false,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondReplay = resolve;
          }),
      );
    const coordinator = new RecoveryCoordinator(buffer, { replay });
    const recovery = coordinator.recover(4);

    await vi.waitFor(() => expect(replay).toHaveBeenCalledTimes(2));
    expect(replay).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ fromSequence: 3, throughSequence: 3 }),
    );

    // The live stream fills the remaining gap while the second replay is pending.
    buffer.accept({ sequence: 3, payload: 'live-three' });
    resolveSecondReplay({ events: [{ sequence: 3, payload: 'replay-three' }], complete: true });
    await recovery;

    expect(buffer.bufferedCount).toBe(4);
    expect(coordinator.status).toEqual({ state: 'completed', throughSequence: 4 });

    const delivered: string[] = [];

    while (buffer.peekNext()) {
      const next = buffer.peekNext();

      if (!next) {
        break;
      }

      delivered.push(next.payload);
      buffer.commit(next.sequence);
    }

    expect(delivered).toEqual(['replay-one', 'replay-two', 'live-three', 'live-four']);
  });

  it('keeps live events accepted when recovery is aborted and a late replay arrives', async () => {
    const buffer = new SequenceBuffer<string>();

    buffer.accept({ sequence: 2, payload: 'two' });

    let resolveReplay!: (value: {
      events: { sequence: number; payload: string }[];
      complete: boolean;
    }) => void;
    const coordinator = new RecoveryCoordinator(buffer, {
      replay: () =>
        new Promise((resolve) => {
          resolveReplay = resolve;
        }),
    });
    const recovery = coordinator.recover(2);

    coordinator.abort();
    buffer.accept({ sequence: 1, payload: 'live-one' });
    resolveReplay({ events: [{ sequence: 1, payload: 'late-replay-one' }], complete: true });

    await expect(recovery).rejects.toBeInstanceOf(RecoveryAbortedError);
    expect(buffer.peekNext()).toMatchObject({ sequence: 1, payload: 'live-one' });
    expect(buffer.bufferedCount).toBe(2);
    expect(coordinator.status.state).toBe('aborted');
  });

  it('shares an in-flight recovery promise for concurrent callers', async () => {
    let resolveReplay!: (value: {
      events: { sequence: number; payload: string }[];
      complete: boolean;
    }) => void;

    const replay = vi.fn(
      () =>
        new Promise<{
          events: { sequence: number; payload: string }[];
          complete: boolean;
        }>((resolve) => {
          resolveReplay = resolve;
        }),
    );

    const coordinator = new RecoveryCoordinator(new SequenceBuffer<string>(), { replay });
    const first = coordinator.recover(1);
    const second = coordinator.recover(1);

    expect(second).toBe(first);
    resolveReplay({ events: [{ sequence: 1, payload: 'one' }], complete: true });
    await Promise.all([first, second]);
    expect(replay).toHaveBeenCalledTimes(1);
  });
});
