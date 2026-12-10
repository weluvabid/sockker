import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type * as Sockker from '../../src/index.js';

type BrowserTestClient = {
  close(): void;
};

declare global {
  interface Window {
    sockkerReconnectTest?: {
      client: BrowserTestClient;
      received: number[];
      connected: boolean[];
    };
    sockkerOverflowTest?: {
      client: BrowserTestClient;
      errors: string[];
      received: number[];
      release(): void;
    };
    sockkerContention?: {
      commit(): Promise<void>;
      sequence(): number;
      bufferSequence(): number;
      close(): void;
    };
  }
}

test('reconnects after a real network close and resumes message delivery', async ({
  page,
  request,
}) => {
  const runId = randomUUID();
  const url = `ws://127.0.0.1:4179/ws?scenario=reconnect&runId=${runId}`;

  await page.goto('/test/browser/fixture.html');

  await page.evaluate(async (socketUrl) => {
    const packageUrl = new URL('/dist/index.js', window.location.origin).href;
    const { WebSocketClient } = (await import(packageUrl)) as typeof Sockker;
    const received: number[] = [];
    const connected: boolean[] = [];
    const client = new WebSocketClient<{ value: number }>({
      url: socketUrl,
      subscriptions: {
        encodeSubscribe: (topic) => JSON.stringify({ type: 'subscribe', topic }),
        decodeMessage: (data) => JSON.parse(data as string) as { value: number },
      },
      reconnect: {
        enabled: true,
        initialDelayMs: 20,
        maxDelayMs: 20,
        random: () => 0.5,
      },
      onConnected: ({ reconnected }) => {
        connected.push(reconnected);
      },
      onMessage: (message) => {
        received.push(message.value);

        if (message.value === 1) {
          client.send(JSON.stringify({ type: 'ack', value: 1 }));
        }
      },
    });

    window.sockkerReconnectTest = { client, received, connected };
    await client.connect();
  }, url);

  await page.waitForFunction(() => {
    const state = window.sockkerReconnectTest;

    return state?.received.length === 2 && state.connected.length === 2;
  });

  const result = await page.evaluate(() => {
    const state = window.sockkerReconnectTest;

    if (!state) {
      throw new Error('Reconnect test state was not initialized');
    }

    const snapshot = {
      received: [...state.received],
      connected: [...state.connected],
    };

    state.client.close();

    return snapshot;
  });

  expect(result.received).toEqual([1, 2]);
  expect(result.connected).toEqual([false, true]);

  const stats = await request.get(`/stats?runId=${runId}`);

  expect((await stats.json()).connections).toBe(2);
});

test('closes the browser connection when the inbound application queue overflows', async ({
  page,
  request,
}) => {
  const runId = randomUUID();
  const url = `ws://127.0.0.1:4179/ws?scenario=overflow&runId=${runId}`;

  await page.goto('/test/browser/fixture.html');

  await page.evaluate(async (socketUrl) => {
    const packageUrl = new URL('/dist/index.js', window.location.origin).href;
    const { WebSocketClient } = (await import(packageUrl)) as typeof Sockker;
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const errors: string[] = [];
    const received: number[] = [];
    const client = new WebSocketClient<{ value: number }>({
      url: socketUrl,
      subscriptions: {
        encodeSubscribe: (topic) => JSON.stringify({ type: 'subscribe', topic }),
        decodeMessage: (data) => JSON.parse(data as string) as { value: number },
      },
      reconnect: { enabled: false },
      maxPendingMessages: 1,
      onError: (error) => errors.push(error.name),
      onMessage: async (message) => {
        received.push(message.value);

        if (message.value === 1) {
          await blocked;
        }
      },
    });

    window.sockkerOverflowTest = { client, errors, received, release: () => release?.() };
    await client.connect();
  }, url);

  await page.waitForFunction(() => {
    const state = window.sockkerOverflowTest;

    return state?.errors.includes('WebSocketQueueOverflowError') === true;
  });

  const result = await page.evaluate(() => {
    const state = window.sockkerOverflowTest;

    if (!state) {
      throw new Error('Overflow test state was not initialized');
    }

    state.release();
    state.client.close();

    return {
      errors: [...state.errors],
      received: [...state.received],
    };
  });

  expect(result.errors).toContain('WebSocketQueueOverflowError');
  expect(result.received).toEqual([1]);

  const stats = await request.get(`/stats?runId=${runId}`);

  expect((await stats.json()).connections).toBe(1);
});

test('creates a configured IndexedDB object store in an existing database', async ({ page }) => {
  await page.goto('/test/browser/fixture.html');

  const sequence = await page.evaluate(async () => {
    const { CheckpointManager, IndexedDBCheckpointStore } = (await import(
      new URL('/dist/index.js', window.location.origin).href
    )) as typeof Sockker;
    const databaseName = `sockker-custom-store-${crypto.randomUUID()}`;
    const existing = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);

      request.addEventListener('upgradeneeded', () => {
        request.result.createObjectStore('unrelated', { keyPath: 'id' });
      });
      request.addEventListener('success', () => resolve(request.result), { once: true });
      request.addEventListener('error', () => reject(request.error), { once: true });
    });

    existing.close();

    const store = new IndexedDBCheckpointStore({ databaseName, storeName: 'custom-checkpoints' });
    const manager = new CheckpointManager(store, 'orders');

    await manager.initialize();
    await manager.commit(1);
    store.close();

    const verification = new IndexedDBCheckpointStore({
      databaseName,
      storeName: 'custom-checkpoints',
    });
    const restarted = new CheckpointManager(verification, 'orders');
    const committed = await restarted.initialize();

    verification.close();

    await new Promise<void>((resolve, reject) => {
      const deletion = indexedDB.deleteDatabase(databaseName);

      deletion.addEventListener('success', () => resolve(), { once: true });
      deletion.addEventListener('error', () => reject(deletion.error), { once: true });
    });

    return committed;
  });

  expect(sequence).toBe(1);
});

