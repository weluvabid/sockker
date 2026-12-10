import type { Checkpoint, CheckpointStore } from './types.js';
import { CheckpointCorruptionError, validateSequence, validateStreamId } from './types.js';

const DEFAULT_DATABASE_NAME = 'sockker';
const DEFAULT_STORE_NAME = 'checkpoints';
const DATABASE_VERSION = 1;

interface StoredCheckpoint {
  streamId: string;
  sequence: number;
  updatedAt: number;
}

export interface IndexedDBCheckpointStoreOptions {
  readonly databaseName?: string;
  readonly storeName?: string;
  /** Injected for deterministic tests or non-window environments. */
  readonly indexedDB?: IDBFactory;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.addEventListener('success', () => resolve(request.result), { once: true });
    request.addEventListener(
      'error',
      () => reject(request.error ?? new Error('IndexedDB request failed')),
      {
        once: true,
      },
    );
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.addEventListener('complete', () => resolve(), { once: true });
    transaction.addEventListener(
      'abort',
      () => reject(transaction.error ?? new Error('IndexedDB transaction aborted')),
      {
        once: true,
      },
    );
    transaction.addEventListener(
      'error',
      () => reject(transaction.error ?? new Error('IndexedDB transaction failed')),
      {
        once: true,
      },
    );
  });
}

function decodeRecord(value: unknown, streamId: string): Checkpoint | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (
    typeof value !== 'object' ||
    value === null ||
    !('streamId' in value) ||
    !('sequence' in value) ||
    !('updatedAt' in value)
  ) {
    throw new CheckpointCorruptionError(streamId);
  }

  const record = value as StoredCheckpoint;

  if (
    record.streamId !== streamId ||
    !Number.isSafeInteger(record.sequence) ||
    record.sequence < 0 ||
    !Number.isFinite(record.updatedAt)
  ) {
    throw new CheckpointCorruptionError(streamId);
  }

  return {
    streamId: record.streamId,
    sequence: record.sequence,
    updatedAt: record.updatedAt,
  };
}

/**
 * IndexedDB-backed checkpoint store.
 *
 * compareAndSet is executed in one readwrite transaction, so concurrent tabs
 * sharing this database cannot both advance the same expected cursor.
 */
export class IndexedDBCheckpointStore implements CheckpointStore {
  readonly #databaseName: string;
  readonly #storeName: string;
  readonly #factory: IDBFactory;
  #databasePromise: Promise<IDBDatabase> | undefined;
  #closed = false;

  constructor(options: IndexedDBCheckpointStoreOptions = {}) {
    const factory = options.indexedDB ?? globalThis.indexedDB;

    if (!factory) {
      throw new Error('IndexedDB is unavailable in this environment');
    }

    this.#factory = factory;
    this.#databaseName = options.databaseName ?? DEFAULT_DATABASE_NAME;
    this.#storeName = options.storeName ?? DEFAULT_STORE_NAME;

    if (!this.#databaseName.trim() || !this.#storeName.trim()) {
      throw new TypeError('databaseName and storeName must be non-empty strings');
    }
  }

  async load(streamId: string): Promise<Checkpoint | undefined> {
    validateStreamId(streamId);
    const database = await this.#database();
    const transaction = database.transaction(this.#storeName, 'readonly');
    const done = transactionDone(transaction);
    const value = await requestResult(transaction.objectStore(this.#storeName).get(streamId));

    await done;

    return decodeRecord(value, streamId);
  }

  async compareAndSet(
    streamId: string,
    expectedSequence: number,
    nextSequence: number,
  ): Promise<boolean> {
    validateStreamId(streamId);
    validateSequence(expectedSequence, 'expectedSequence');
    validateSequence(nextSequence, 'nextSequence');

    if (nextSequence <= expectedSequence) {
      throw new RangeError('nextSequence must be greater than expectedSequence');
    }

    const database = await this.#database();
    const transaction = database.transaction(this.#storeName, 'readwrite');
    const done = transactionDone(transaction);
    const store = transaction.objectStore(this.#storeName);

    // Queue the read and conditional write in the same readwrite transaction.
    // IndexedDB serializes conflicting readwrite transactions for this store.
    const currentValue = await requestResult(store.get(streamId));
    const current = decodeRecord(currentValue, streamId);
    const actualSequence = current?.sequence ?? 0;

    if (actualSequence !== expectedSequence) {
      transaction.abort();

      try {
        await done;
      } catch {
        // Expected abort: compare-and-set conflict.
      }

      return false;
    }

    store.put({
      streamId,
      sequence: nextSequence,
      updatedAt: Date.now(),
    } satisfies StoredCheckpoint);

    await done;

    return true;
  }

  async clear(streamId: string): Promise<void> {
    validateStreamId(streamId);
    const database = await this.#database();
    const transaction = database.transaction(this.#storeName, 'readwrite');
    const done = transactionDone(transaction);

    transaction.objectStore(this.#storeName).delete(streamId);
    await done;
  }

  close(): void {
    this.#closed = true;
    this.#databasePromise?.then((database) => database.close()).catch(() => undefined);
    this.#databasePromise = undefined;
  }

  async #database(): Promise<IDBDatabase> {
    if (this.#closed) {
      throw new Error('IndexedDBCheckpointStore is closed');
    }

    if (this.#databasePromise) {
      return this.#databasePromise;
    }

    this.#databasePromise = new Promise((resolve, reject) => {
      const request = this.#factory.open(this.#databaseName, DATABASE_VERSION);

      request.addEventListener('upgradeneeded', () => {
        const database = request.result;

        if (!database.objectStoreNames.contains(this.#storeName)) {
          database.createObjectStore(this.#storeName, { keyPath: 'streamId' });
        }
      });

      request.addEventListener(
        'success',
        () => {
          const database = request.result;

          database.addEventListener('versionchange', () => {
            database.close();
            this.#databasePromise = undefined;
          });
          resolve(database);
        },
        { once: true },
      );

      request.addEventListener(
        'error',
        () => {
          this.#databasePromise = undefined;
          reject(request.error ?? new Error('Unable to open IndexedDB database'));
        },
        { once: true },
      );

      request.addEventListener('blocked', () => {
        // Keep waiting: another tab may close its older database connection.
      });
    });

    return this.#databasePromise;
  }
}
