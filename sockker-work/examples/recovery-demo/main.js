import {
  CheckpointManager,
  MemoryCheckpointStore,
  RecoveryCoordinator,
  SequenceBuffer,
} from 'https://esm.sh/@sockker/core@0.1.0';

const streamId = 'sockker-demo-orders';
const $ = (selector) => {
  const element = document.querySelector(selector);

  if (!element) {
    throw new Error(`Missing demo element: ${selector}`);
  }

  return element;
};

const elements = {
  grid: $('#sequence-grid'),
  cursor: $('#committed-cursor'),
  buffered: $('#buffered-count'),
  missing: $('#missing-range'),
  trace: $('#trace-list'),
  traceCount: $('#trace-count'),
  runtime: $('#runtime-state'),
  runtimeLabel: $('#runtime-label'),
  error: $('#operation-error'),
  deliver: $('#deliver-button'),
  gap: $('#gap-button'),
  replay: $('#replay-button'),
  commit: $('#commit-button'),
  duplicate: $('#duplicate-button'),
  reset: $('#reset-button'),
};

let buffer;
let checkpointStore;
let checkpointManager;
let recovery;
let stage;
let trace;
let busy;

function appendTrace(message, detail = '') {
  const item = document.createElement('li');
  const time = document.createElement('span');

  time.className = 'trace-time';
  time.textContent = new Date().toLocaleTimeString([], { minute: '2-digit', second: '2-digit' });
  const content = document.createElement('span');

  content.className = 'trace-message';
  const strong = document.createElement('strong');

  strong.textContent = message;
  content.append(strong);

  if (detail) {
    content.append(document.createTextNode(` — ${detail}`));
  }

  item.append(time, content);

  if (trace.length === 0) {
    elements.trace.replaceChildren();
  }

  trace.push(item);
  elements.trace.append(item);
  elements.traceCount.textContent = `${trace.length} ${trace.length === 1 ? 'event' : 'events'}`;
}

function setRuntime(label, state = 'ready') {
  elements.runtimeLabel.textContent = label;
  elements.runtime.dataset.state = state;
}

function setBusy(value) {
  busy = value;

  for (const button of [
    elements.deliver,
    elements.gap,
    elements.replay,
    elements.commit,
    elements.duplicate,
    elements.reset,
  ]) {
    button.disabled = value || button.dataset.available !== 'true';
  }
}

function setAvailable(button, available) {
  button.dataset.available = String(available);
  button.disabled = busy || !available;
}

function render() {
  const gap = buffer.gap;
  const bufferedSequences = new Set();

  for (const sequence of [1, 2, 3, 4]) {
    if (sequence > buffer.committedSequence && sequence <= 4) {
      // The demo's known events are rendered from the scenario stage below.
      if ((sequence === 3 && stage >= 3) || (sequence === 4 && stage >= 2)) {
        bufferedSequences.add(sequence);
      }
    }
  }

  const cards = [1, 2, 3, 4].map((sequence) => {
    let state = 'waiting';
    let label = 'Not received';

    if (sequence <= buffer.committedSequence) {
      state = 'committed';
      label = 'Committed';
    } else if (bufferedSequences.has(sequence)) {
      state = 'buffered';
      label = sequence === 3 ? 'Replayed · buffered' : 'Buffered';

      if (sequence === 3 && stage >= 4) {
        state = 'committed';
        label = 'Committed';
      }
    } else if (sequence === 3 && gap) {
      state = 'missing';
      label = 'Missing';
    } else if (sequence === 3 && stage < 2) {
      label = 'Expected';
    }

    return `<div class="sequence-card ${state}"><span class="sequence-number">${String(sequence).padStart(2, '0')}</span><span class="sequence-state">${label}</span></div>`;
  });

  elements.grid.innerHTML = cards.join('');
  elements.cursor.textContent = String(buffer.committedSequence);
  elements.buffered.textContent = String(buffer.bufferedCount);
  elements.missing.textContent = gap ? `${gap.from} → ${gap.through}` : '—';
}

function updateControls() {
  setAvailable(elements.reset, true);
  setAvailable(elements.deliver, stage === 0);
  setAvailable(elements.gap, stage === 1);
  setAvailable(elements.replay, stage === 2);
  setAvailable(elements.commit, stage === 3);
  setAvailable(elements.duplicate, stage === 4);
  render();
}

