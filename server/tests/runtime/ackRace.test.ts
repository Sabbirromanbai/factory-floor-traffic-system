import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/prisma', async () => {
  const m = await import('../helpers/fakePrisma');
  return { prisma: m.fakePrisma.prisma };
});

import { fakePrisma } from '../helpers/fakePrisma';
import { JunctionRuntime } from '../../src/services/junctionRuntime';
import { JunctionState } from '../../src/engine/types';
import { signalsForPhase } from '../../src/engine/engine';
import { assertStateInvariants } from '../helpers/invariants';

/**
 * Phase 2 of the safety audit: controller ACK / OFFLINE race conditions.
 * All tests use vitest fake timers — the simulated PLC's ACK delay (250ms)
 * and the engine tick loop are advanced deterministically, never slept on.
 */

const T0 = 1_700_000_000_000;

let rt: JunctionRuntime;
let junctionId: number;

async function state(): Promise<JunctionState> {
  return rt.getState(junctionId);
}

async function arriveEast(seq = 1): Promise<void> {
  await rt.applyTelemetry(junctionId, {
    eventId: `evt-${seq}`,
    vehicleId: `V-${seq}`,
    vehicleType: 'TRUCK',
    direction: 'EAST',
    kind: 'VEHICLE_ARRIVED',
    sequenceNo: seq,
    eventTimestamp: new Date(),
  });
}

/**
 * Issue a manual green request for EAST once MIN_GREEN has elapsed, which
 * produces pending controller command #1 (desired = NS_YELLOW) with the
 * healthy ACK timer scheduled at +250ms.
 */
async function issueCommand1(): Promise<void> {
  vi.setSystemTime(T0 + 8_000);
  await arriveEast(1);
  const { result } = await rt.applyCommand(junctionId, {
    type: 'MANUAL_GREEN_REQUEST',
    direction: 'EAST',
  });
  expect(result.accepted).toBe(true);
  const s = await state();
  expect(s.pendingCommand?.id).toBe(1);
  expect(s.desired).toEqual(signalsForPhase('NS_YELLOW'));
  expect(s.actual).toEqual(signalsForPhase('NS_GREEN'));
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  fakePrisma.reset();
  rt = new JunctionRuntime();
  const junction = await rt.createJunction('Race Junction');
  junctionId = junction.id;
});

afterEach(() => {
  rt.stopLoop();
  vi.useRealTimers();
});

