export type Role = 'ADMIN' | 'OPERATOR';

export interface User {
  id: number;
  username: string;
  role: Role;
}

export interface Vehicle {
  id: number;
  plateNumber: string;
  type: string;
  status: 'OUTSIDE' | 'INSIDE' | 'AT_BAY';
  createdAt: string;
  updatedAt: string;
}

export interface Gate {
  id: number;
  name: string;
  type: 'ENTRY' | 'EXIT';
  status: 'OPEN' | 'CLOSED';
}

export interface Bay {
  id: number;
  bayNumber: string;
  location: string;
  capacity: number;
  currentOccupancy: number;
  status: 'AVAILABLE' | 'OCCUPIED' | 'MAINTENANCE';
  freeSlots?: number;
  occupancyRate?: number;
}

export interface Movement {
  id: number;
  vehicleId: number;
  gateId: number | null;
  bayId: number | null;
  entryTime: string | null;
  exitTime: string | null;
  direction: 'IN' | 'OUT';
  movementStatus: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'REJECTED';
  rejectReason: string | null;
  createdAt: string;
  vehicle?: Vehicle;
  gate?: Gate | null;
  bay?: Bay | null;
}

export interface DashboardStats {
  totalVehicles: number;
  activeVehicles: number;
  bayOccupancyRate: number;
  totalEntriesToday: number;
  totalExitsToday: number;
  totalBays: number;
  totalCapacity: number;
  totalOccupancy: number;
}

export interface AuditLog {
  id: number;
  action: string;
  details: string | null;
  vehicleId: number | null;
  gateId: number | null;
  bayId: number | null;
  userId: number | null;
  createdAt: string;
  vehicle?: Vehicle | null;
  gate?: Gate | null;
  bay?: Bay | null;
  user?: { id: number; username: string; role: Role } | null;
}

const CREDENTIALS_KEY = 'ffi_credentials';
const USER_KEY = 'ffi_user';

export function saveSession(credentials: string, user: User) {
  localStorage.setItem(CREDENTIALS_KEY, credentials);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function loadSession(): { credentials: string; user: User } | null {
  const credentials = localStorage.getItem(CREDENTIALS_KEY);
  const raw = localStorage.getItem(USER_KEY);
  if (!credentials || !raw) return null;
  try {
    return { credentials, user: JSON.parse(raw) as User };
  } catch {
    return null;
  }
}

export function clearSession() {
  localStorage.removeItem(CREDENTIALS_KEY);
  localStorage.removeItem(USER_KEY);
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
  const session = loadSession();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (session) headers.Authorization = `Basic ${session.credentials}`;

  const res = await fetch(path, { ...options, headers });
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = body?.error;
    throw new ApiError(res.status, err?.code ?? 'ERROR', err?.message ?? `Request failed (${res.status})`);
  }
  return body as T;
}

export async function login(username: string, password: string): Promise<User> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(res.status, body?.error?.code ?? 'ERROR', body?.error?.message ?? 'Login failed');
  }
  const credentials = btoa(`${username}:${password}`);
  saveSession(credentials, body.user as User);
  return body.user as User;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, data?: unknown) =>
    request<T>(path, { method: 'POST', body: data ? JSON.stringify(data) : undefined }),
  put: <T>(path: string, data: unknown) =>
    request<T>(path, { method: 'PUT', body: JSON.stringify(data) }),
  del: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
};
