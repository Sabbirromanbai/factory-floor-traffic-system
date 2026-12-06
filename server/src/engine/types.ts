/**
 * Domain types for the junction signal engine.
 *
 * This module (and engine.ts) is deliberately framework-agnostic: it imports
 * nothing from Express, Prisma or Node timers, so the state machine can be
 * unit-tested without HTTP or a database. Time is always passed in as an
 * epoch-milliseconds number by the caller.
 */

export type DirectionName = 'NORTH' | 'SOUTH' | 'EAST' | 'WEST';
export type Axis = 'NORTH_SOUTH' | 'EAST_WEST';

/** Signal shown for one direction. ALL_RED is a junction phase, not a lamp:
 *  during ALL_RED every direction's signal is RED. */
export type SignalState = 'GREEN' | 'YELLOW' | 'RED';

export type PhaseName = 'NS_GREEN' | 'NS_YELLOW' | 'ALL_RED' | 'EW_GREEN' | 'EW_YELLOW';

export type JunctionMode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED' | 'FAIL_SAFE';

export type VehicleType = 'EMERGENCY' | 'TRUCK' | 'FORKLIFT' | 'EMPLOYEE_VEHICLE';

export type TelemetryKind = 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';

export const DIRECTIONS: DirectionName[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];

export const AXIS_DIRECTIONS: Record<Axis, [DirectionName, DirectionName]> = {
  NORTH_SOUTH: ['NORTH', 'SOUTH'],
  EAST_WEST: ['EAST', 'WEST'],
};

export function axisOf(direction: DirectionName): Axis {
  return direction === 'NORTH' || direction === 'SOUTH' ? 'NORTH_SOUTH' : 'EAST_WEST';
}

export function otherAxis(axis: Axis): Axis {
  return axis === 'NORTH_SOUTH' ? 'EAST_WEST' : 'NORTH_SOUTH';
}

/** Scheduling priority weights per vehicle type (EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE). */
export const PRIORITY_WEIGHT: Record<VehicleType, number> = {
  EMERGENCY: 40,
  TRUCK: 10,
  FORKLIFT: 6,
  EMPLOYEE_VEHICLE: 3,
};

export interface QueuedVehicle {
  vehicleId: string;
  vehicleType: VehicleType;
  /** Server receipt time (epoch ms) — the moment the vehicle joined our queue. */
  arrivedAt: number;
  sequenceNo: number;
}

export interface PendingCommand {
  id: number;
  sentAt: number;
  deadline: number;
  signals: Record<DirectionName, SignalState>;
}

export interface ManualHold {
  axis: Axis;
  direction: DirectionName;
  requestedAt: number;
  expiresAt: number;
}

export interface EmergencyHold {
  direction: DirectionName;
  axis: Axis;
  vehicleId: string;
  since: number;
  /** Mode to restore when the emergency ends (AUTOMATIC, or MANUAL if a manual hold survives). */
  previousMode: JunctionMode;
}

/** Complete, JSON-serialisable engine state for one junction. */
export interface JunctionState {
  name: string;
  mode: JunctionMode;
  phase: PhaseName;
  /** Axis currently holding (or last holding) green. */
  currentGreenAxis: Axis;
  /** During ALL_RED: the axis that goes green when clearance completes. */
  targetAxis: Axis | null;
  phaseEndsAt: number | null;
  greenSince: number | null;
  desired: Record<DirectionName, SignalState>;
  actual: Record<DirectionName, SignalState>;
  /** When set, desired signals are forced to all-RED (DEGRADED / FAIL_SAFE). */
  desiredOverrideAllRed: boolean;
  queues: Record<DirectionName, QueuedVehicle[]>;
  firstWaitingAt: Record<DirectionName, number | null>;
  /** Last applied sequence_no per direction (-1 = none seen). */
  lastSequence: Record<DirectionName, number>;
  pendingCommand: PendingCommand | null;
  commandSeq: number;
  /** Consecutive controller divergences (timeouts / NACKs) since last good ACK. */
  divergenceCount: number;
  controllerOnline: boolean;
  lastAckAt: number | null;
  manual: ManualHold | null;
  emergency: EmergencyHold | null;
  degradedReason: string | null;
  updatedAt: number;
}

export interface EngineConfig {
  yellowMs: number;
  allRedMs: number;
  minGreenMs: number;
  maxGreenMs: number;
  ackTimeoutMs: number;
  manualTimeoutMs: number;
  emergencyTimeoutMs: number;
  starvationThresholdS: number;
}

/** An audit entry the engine wants persisted (runtime fills junctionId/mode). */
export interface AuditDraft {
  eventType: string;
  direction?: DirectionName | null;
  vehicleId?: string | null;
  details: string;
  metadata?: Record<string, unknown>;
}

export interface TelemetryInput {
  kind: TelemetryKind;
  vehicleId: string;
  vehicleType: VehicleType;
  direction: DirectionName;
  sequenceNo: number;
}

export type TelemetryOutcome =
  | 'APPLIED'
  | 'STALE_SEQUENCE'
  | 'ALREADY_QUEUED'
  | 'NOT_QUEUED';

export type CommandInput =
  | { type: 'MANUAL_GREEN_REQUEST'; direction: DirectionName }
  | { type: 'RETURN_TO_AUTOMATIC' };

export interface CommandResult {
  accepted: boolean;
  reason?: string;
}

export type ControllerResponse = 'ACK' | 'NACK' | 'OFFLINE' | 'ONLINE';