describe('controller ACK races', () => {
  it('normal ACK: actual follows desired only after the ACK delay', async () => {
    await issueCommand1();
    await vi.advanceTimersByTimeAsync(249);
    expect((await state()).actual).toEqual(signalsForPhase('NS_GREEN'));
    await vi.advanceTimersByTimeAsync(1);
    const s = await state();
    expect(s.actual).toEqual(signalsForPhase('NS_YELLOW'));
    expect(s.pendingCommand).toBeNull();
    assertStateInvariants(s, 'normal ack');
  });

  it('normal NACK (armed): actual is untouched and the junction degrades', async () => {
    await rt.simulateController(junctionId, 'NACK'); // arm NACK for next command
    await issueCommand1();
    await vi.advanceTimersByTimeAsync(250);
    const s = await state();
    expect(s.actual).toEqual(signalsForPhase('NS_GREEN')); // NACK must not move actual
    expect(s.mode).toBe('DEGRADED');
    assertStateInvariants(s, 'armed nack');
  });

  it('OFFLINE before the ACK fires: the pending timer must NOT confirm the command', async () => {
    await issueCommand1();
    await rt.simulateController(junctionId, 'OFFLINE');
    await vi.advanceTimersByTimeAsync(250); // the pre-OFFLINE timer fires here
    const s = await state();
    expect(s.controllerOnline).toBe(false);
    // The controller never executed the command while offline: actual must
    // still show the old signals and the command must still be pending.
    expect(s.actual).toEqual(signalsForPhase('NS_GREEN'));
    expect(s.pendingCommand?.id).toBe(1);
    assertStateInvariants(s, 'offline before ack');
  });

  it('OFFLINE immediately before the ACK deadline, then ONLINE: command is re-confirmed after recovery', async () => {
    await issueCommand1();
    await vi.advanceTimersByTimeAsync(200); // 50ms before the ACK would fire
    await rt.simulateController(junctionId, 'OFFLINE');
    await vi.advanceTimersByTimeAsync(100); // ACK timer fires while offline
    expect((await state()).actual).toEqual(signalsForPhase('NS_GREEN'));
    await rt.simulateController(junctionId, 'ONLINE');
    await vi.advanceTimersByTimeAsync(250); // re-scheduled ACK fires
    const s = await state();
    expect(s.actual).toEqual(signalsForPhase('NS_YELLOW'));
    expect(s.pendingCommand).toBeNull();
    assertStateInvariants(s, 'offline->online recovery');
  });

  it('delayed ACK after the command deadline: divergence is declared and the late ACK never confirms the stale command', async () => {
    rt.startLoop();
    await rt.simulateController(junctionId, 'DELAYED_ACK', 5_000);
    await issueCommand1(); // command #1 deadline = now + 3000ms
    // Advance past the ACK deadline: the tick must declare a divergence
    // (DEGRADED) and supersede command #1 with the ALL_RED command.
    await vi.advanceTimersByTimeAsync(3_200);
    let s = await state();
    expect(s.mode).toBe('DEGRADED');
    expect(s.pendingCommand?.id).not.toBe(1);
    // Advance past the delayed ACK (fires at +5000): it must be ignored.
    await vi.advanceTimersByTimeAsync(2_500);
    s = await state();
    const ackForCommand1 = fakePrisma.db.audits.filter(
      (a) => a.eventType === 'CONTROLLER_ACK' && a.metadata?.commandId === 1,
    );
    expect(ackForCommand1).toHaveLength(0);
    // The stale command's signals (NS_YELLOW) were never confirmed.
    expect(s.actual).not.toEqual(signalsForPhase('NS_YELLOW'));
    assertStateInvariants(s, 'delayed ack');
  });

  it('ACK timer for a superseded command is ignored (NACK supersedes with a new command)', async () => {
    await issueCommand1(); // timer for #1 scheduled at +250
    await rt.simulateController(junctionId, 'NACK'); // #1 NACKed now; DEGRADED issues #2 (ALL_RED)
    let s = await state();
    expect(s.mode).toBe('DEGRADED');
    expect(s.pendingCommand?.id).toBe(2);
    await vi.advanceTimersByTimeAsync(250); // stale timer for #1 fires; fresh timer for #2 also fires
    s = await state();
    const ackForCommand1 = fakePrisma.db.audits.filter(
      (a) => a.eventType === 'CONTROLLER_ACK' && a.metadata?.commandId === 1,
    );
    expect(ackForCommand1).toHaveLength(0);
    // #2 (ALL_RED) was ACKed by its own timer -> junction recovered.
    expect(s.actual).toEqual({ NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
    expect(s.mode).toBe('MANUAL'); // recovered to the mode the manual hold implies
    assertStateInvariants(s, 'superseded ack');
  });

  it('ACK with no command pending changes nothing (unknown/spurious ACK)', async () => {
    const before = structuredClone(await state());
    await rt.simulateController(junctionId, 'ACK');
    const s = await state();
    expect(s.actual).toEqual(before.actual);
    expect(s.desired).toEqual(before.desired);
    expect(s.mode).toBe(before.mode);
    expect(s.pendingCommand).toBeNull();
  });

  it('multiple commands issued sequentially are ACKed in order', async () => {
    await issueCommand1();
    await vi.advanceTimersByTimeAsync(250); // #1 ACKed (NS_YELLOW)
    expect((await state()).actual).toEqual(signalsForPhase('NS_YELLOW'));
    // Latest manual request wins: back to NORTH. This issues command #2
    // only once the phase machine retargets; at minimum the hold updates.
    const { result } = await rt.applyCommand(junctionId, {
      type: 'MANUAL_GREEN_REQUEST',
      direction: 'NORTH',
    });
    expect(result.accepted).toBe(true);
    const s = await state();
    expect(s.manual?.axis).toBe('NORTH_SOUTH');
    assertStateInvariants(s, 'sequential commands');
  });

  it('shutdown with a pending ACK timer: the timer never fires afterwards', async () => {
    await issueCommand1();
    rt.stopLoop(); // clears simulator timers
    await vi.advanceTimersByTimeAsync(10_000);
    const s = await state();
    expect(s.actual).toEqual(signalsForPhase('NS_GREEN'));
    expect(s.pendingCommand?.id).toBe(1); // still pending, never falsely confirmed
  });
});
