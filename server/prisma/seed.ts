import 'dotenv/config';
import { PrismaClient, Prisma } from '@prisma/client';
import { JunctionEngine } from '../src/engine/engine';
import { loadEngineConfig } from '../src/config';
import type { AuditDraft, JunctionState } from '../src/engine/types';

const prisma = new PrismaClient();

/**
 * Seed: create the default "Junction A" (the brief's context default —
 * created through the same engine initial state as any API-created
 * junction, never hardcoded in the engine) plus a small amount of live
 * traffic so the operator console shows a working junction immediately.
 */
async function main() {
  await prisma.junctionAuditLog.deleteMany();
  await prisma.telemetryEvent.deleteMany();
  await prisma.junction.deleteMany();

  const engine = new JunctionEngine(loadEngineConfig());
  const now = Date.now();
  const state: JunctionState = engine.createInitialState('Junction A', now);
  const audits: AuditDraft[] = [
    {
      eventType: 'JUNCTION_CREATED',
      details: 'Junction "Junction A" created by seed (the plant default; junctions are created dynamically, never hardcoded)',
    },
  ];

  // A truck waiting on NORTH and a forklift on EAST, applied through the
  // real engine so queues/sequence tracking are exactly as if the sensors
  // had reported them.
  const arrivals = [
    { kind: 'VEHICLE_ARRIVED' as const, vehicleId: 'TRK-101', vehicleType: 'TRUCK' as const, direction: 'NORTH' as const, sequenceNo: 1 },
    { kind: 'VEHICLE_ARRIVED' as const, vehicleId: 'FRK-207', vehicleType: 'FORKLIFT' as const, direction: 'EAST' as const, sequenceNo: 1 },
    { kind: 'VEHICLE_ARRIVED' as const, vehicleId: 'EMP-330', vehicleType: 'EMPLOYEE_VEHICLE' as const, direction: 'NORTH' as const, sequenceNo: 2 },
  ];
  for (const a of arrivals) {
    const { audits: applied } = engine.applyTelemetry(state, a, now);
    audits.push(...applied);
  }

  const junction = await prisma.junction.create({
    data: {
      name: state.name,
      mode: state.mode,
      phase: state.phase,
      controllerStatus: 'ONLINE',
      state: state as unknown as Prisma.InputJsonValue,
    },
  });

  await prisma.junctionAuditLog.createMany({
    data: audits.map((a) => ({
      junctionId: junction.id,
      eventType: a.eventType,
      direction: a.direction ?? null,
      mode: state.mode,
      vehicleId: a.vehicleId ?? null,
      details: a.details,
      metadata: (a.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
    })),
  });

  for (const [i, a] of arrivals.entries()) {
    await prisma.telemetryEvent.create({
      data: {
        eventId: `seed-event-${i + 1}`,
        junctionId: junction.id,
        vehicleId: a.vehicleId,
        vehicleType: a.vehicleType,
        direction: a.direction,
        kind: a.kind,
        sequenceNo: a.sequenceNo,
        eventTimestamp: new Date(now),
        outcome: 'APPLIED',
      },
    });
  }

  console.log(`Seed complete: ${junction.name} (id ${junction.id})`);
  console.log('  Queues: NORTH = TRK-101 (TRUCK), EMP-330 (EMPLOYEE_VEHICLE); EAST = FRK-207 (FORKLIFT)');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
