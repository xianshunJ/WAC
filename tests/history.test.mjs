import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calibrateAnalysis,
  calibrationFor,
  forgetActual,
  learnFactors,
  recordActual,
} from '../src/history.mjs';
import { tightRange } from '../src/analysis-contract.mjs';
import { estimateTask } from '../src/core.mjs';
import { createController } from '../src/controller.mjs';
import { initialState } from '../src/core.mjs';

const at = (day) => new Date(`2026-12-${String(day).padStart(2, '0')}T12:00:00Z`);
const task = (id, type, estimateMinutes) => ({ id, type, estimateMinutes });

test('one finished assignment already adjusts the next estimate', () => {
  const history = recordActual([], task('a', 'writing', 120), 180, at(1));
  const calibration = calibrationFor(history, 'writing');
  // Half way toward 1.5×: sqrt(1.5) ≈ 1.22.
  assert.equal(calibration.count, 1);
  assert.ok(Math.abs(calibration.factor - Math.sqrt(1.5)) < 1e-9);
  const plain = estimateTask({ type: 'writing', size: 1000 });
  const learned = estimateTask({ type: 'writing', size: 1000, history });
  assert.ok(learned.minutes > plain.minutes);
  assert.match(learned.reason, /Adjusted ×1\.22 from 1 past writing task/);
});

test('every new record updates the factor iteratively', () => {
  let history = recordActual([], task('a', 'coding', 100), 200, at(1));
  const first = calibrationFor(history, 'coding').factor;
  history = recordActual(history, task('b', 'coding', 100), 200, at(2));
  const second = calibrationFor(history, 'coding').factor;
  // The shown estimate already includes the factor, so on-time keeps it steady
  // and finishing early pulls it back down.
  history = recordActual(history, task('c', 'coding', 200), 200, at(3));
  const steady = calibrationFor(history, 'coding').factor;
  history = recordActual(history, task('d', 'coding', 200), 120, at(4));
  const third = calibrationFor(history, 'coding').factor;
  assert.ok(second > first, 'keeps moving toward a consistent pattern');
  assert.equal(steady, second);
  assert.ok(third < second, 'finishing early pulls it back');
  assert.ok(third <= 2 && third >= 0.5);
});

test('a type with no records uses the overall factor, and reopening forgets', () => {
  let history = recordActual([], task('a', 'reading', 60), 30, at(1));
  assert.equal(calibrationFor(history, 'project').scope, 'all');
  history = forgetActual(history, 'a');
  assert.equal(calibrationFor(history, 'project'), null);
  assert.deepEqual(learnFactors(history).byType, {});
});

test('AI drafts are scaled and keep their steps adding up', () => {
  const draft = {
    estimate: { minutes: 100, lowMinutes: 90, highMinutes: 110 },
    steps: [
      { title: 'Read', minutes: 40 },
      { title: 'Write', minutes: 60 },
    ],
  };
  const result = calibrateAnalysis(draft, { factor: 1.3, count: 1 }, tightRange);
  const sum = result.steps.reduce((n, step) => n + step.minutes, 0);
  assert.equal(result.estimate.minutes, sum);
  assert.equal(sum, 130);
  assert.ok(result.estimate.lowMinutes <= sum && result.estimate.highMinutes >= sum);
});

test('completing with actual time records history; reopening removes it', async () => {
  let data = initialState(at(1));
  const run = createController({
    load: async () => structuredClone(data),
    save: async (s) => {
      data = structuredClone(s);
    },
    now: () => at(2),
  });
  const id = data.tasks[0].id;
  let state = await run({ type: 'COMPLETE_TASK', id, actualMinutes: 200 });
  assert.equal(state.history.length, 1);
  assert.equal(state.history[0].actualMinutes, 200);
  state = await run({ type: 'COMPLETE_TASK', id });
  assert.equal(state.history.length, 0);
  await assert.rejects(run({ type: 'COMPLETE_TASK', id, actualMinutes: 2 }), /between 5/);
});