test('persists and reloads a committed cursor using browser IndexedDB', async ({ page }) => {
  await page.goto('/test/browser/fixture.html');

  const result = await page.evaluate(async () => {
    const { CheckpointManager, IndexedDBCheckpointStore, SequenceBuffer } = (await import(
      new URL('/dist/index.js', window.location.origin).href
    )) as typeof Sockker;
    const databaseName = `sockker-browser-${crypto.randomUUID()}`;
    const store = new IndexedDBCheckpointStore({ databaseName });
    const checkpoints = new CheckpointManager(store, 'orders', 0);
    const buffer = new SequenceBuffer<{ value: string }>({ initialSequence: 0 });

    await checkpoints.initialize();
    buffer.accept({ sequence: 1, payload: { value: 'created' } });
    await checkpoints.commit(1);
    buffer.commit(1);
    store.close();

    const restartedStore = new IndexedDBCheckpointStore({ databaseName });
    const restarted = new CheckpointManager(restartedStore, 'orders');
    const sequence = await restarted.initialize();

    restartedStore.close();

    await new Promise<void>((resolve, reject) => {
      const deletion = indexedDB.deleteDatabase(databaseName);

      deletion.addEventListener('success', () => resolve(), { once: true });
      deletion.addEventListener('error', () => reject(deletion.error), { once: true });
      deletion.addEventListener('blocked', () => reject(new Error('Database deletion blocked')), {
        once: true,
      });
    });

    return {
      sequence,
      committedSequence: buffer.committedSequence,
      bufferedCount: buffer.bufferedCount,
    };
  });

  expect(result).toEqual({
    sequence: 1,
    committedSequence: 1,
    bufferedCount: 0,
  });
});

test('serializes concurrent checkpoint commits from separate browser tabs', async ({ context }) => {
  const databaseName = `sockker-contention-${randomUUID()}`;
  const firstPage = await context.newPage();
  const secondPage = await context.newPage();

  try {
    await Promise.all([
      firstPage.goto('/test/browser/fixture.html'),
      secondPage.goto('/test/browser/fixture.html'),
    ]);

    const initializeTab = async (tab: typeof firstPage): Promise<void> => {
      await tab.evaluate(async (name) => {
        const { CheckpointManager, IndexedDBCheckpointStore, SequenceBuffer } = (await import(
          new URL('/dist/index.js', window.location.origin).href
        )) as typeof Sockker;
        const store = new IndexedDBCheckpointStore({ databaseName: name });
        const manager = new CheckpointManager(store, 'shared-orders');
        const buffer = new SequenceBuffer({ initialSequence: 0 });

        await manager.initialize();
        window.sockkerContention = {
          commit: () => manager.commit(1),
          sequence: () => manager.sequence,
          bufferSequence: () => buffer.committedSequence,
          close: () => store.close(),
        };
      }, databaseName);
    };

    await Promise.all([initializeTab(firstPage), initializeTab(secondPage)]);

    const outcomes = await Promise.all(
      [firstPage, secondPage].map((tab) =>
        tab.evaluate(async () => {
          try {
            await window.sockkerContention?.commit();

            return 'committed';
          } catch (error) {
            return error instanceof Error ? error.name : 'unknown';
          }
        }),
      ),
    );

    expect(outcomes.filter((outcome) => outcome === 'committed')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === 'CheckpointConflictError')).toHaveLength(1);

    const localSequences = await Promise.all(
      [firstPage, secondPage].map((tab) =>
        tab.evaluate(() => window.sockkerContention?.sequence()),
      ),
    );

    expect(localSequences.sort()).toEqual([0, 1]);

    const staleBufferSequences = await Promise.all(
      [firstPage, secondPage].map((tab) =>
        tab.evaluate(() => window.sockkerContention?.bufferSequence()),
      ),
    );

    expect(staleBufferSequences).toEqual([0, 0]);

    await Promise.all([
      firstPage.evaluate(() => window.sockkerContention?.close()),
      secondPage.evaluate(() => window.sockkerContention?.close()),
    ]);

    const persistedSequence = await firstPage.evaluate(async (name) => {
      const { CheckpointManager, IndexedDBCheckpointStore } = (await import(
        new URL('/dist/index.js', window.location.origin).href
      )) as typeof Sockker;
      const store = new IndexedDBCheckpointStore({ databaseName: name });
      const manager = new CheckpointManager(store, 'shared-orders');
      const sequence = await manager.initialize();

      store.close();

      return sequence;
    }, databaseName);

    expect(persistedSequence).toBe(1);

    const refreshedBufferSequence = await firstPage.evaluate(async (sequence) => {
      const { SequenceBuffer } = (await import(
        new URL('/dist/index.js', window.location.origin).href
      )) as typeof Sockker;
      const buffer = new SequenceBuffer({ initialSequence: sequence });

      return buffer.committedSequence;
    }, persistedSequence);

    expect(refreshedBufferSequence).toBe(1);

    await firstPage.evaluate(
      (name) =>
        new Promise<void>((resolve, reject) => {
          const deletion = indexedDB.deleteDatabase(name);

          deletion.addEventListener('success', () => resolve(), { once: true });
          deletion.addEventListener('error', () => reject(deletion.error), { once: true });
        }),
      databaseName,
    );
  } finally {
    await Promise.all([firstPage.close(), secondPage.close()]);
  }
});
