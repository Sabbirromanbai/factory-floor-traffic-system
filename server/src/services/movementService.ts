import { AuditLog, Bay, Gate, Prisma, Vehicle, VehicleMovement } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AppError, conflict, notFound } from '../lib/errors';

type Tx = Prisma.TransactionClient;

type AuditInput = {
  action: string;
  details?: string;
  vehicleId?: number;
  gateId?: number;
  bayId?: number;
  userId?: number;
};

function writeAudit(tx: Tx | typeof prisma, input: AuditInput): Promise<AuditLog> {
  return (tx as Tx).auditLog.create({ data: input });
}

/** The vehicle's single active (IN_PROGRESS) movement, if any — Rule 7. */
async function findActiveMovement(
  client: Tx | typeof prisma,
  vehicleId: number,
): Promise<VehicleMovement | null> {
  return (client as Tx).vehicleMovement.findFirst({
    where: { vehicleId, movementStatus: 'IN_PROGRESS' },
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * Record a rejected gate entry/exit attempt: a REJECTED movement row plus an
 * audit entry (Rule 9), then throw the 409 the caller should receive.
 */
async function rejectMovement(opts: {
  vehicle: Vehicle;
  gate: Gate;
  direction: 'IN' | 'OUT';
  action: string;
  code: string;
  reason: string;
  userId?: number;
}): Promise<never> {
  const { vehicle, gate, direction, action, code, reason, userId } = opts;
  await prisma.$transaction(async (tx) => {
    await tx.vehicleMovement.create({
      data: {
        vehicleId: vehicle.id,
        gateId: gate.id,
        direction,
        movementStatus: 'REJECTED',
        entryTime: direction === 'IN' ? new Date() : undefined,
        exitTime: direction === 'OUT' ? new Date() : undefined,
        rejectReason: reason,
      },
    });
    await writeAudit(tx, {
      action,
      details: reason,
      vehicleId: vehicle.id,
      gateId: gate.id,
      userId,
    });
  });
  throw conflict(code, reason);
}

/* ------------------------------------------------------------------ */
/*  Gate ENTRY                                                         */
/* ------------------------------------------------------------------ */
export async function vehicleEntry(vehicleId: number, gateId: number, userId?: number) {
  const vehicle = await prisma.vehicle.findUnique({ where: { id: vehicleId } });
  if (!vehicle) throw notFound('Vehicle');
  const gate = await prisma.gate.findUnique({ where: { id: gateId } });
  if (!gate) throw notFound('Gate');

  // Rule 1 + gate direction: only an OPEN ENTRY gate lets vehicles in.
  if (gate.type !== 'ENTRY') {
    await rejectMovement({
      vehicle, gate, direction: 'IN', action: 'GATE_ENTRY_REJECTED',
      code: 'WRONG_GATE_TYPE', reason: `Gate "${gate.name}" is an EXIT gate and cannot be used for entry`,
      userId,
    });
  }
  if (gate.status !== 'OPEN') {
    await rejectMovement({
      vehicle, gate, direction: 'IN', action: 'GATE_ENTRY_REJECTED',
      code: 'GATE_CLOSED', reason: `Gate "${gate.name}" is CLOSED`,
      userId,
    });
  }
  // Rules 4 + 7: no second check-in while a movement is active.
  const existing = await findActiveMovement(prisma, vehicleId);
  if (existing || vehicle.status !== 'OUTSIDE') {
    await rejectMovement({
      vehicle, gate, direction: 'IN', action: 'GATE_ENTRY_REJECTED',
      code: 'ALREADY_INSIDE',
      reason: `Vehicle ${vehicle.plateNumber} is already inside the factory (active movement #${existing?.id ?? 'n/a'}) and must be checked out first`,
      userId,
    });
  }

  // Atomic: create the movement + flip the vehicle status in one transaction.
  return prisma.$transaction(async (tx) => {
    const raced = await findActiveMovement(tx, vehicleId);
    if (raced) {
      throw conflict('ALREADY_INSIDE', `Vehicle ${vehicle.plateNumber} already has an active movement`);
    }
    const movement = await tx.vehicleMovement.create({
      data: {
        vehicleId,
        gateId,
        direction: 'IN',
        movementStatus: 'IN_PROGRESS',
        entryTime: new Date(),
      },
      include: { vehicle: true, gate: true, bay: true },
    });
    await tx.vehicle.update({ where: { id: vehicleId }, data: { status: 'INSIDE' } });
    await writeAudit(tx, {
      action: 'GATE_ENTRY',
      details: `Vehicle ${vehicle.plateNumber} entered through gate "${gate.name}"`,
      vehicleId, gateId, userId,
    });
    return movement;
  });
}

/* ------------------------------------------------------------------ */
/*  Gate EXIT                                                          */
/* ------------------------------------------------------------------ */
export async function vehicleExit(vehicleId: number, gateId: number, userId?: number) {
  const vehicle = await prisma.vehicle.findUnique({ where: { id: vehicleId } });
  if (!vehicle) throw notFound('Vehicle');
  const gate = await prisma.gate.findUnique({ where: { id: gateId } });
  if (!gate) throw notFound('Gate');

  if (gate.type !== 'EXIT') {
    await rejectMovement({
      vehicle, gate, direction: 'OUT', action: 'GATE_EXIT_REJECTED',
      code: 'WRONG_GATE_TYPE', reason: `Gate "${gate.name}" is an ENTRY gate and cannot be used for exit`,
      userId,
    });
  }
  if (gate.status !== 'OPEN') {
    await rejectMovement({
      vehicle, gate, direction: 'OUT', action: 'GATE_EXIT_REJECTED',
      code: 'GATE_CLOSED', reason: `Gate "${gate.name}" is CLOSED`,
      userId,
    });
  }

  const active = await findActiveMovement(prisma, vehicleId);
  if (!active) {
    // Edge case: exit without a corresponding entry.
    await rejectMovement({
      vehicle, gate, direction: 'OUT', action: 'GATE_EXIT_REJECTED',
      code: 'NO_ACTIVE_ENTRY',
      reason: `Vehicle ${vehicle.plateNumber} has no active entry record and cannot exit`,
      userId,
    });
  }
  if (active!.bayId) {
    throw conflict(
      'VEHICLE_AT_BAY',
      `Vehicle ${vehicle.plateNumber} is still assigned to a bay. Release the bay before exit.`,
    );
  }

  return prisma.$transaction(async (tx) => {
    const movement = await tx.vehicleMovement.update({
      where: { id: active!.id },
      data: { exitTime: new Date(), movementStatus: 'COMPLETED' },
      include: { vehicle: true, gate: true, bay: true },
    });
    await tx.vehicle.update({ where: { id: vehicleId }, data: { status: 'OUTSIDE' } });
    await writeAudit(tx, {
      action: 'GATE_EXIT',
      details: `Vehicle ${vehicle.plateNumber} exited through gate "${gate.name}"`,
      vehicleId, gateId, userId,
    });
    return movement;
  });
}

/* ------------------------------------------------------------------ */
/*  Bay ASSIGN — occupancy updated atomically with the movement (Rule 3)*/
/* ------------------------------------------------------------------ */
export async function assignBay(vehicleId: number, bayId: number, userId?: number) {
  const vehicle = await prisma.vehicle.findUnique({ where: { id: vehicleId } });
  if (!vehicle) throw notFound('Vehicle');
  const bay = await prisma.bay.findUnique({ where: { id: bayId } });
  if (!bay) throw notFound('Bay');

  const active = await findActiveMovement(prisma, vehicleId);
  if (!active) {
    throw conflict('NOT_INSIDE', `Vehicle ${vehicle.plateNumber} is not inside the factory. Log a gate entry first.`);
  }
  if (active.bayId) {
    throw conflict('ALREADY_AT_BAY', `Vehicle ${vehicle.plateNumber} is already assigned to a bay`);
  }
  // Rule 6: maintenance bays take no vehicles.
  if (bay.status === 'MAINTENANCE') {
    await writeAudit(prisma, {
      action: 'BAY_ASSIGN_REJECTED',
      details: `Bay ${bay.bayNumber} is under MAINTENANCE`,
      vehicleId, bayId, userId,
    });
    throw conflict('BAY_MAINTENANCE', `Bay ${bay.bayNumber} is under MAINTENANCE and cannot accept vehicles`);
  }
  // Rule 2: bay must be AVAILABLE with free capacity.
  if (bay.status !== 'AVAILABLE' || bay.currentOccupancy >= bay.capacity) {
    await writeAudit(prisma, {
      action: 'BAY_ASSIGN_REJECTED',
      details: `Bay ${bay.bayNumber} is full (${bay.currentOccupancy}/${bay.capacity})`,
      vehicleId, bayId, userId,
    });
    throw conflict('BAY_FULL', `Bay ${bay.bayNumber} is full (${bay.currentOccupancy}/${bay.capacity})`);
  }

  return prisma.$transaction(async (tx) => {
    const freshBay = await tx.bay.findUnique({ where: { id: bayId } });
    if (!freshBay) throw notFound('Bay');
    if (freshBay.status === 'MAINTENANCE') {
      throw conflict('BAY_MAINTENANCE', `Bay ${freshBay.bayNumber} is under MAINTENANCE`);
    }
    // Compare-and-swap increment: only succeeds if occupancy is still the
    // value we read and below capacity — a concurrent request that already
    // took the last slot makes this update match 0 rows and aborts the
    // transaction, so occupancy can never exceed capacity (Rule 3).
    const incremented = await tx.bay.updateMany({
      where: { id: bayId, currentOccupancy: freshBay.currentOccupancy },
      data: { currentOccupancy: { increment: 1 } },
    });
    if (incremented.count === 0 || freshBay.currentOccupancy >= freshBay.capacity) {
      throw conflict('BAY_FULL', `Bay ${freshBay.bayNumber} no longer has free capacity`);
    }
    const newOccupancy = freshBay.currentOccupancy + 1;
    if (newOccupancy >= freshBay.capacity) {
      await tx.bay.update({ where: { id: bayId }, data: { status: 'OCCUPIED' } });
    }
    const movement = await tx.vehicleMovement.update({
      where: { id: active.id },
      data: { bayId },
      include: { vehicle: true, gate: true, bay: true },
    });
    await tx.vehicle.update({ where: { id: vehicleId }, data: { status: 'AT_BAY' } });
    await writeAudit(tx, {
      action: 'BAY_ASSIGNED',
      details: `Vehicle ${vehicle.plateNumber} assigned to bay ${freshBay.bayNumber} (occupancy ${newOccupancy}/${freshBay.capacity})`,
      vehicleId, bayId, userId,
    });
    return movement;
  });
}

/* ------------------------------------------------------------------ */
/*  Bay RELEASE                                                        */
/* ------------------------------------------------------------------ */
export async function releaseBay(vehicleId: number, bayId: number | undefined, userId?: number) {
  const vehicle = await prisma.vehicle.findUnique({ where: { id: vehicleId } });
  if (!vehicle) throw notFound('Vehicle');

  const active = await findActiveMovement(prisma, vehicleId);
  if (!active || !active.bayId) {
    throw conflict('NOT_AT_BAY', `Vehicle ${vehicle.plateNumber} is not assigned to any bay`);
  }
  if (bayId !== undefined && bayId !== active.bayId) {
    throw conflict('BAY_MISMATCH', `Vehicle ${vehicle.plateNumber} is assigned to a different bay`);
  }
  const targetBayId = active.bayId;

  return prisma.$transaction(async (tx) => {
    const bay = await tx.bay.findUnique({ where: { id: targetBayId } });
    if (!bay) throw notFound('Bay');
    // Compare-and-swap decrement; occupancy can never go negative (Rule 3).
    const decremented = await tx.bay.updateMany({
      where: { id: targetBayId, currentOccupancy: bay.currentOccupancy },
      data: { currentOccupancy: { decrement: 1 } },
    });
    if (decremented.count === 0 || bay.currentOccupancy <= 0) {
      throw conflict('OCCUPANCY_ERROR', `Bay ${bay.bayNumber} occupancy is inconsistent`);
    }
    if (bay.status === 'OCCUPIED') {
      await tx.bay.update({ where: { id: targetBayId }, data: { status: 'AVAILABLE' } });
    }
    const movement = await tx.vehicleMovement.update({
      where: { id: active.id },
      data: { bayId: null },
      include: { vehicle: true, gate: true, bay: true },
    });
    await tx.vehicle.update({ where: { id: vehicleId }, data: { status: 'INSIDE' } });
    await writeAudit(tx, {
      action: 'BAY_RELEASED',
      details: `Vehicle ${vehicle.plateNumber} released from bay ${bay.bayNumber} (occupancy ${bay.currentOccupancy - 1}/${bay.capacity})`,
      vehicleId, bayId: targetBayId, userId,
    });
    return movement;
  });
}

export type { Bay, Gate };
export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
