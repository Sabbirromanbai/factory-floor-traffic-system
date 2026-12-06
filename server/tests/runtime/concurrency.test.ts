import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/prisma', async () => {
  const m = await import('../helpers/fakePrisma');
  return { prisma: m.fakePrisma.prisma };
});

import { fakePrisma } from '../helpers/fakePrisma';
import { JunctionRuntime } from '../../src/services/junctionRuntime';
import { TelemetryRecordInput } from '../../src/services/junctionRuntime';
import { assertStateInvariants, totalQueued } from '../helpers/invariants';

/**
 * Phase 6 of the safety audit: concurrency. Operations submitted
 * concurrently must be serialized per junction by the promise-chain
 * actor, producing deterministic results: no lost events, no duplicate
 * application, no negative queues, no divergence between the runtime
 * state and the persisted state.
 */

const T0 = 1_700_000_000_000;

let rt: JunctionRuntime;
let junctionId: number;

function event(
  eventId: string,
  vehicleId: string,
  direction: TelemetryRecordInput['direction'],
  seq: number,
  kind: TelemetryRecordInput['kind'] = 'VEHICLE_ARRIVED',
  vehicleType: TelemetryRecordInput['vehicleType'] = 'TRUCK',
): TelemetryRecordInput {
  return {
    eventId,
    vehicleId,
    vehicleType,
    direction,
    kind,
    sequenceNo: seq,
    eventTimestamp: new Date(),
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  fakePrisma.reset();
  rt = new JunctionRuntime();
  const junction = await rt.createJunction('Concurrency Junction');
  junctionId = junction.id;
});

afterEach(() => {
  rt.stopLoop();
  vi.useRealTimers();
});

describe('concurrency', () => {
  it('20 concurrent arrivals on one junction are all applied exactly once', async () => {
    const directions = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
    const submissions = Array.from({ length: 20 }, (_, i) =>
      rt.applyTelemetry(
        junctionId,
        event(`c-${i}`, `V-${i}`, directions[i % 4], Math.floor(i / 4) + 1),
      ),
    );
    const results = await Promise.all(submissions);
    expect(results.every((r) => r.outcome === 'APPLIED')).toBe(true);
    const s = await rt.getState(junctionId);
    expect(totalQueued(s)).toBe(20);
    for (const d of directions) expect(s.queues[d]).toHaveLength(5);
    expect(fakePrisma.db.telemetry).toHaveLength(20);
    // Runtime state and persisted state agree exactly.
    const row = fakePrisma.db.junctions.find((j) => j.id === junctionId);
    expect(row.state.queues).toEqual(s.queues);
    assertStateInvariants(s, 'concurrent arrivals');
  });

  it('duplicate storm: 8 concurrent copies of one event apply exactly once', async () => {
    const submissions = Array.from({ length: 8 }, () =>
      rt.applyTelemetry(junctionId, event('dup-1', 'V-DUP', 'NORTH', 1)),
    );
    const results = await Promise.all(submissions);
    expect(results.filter((r) => r.outcome === 'APPLIED')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'DUPLICATE')).toHaveLength(7);
    const s = await rt.getState(junctionId);
    expect(s.queues.NORTH).toHaveLength(1);
    expect(fakePrisma.db.telemetry).toHaveLength(1);
    expect(
      fakePrisma.db.audits.filter((a) => a.eventType === 'TELEMETRY_DUPLICATE_IGNORED'),
    ).toHaveLength(7);
    assertStateInvariants(s, 'duplicate storm');
  });

  it('mixed concurrent operations produce the deterministic serialized result', async () => {
    // Submitted "concurrently"; the per-junction chain applies them in
    // submission order, so the net effect is exactly computable.
    const ops = [
      rt.applyTelemetry(junctionId, event('m-1', 'V1', 'NORTH', 1)),
      rt.applyTelemetry(junctionId, event('m-2', 'V2', 'NORTH', 2)),
      rt.applyTelemetry(junctionId, event('m-3', 'V3', 'NORTH', 3)),
      rt.applyTelemetry(junctionId, event('m-4', 'V4', 'NORTH', 4)),
      rt.applyTelemetry(junctionId, event('m-5', 'V5', 'NORTH', 5)),
      rt.applyTelemetry(junctionId, event('m-6', 'V1', 'NORTH', 6, 'VEHICLE_CLEARED')),
      rt.applyTelemetry(junctionId, event('m-7', 'V1', 'NORTH', 7, 'VEHICLE_CLEARED')), // NOT_QUEUED
      rt.applyTelemetry(junctionId, event('m-8', 'V6', 'NORTH', 8)),
      rt.applyCommand(junctionId, { type: 'MANUAL_GREEN_REQUEST', direction: 'NORTH' }),
      rt.simulateController(junctionId, 'OFFLINE'),
      rt.simulateController(junctionId, 'ONLINE'),
    ];
    const results = await Promise.all(ops);
    const telemetryOutcomes = results.slice(0, 8).map((r: any) => r.outcome);
    expect(telemetryOutcomes).toEqual([
      'APPLIED', 'APPLIED', 'APPLIED', 'APPLIED', 'APPLIED',
      'APPLIED', 'NOT_QUEUED', 'APPLIED',
    ]);
    const s = await rt.getState(junctionId);
    expect(s.queues.NORTH.map((v) => v.vehicleId)).toEqual(['V2', 'V3', 'V4', 'V5', 'V6']);
    expect(s.controllerOnline).toBe(true);
    const row = fakePrisma.db.junctions.find((j) => j.id === junctionId);
    expect(row.state.queues.NORTH.map((v: any) => v.vehicleId)).toEqual([
      'V2', 'V3', 'V4', 'V5', 'V6',
    ]);
    assertStateInvariants(s, 'mixed concurrent');
  });

  it('an exception in one queued operation does not break the chain', async () => {
    await rt.applyTelemetry(junctionId, event('x-1', 'V1', 'NORTH', 1));
    fakePrisma.failNextTransaction = true;
    await expect(rt.applyTelemetry(junctionId, event('x-2', 'V2', 'NORTH', 2))).rejects.toThrow();
    // The chain is still alive: subsequent operations process normally.
    const ok = await rt.applyTelemetry(junctionId, event('x-3', 'V3', 'NORTH', 3));
    expect(ok.outcome).toBe('APPLIED');
    const cmd = await rt.applyCommand(junctionId, { type: 'RETURN_TO_AUTOMATIC' });
    expect(cmd.result.accepted).toBe(true);
    const s = await rt.getState(junctionId);
    expect(s.queues.NORTH.map((v) => v.vehicleId)).toEqual(['V1', 'V3']);
    assertStateInvariants(s, 'chain resilience');
  });

  it('two junctions process concurrent load independently and correctly', async () => {
    const other = await rt.createJunction('Second Junction');
    const ops: Promise<unknown>[] = [];
    for (let i = 0; i < 10; i++) {
      ops.push(rt.applyTelemetry(junctionId, event(`a-${i}`, `A-${i}`, 'NORTH', i + 1)));
      ops.push(rt.applyTelemetry(other.id, event(`b-${i}`, `B-${i}`, 'EAST', i + 1)));
    }
    await Promise.all(ops);
    const s1 = await rt.getState(junctionId);
    const s2 = await rt.getState(other.id);
    expect(s1.queues.NORTH).toHaveLength(10);
    expect(s2.queues.EAST).toHaveLength(10);
    expect(totalQueued(s1)).toBe(10);
    expect(totalQueued(s2)).toBe(10);
    assertStateInvariants(s1, 'junction 1');
    assertStateInvariants(s2, 'junction 2');
  });
});
