export type DirectionName = 'NORTH' | 'SOUTH' | 'EAST' | 'WEST';
export type SignalState = 'GREEN' | 'YELLOW' | 'RED';
export type JunctionMode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED' | 'FAIL_SAFE';
export type VehicleType = 'EMERGENCY' | 'TRUCK' | 'FORKLIFT' | 'EMPLOYEE_VEHICLE';

export interface DirectionState {
  direction: DirectionName;
  desiredSignal: SignalState;
  actualSignal: SignalState;
  queueCount: number;
  vehicles: { vehicleId: string; vehicleType: VehicleType; waitingSeconds: number }[];
  waitingSeconds: number;
}

export interface JunctionState {
  id: number;
  name: string;
  mode: JunctionMode;
  phase: string;
  currentGreenAxis: 'NORTH_SOUTH' | 'EAST_WEST';
  targetAxis: 'NORTH_SOUTH' | 'EAST_WEST' | null;
  phaseEndsAt: string | null;
  desiredSignals: Record<DirectionName, SignalState>;
  actualSignals: Record<DirectionName, SignalState>;
  /** Whether actualSignals are controller-confirmed as the CURRENT
   *  physical state. When false they are the last confirmed values
   *  (stale) — e.g. after a restart, divergence or OFFLINE — and must
   *  not be presented as the live physical state. */
  actualConfirmed: boolean;
  actualStatus: 'CONFIRMED' | 'UNCONFIRMED';
  inSync: boolean;
  directions: DirectionState[];
  scores: { NORTH_SOUTH: number; EAST_WEST: number };
  controller: {
    status: 'ONLINE' | 'OFFLINE';
    pendingCommand: { id: number; sentAt: string; deadline: string } | null;
    lastAckAt: string | null;
  };
  manual: { axis: string; direction: DirectionName; expiresAt: string } | null;
  emergency: { direction: DirectionName; vehicleId: string; since: string } | null;
  degradedReason: string | null;
  updatedAt: string;
}

export interface AuditEntry {
  id: number;
  eventType: string;
  direction: DirectionName | null;
  mode: JunctionMode | null;
  vehicleId: string | null;
  details: string | null;
  createdAt: string;
}

export interface HistoryResponse {
  junctionId: number;
  total: number;
  limit: number;
  offset: number;
  entries: AuditEntry[];
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  let res: Response;
  try {
    res = await fetch(path, { ...options, headers });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', 'Cannot reach the backend server');
  }
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = body?.error;
    throw new ApiError(
      res.status,
      err?.code ?? 'ERROR',
      err?.message ?? `Request failed (${res.status})`,
    );
  }
  return body as T;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, data?: unknown) =>
    request<T>(path, { method: 'POST', body: data ? JSON.stringify(data) : undefined }),
};

export const DIRECTIONS: DirectionName[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
