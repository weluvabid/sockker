import { describe, expect, it } from 'vitest';
import { MemoryCheckpointStore } from './memory-checkpoint-store.js';
import { CheckpointManager } from './checkpoint-manager.js';

describe('MemoryCheckpointStore', () => {
  it('loads missing checkpoints and advances with compare-and-set', async () => {
    const store = new MemoryCheckpointStore();

    expect(await store.load('orders')).toBeUndefined();
    expect(await store.compareAndSet('orders', 0, 1)).toBe(true);
    expect(await store.load('orders')).toMatchObject({
      streamId: 'orders',
      sequence: 1,
    });
    expect(await store.compareAndSet('orders', 0, 2)).toBe(false);
    expect(await store.compareAndSet('orders', 1, 2)).toBe(true);
  });

  it('does not permit backwards or non-contiguous compare-and-set values', async () => {
    const store = new MemoryCheckpointStore();

    await expect(store.compareAndSet('orders', 0, 0)).rejects.toThrow(RangeError);
    await expect(store.compareAndSet('orders', -1, 1)).rejects.toThrow(RangeError);
    await expect(store.compareAndSet('', 0, 1)).rejects.toThrow(TypeError);
  });

  it('returns copies and isolates streams', async () => {
    const store = new MemoryCheckpointStore();

    await store.compareAndSet('orders', 0, 1);
    await store.compareAndSet('users', 0, 4);

    const checkpoint = await store.load('orders');

    expect(checkpoint?.sequence).toBe(1);
    expect(await store.load('users')).toMatchObject({ sequence: 4 });

    await store.clear('orders');
    expect(await store.load('orders')).toBeUndefined();
    expect(await store.load('users')).toMatchObject({ sequence: 4 });
  });
});

describe('CheckpointManager', () => {
  it('initializes from persisted state and commits sequentially', async () => {
    const store = new MemoryCheckpointStore();

    await store.compareAndSet('orders', 0, 5);

    const manager = new CheckpointManager(store, 'orders');

    expect(await manager.initialize()).toBe(5);

    await manager.commit(6);
    await manager.commit(7);

    expect(manager.sequence).toBe(7);
    expect(await store.load('orders')).toMatchObject({ sequence: 7 });
  });

  it('serializes concurrent sequential commits', async () => {
    const store = new MemoryCheckpointStore();
    const manager = new CheckpointManager(store, 'orders');

    await Promise.all([manager.commit(1), manager.commit(2), manager.commit(3)]);

    expect(manager.sequence).toBe(3);
    expect(await store.load('orders')).toMatchObject({ sequence: 3 });
  });

  it('rejects skipped or duplicate commits without moving the cursor', async () => {
    const store = new MemoryCheckpointStore();
    const manager = new CheckpointManager(store, 'orders');

    await expect(manager.commit(2)).rejects.toThrow('expected 1');
    await manager.commit(1);
    await expect(manager.commit(1)).rejects.toThrow('expected 2');
    expect(manager.sequence).toBe(1);
  });

  it('detects writes from another manager instead of overwriting them', async () => {
    const store = new MemoryCheckpointStore();
    const first = new CheckpointManager(store, 'orders');
    const second = new CheckpointManager(store, 'orders');

    await Promise.all([first.initialize(), second.initialize()]);
    await first.commit(1);

    await expect(second.commit(1)).rejects.toThrow('Checkpoint conflict');
    expect(second.sequence).toBe(0);
    expect(await store.load('orders')).toMatchObject({ sequence: 1 });
  });

  it('uses the configured initial cursor when no checkpoint exists', async () => {
    const store = new MemoryCheckpointStore();
    const manager = new CheckpointManager(store, 'orders', 10);

    expect(await manager.initialize()).toBe(10);
    expect(await store.load('orders')).toMatchObject({ sequence: 10 });
    await manager.commit(11);
    expect(manager.sequence).toBe(11);
  });
});
