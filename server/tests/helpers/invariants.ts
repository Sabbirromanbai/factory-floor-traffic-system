import { expect } from 'vitest';
import {
  DIRECTIONS,
  JunctionState,
  SignalState,
} from '../../src/engine/types';

const VALID_SIGNALS: SignalState[] = ['GREEN', 'YELLOW', 'RED'];
const VALID_PHASES = ['NS_GREEN', 'NS_YELLOW', 'ALL_RED', 'EW_GREEN', 'EW_YELLOW'];

/** The core hard invariant: the two conflicting axes are never GREEN at once. */
export function assertNoConflictingGreens(
  signals: Record<string, SignalState>,
  label: string,
): void {
  const nsGreen = signals.NORTH === 'GREEN' || signals.SOUTH === 'GREEN';
  const ewGreen = signals.EAST === 'GREEN' || signals.WEST === 'GREEN';
  expect(nsGreen && ewGreen, `${label}: conflicting greens in ${JSON.stringify(signals)}`).toBe(false);
  // Axis partners always agree (signals are derived per-axis).
  expect(signals.NORTH, `${label}: NORTH/SOUTH disagree`).toBe(signals.SOUTH);
  expect(signals.EAST, `${label}: EAST/WEST disagree`).toBe(signals.WEST);
}

export function assertValidSignalCombination(
  signals: Record<string, SignalState>,
  label: string,
): void {
  for (const d of DIRECTIONS) {
    expect(VALID_SIGNALS, `${label}: invalid signal ${signals[d]} on ${d}`).toContain(signals[d]);
  }
  assertNoConflictingGreens(signals, label);
  // YELLOW only ever appears on one axis, and the other axis is fully RED.
  const nsYellow = signals.NORTH === 'YELLOW' || signals.SOUTH === 'YELLOW';
  const ewYellow = signals.EAST === 'YELLOW' || signals.WEST === 'YELLOW';
  expect(nsYellow && ewYellow, `${label}: both axes YELLOW`).toBe(false);
  if (nsYellow) {
    expect(signals.EAST, `${label}: EAST not RED during NS yellow`).toBe('RED');
    expect(signals.WEST, `${label}: WEST not RED during NS yellow`).toBe('RED');
  }
  if (ewYellow) {
    expect(signals.NORTH, `${label}: NORTH not RED during EW yellow`).toBe('RED');
    expect(signals.SOUTH, `${label}: SOUTH not RED during EW yellow`).toBe('RED');
  }
}

/** Full state-level invariant sweep, run after state transitions in tests. */
export function assertStateInvariants(state: JunctionState, label = 'state'): void {
  expect(VALID_PHASES, `${label}: invalid phase`).toContain(state.phase);
  assertValidSignalCombination(state.desired, `${label} desired`);
  assertValidSignalCombination(state.actual, `${label} actual`);
  assertQueueConsistency(state, label);
}

export function assertQueueConsistency(state: JunctionState, label = 'state'): void {
  for (const d of DIRECTIONS) {
    const queue = state.queues[d];
    expect(queue.length, `${label}: negative queue on ${d}`).toBeGreaterThanOrEqual(0);
    const ids = queue.map((v) => v.vehicleId);
    expect(new Set(ids).size, `${label}: duplicate vehicle in ${d} queue`).toBe(ids.length);
    if (queue.length === 0) {
      expect(state.firstWaitingAt[d], `${label}: firstWaitingAt set for empty ${d}`).toBeNull();
    } else {
      expect(state.firstWaitingAt[d], `${label}: firstWaitingAt missing for ${d}`).not.toBeNull();
    }
  }
}

/** Total vehicles queued across all directions. */
export function totalQueued(state: JunctionState): number {
  return DIRECTIONS.reduce((sum, d) => sum + state.queues[d].length, 0);
}
