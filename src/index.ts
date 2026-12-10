/**
 * Sockker public entry point.
 */

export { SequenceBuffer } from './sequence/index.js';
export type {
  AcceptResult,
  SequenceBufferOptions,
  SequenceGap,
  SequencedEvent,
} from './sequence/index.js';

export { RecoveryCoordinator } from './recovery/index.js';
export type {
  RecoveryCoordinatorOptions,
  RecoveryStatus,
  ReplayFunction,
  ReplayRequest,
  ReplayResponse,
} from './recovery/index.js';
export { RecoveryAbortedError, RecoveryProtocolError } from './recovery/index.js';

export {
  CheckpointManager,
  IndexedDBCheckpointStore,
  MemoryCheckpointStore,
  CheckpointConflictError,
  CheckpointCorruptionError,
} from './storage/index.js';
export type {
  Checkpoint,
  CheckpointStore,
  IndexedDBCheckpointStoreOptions,
} from './storage/index.js';

export { WebSocketClient } from './transport/index.js';
export type {
  ConnectionState,
  HeartbeatOptions,
  ReconnectOptions,
  SubscriptionOptions,
  WebSocketClientOptions,
  WebSocketFactory,
  WebSocketLike,
  MessageQueueStats,
} from './transport/index.js';
export {
  WebSocketClientClosedError,
  WebSocketNotConnectedError,
  WebSocketQueueOverflowError,
} from './transport/index.js';