async function initialize() {
  buffer = new SequenceBuffer({ initialSequence: 0, maxBufferedEvents: 16 });
  checkpointStore = new MemoryCheckpointStore();
  checkpointManager = new CheckpointManager(checkpointStore, streamId, 0);
  await checkpointManager.initialize();
  recovery = new RecoveryCoordinator(buffer, {
    maxAttempts: 1,
    replay: async ({ fromSequence, throughSequence }) => {
      appendTrace('Replay requested', `range ${fromSequence}–${throughSequence}`);
      // This deterministic replay source represents the application's server-side event history.
      const events = [{ sequence: 3, payload: { orderId: 'ORD-1042', status: 'paid' } }].filter(
        (event) => event.sequence >= fromSequence && event.sequence <= throughSequence,
      );

      return { events, complete: events.length === throughSequence - fromSequence + 1 };
    },
    onStatusChange: (status) => {
      if (status.state === 'recovering') {
        setRuntime(`Recovering ${status.range.from}–${status.range.through}`, 'running');
      } else if (status.state === 'completed') {
        setRuntime('Recovery complete');
      } else if (status.state === 'failed') {
        setRuntime('Recovery failed', 'error');
      }
    },
  });
  stage = 0;
  trace = [];
  busy = false;
  elements.trace.replaceChildren();
  const empty = document.createElement('li');

  empty.className = 'trace-empty';
  empty.textContent = 'Run the first step to see the event trace.';
  elements.trace.append(empty);
  elements.traceCount.textContent = '0 events';
  elements.error.hidden = true;
  setRuntime('Ready');
  updateControls();
}

async function commitNext() {
  const next = buffer.peekNext();

  if (!next) {
    throw new Error('No contiguous event is ready to process.');
  }

  // In a real application, apply the event to application state before these commits.
  await checkpointManager.commit(next.sequence);
  buffer.commit(next.sequence);
  appendTrace(
    'Event committed',
    `sequence ${next.sequence}; checkpoint advanced to ${checkpointManager.sequence}`,
  );
}

async function runStep(operation) {
  if (busy) {
    return;
  }

  setBusy(true);
  elements.error.hidden = true;

  try {
    await operation();
    updateControls();
  } catch (error) {
    elements.error.textContent = error instanceof Error ? error.message : String(error);
    elements.error.hidden = false;
    setRuntime('Operation failed', 'error');
  } finally {
    setBusy(false);
    updateControls();
  }
}

elements.deliver.addEventListener('click', () =>
  runStep(async () => {
    for (const sequence of [1, 2]) {
      const result = buffer.accept({
        sequence,
        payload: { orderId: 'ORD-1042', status: sequence === 1 ? 'created' : 'authorized' },
      });

      if (result.status !== 'accepted') {
        throw new Error(`Unexpected result for sequence ${sequence}: ${result.status}`);
      }

      appendTrace('Event received', `sequence ${sequence}`);
      await commitNext();
    }

    stage = 1;
  }),
);

elements.gap.addEventListener('click', () =>
  runStep(async () => {
    const result = buffer.accept({ sequence: 4, payload: { orderId: 'ORD-1042', status: 'paid' } });

    if (result.status !== 'accepted') {
      throw new Error(`Could not buffer event 4: ${result.status}`);
    }

    const gap = buffer.gap;

    if (!gap || gap.from !== 3 || gap.through !== 3) {
      throw new Error('Expected a missing range of 3–3.');
    }

    appendTrace('Out-of-order event buffered', 'received 4 while 3 is missing; nothing committed');
    setRuntime('Gap detected');
    stage = 2;
  }),
);

elements.replay.addEventListener('click', () =>
  runStep(async () => {
    await recovery.recover(4);

    if (!buffer.peekNext() || buffer.peekNext().sequence !== 3) {
      throw new Error('Recovery did not restore the missing sequence 3.');
    }

    appendTrace('Replay accepted', 'sequence 3 restored to the buffer by RecoveryCoordinator');
    stage = 3;
    setRuntime('Replay complete');
  }),
);

elements.commit.addEventListener('click', () =>
  runStep(async () => {
    await commitNext();
    await commitNext();

    if (checkpointManager.sequence !== 4) {
      throw new Error('Checkpoint did not advance to sequence 4.');
    }

    appendTrace('Ordered processing resumed', 'committed 3, then 4');
    stage = 4;
    setRuntime('Stream recovered');
  }),
);

elements.duplicate.addEventListener('click', () =>
  runStep(async () => {
    const result = buffer.accept({ sequence: 4, payload: { orderId: 'ORD-1042', status: 'paid' } });

    if (result.status !== 'duplicate' || !result.committed) {
      throw new Error('Expected committed sequence 4 to be rejected as a duplicate.');
    }

    appendTrace('Duplicate rejected', 'sequence 4 was already committed');
    stage = 5;
    setRuntime('Scenario complete');
  }),
);

elements.reset.addEventListener('click', () =>
  runStep(async () => {
    await checkpointStore.clear(streamId);
    await initialize();
  }),
);

await initialize();
