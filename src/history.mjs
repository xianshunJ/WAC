// Learn from actual time. Each finished assignment nudges a correction factor
// for its task type (and an overall one). The update is iterative: after every
// record, factor = factor × (actual ÷ estimate)^RATE. A rate of 0.5 moves half
// way toward what just happened, so one unusual week cannot swing it fully.
export const LEARNING_RATE = 0.5;
export const FACTOR_MIN = 0.5;
export const FACTOR_MAX = 2;
const MAX_HISTORY = 100;
const TYPES = ['reading', 'writing', 'coding', 'problems', 'project'];

const clampFactor = (n) => Math.min(FACTOR_MAX, Math.max(FACTOR_MIN, n));
const round5 = (n) => Math.round(n / 5) * 5;

export function validateActualMinutes(value) {
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 2880)
    throw new Error('Enter the time it took, between 5 and 2,880 minutes.');
  return minutes;
}

export function recordActual(history = [], task, actualMinutes, now = new Date()) {
  const entry = {
    taskId: task.id,
    type: TYPES.includes(task.type) ? task.type : 'project',
    estimateMinutes: task.estimateMinutes,
    actualMinutes: validateActualMinutes(actualMinutes),
    completedAt: new Date(now).toISOString(),
  };
  return [...history.filter((item) => item.taskId !== task.id), entry].slice(-MAX_HISTORY);
}
export function forgetActual(history = [], taskId) {
  return history.filter((item) => item.taskId !== taskId);
}

// Replay the history in completion order to get the current factors.
export function learnFactors(history = []) {
  const result = { all: { factor: 1, count: 0 }, byType: {} };
  const ordered = [...history].sort((a, b) => a.completedAt.localeCompare(b.completedAt));
  for (const item of ordered) {
    if (!(item.estimateMinutes > 0 && item.actualMinutes > 0)) continue;
    const step = (item.actualMinutes / item.estimateMinutes) ** LEARNING_RATE;
    const bucket = (result.byType[item.type] ||= { factor: 1, count: 0 });
    bucket.factor = clampFactor(bucket.factor * step);
    bucket.count++;
    result.all.factor = clampFactor(result.all.factor * step);
    result.all.count++;
  }
  return result;
}
// Use the task type's own factor once it has a record; otherwise the overall one.
export function calibrationFor(history = [], type) {
  const learned = learnFactors(history);
  const own = learned.byType[type];
  if (own?.count) return { ...own, scope: 'type', type };
  if (learned.all.count) return { ...learned.all, scope: 'all', type };
  return null;
}
export function calibrateMinutes(minutes, calibration) {
  if (!calibration || Math.abs(calibration.factor - 1) < 0.01) return minutes;
  return Math.min(2400, Math.max(15, round5(minutes * calibration.factor)));
}
export function calibrationNote(calibration) {
  if (!calibration || Math.abs(calibration.factor - 1) < 0.01) return '';
  const what =
    calibration.scope === 'type'
      ? `${calibration.count} past ${calibration.type} task${calibration.count === 1 ? '' : 's'}`
      : `${calibration.count} past task${calibration.count === 1 ? '' : 's'}`;
  return `Adjusted ×${calibration.factor.toFixed(2)} from ${what}.`;
}
// Scale an AI draft and its steps, keeping the steps summing to the total.
export function calibrateAnalysis(result, calibration, tightRange) {
  const total = calibrateMinutes(result.estimate.minutes, calibration);
  if (total === result.estimate.minutes) return result;
  const ratio = total / result.estimate.minutes;
  const steps = result.steps.map((step) => ({
    ...step,
    minutes: Math.max(5, Math.round(step.minutes * ratio)),
  }));
  const drift = total - steps.reduce((n, step) => n + step.minutes, 0);
  const last = steps.reduce((best, step, i) => (step.minutes > steps[best].minutes ? i : best), 0);
  steps[last] = { ...steps[last], minutes: Math.max(5, steps[last].minutes + drift) };
  const sum = steps.reduce((n, step) => n + step.minutes, 0);
  const band = tightRange(sum);
  return {
    ...result,
    estimate: { minutes: sum, lowMinutes: band.low, highMinutes: band.high },
    steps,
  };
}
