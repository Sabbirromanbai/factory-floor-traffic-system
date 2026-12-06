import { useCallback, useEffect, useState } from 'react';
import {
  DIRECTIONS,
  api,
  type AuditEntry,
  type HistoryResponse,
  type JunctionState,
} from '../lib/api';
import { ErrorBanner, PageHeader, StatusBadge, fmtTime } from '../components/ui';

const EVENT_TYPES = [
  'JUNCTION_CREATED',
  'TELEMETRY_ARRIVED',
  'TELEMETRY_CLEARED',
  'TELEMETRY_DUPLICATE_IGNORED',
  'TELEMETRY_STALE_IGNORED',
  'PHASE_CHANGED',
  'TRANSITION_RETARGETED',
  'SIGNAL_COMMAND_SENT',
  'CONTROLLER_ACK',
  'CONTROLLER_NACK',
  'CONTROLLER_OFFLINE',
  'CONTROLLER_ONLINE',
  'CONTROLLER_FAULT_ARMED',
  'CONTROLLER_RECOVERED',
  'DIVERGENCE_DETECTED',
  'FAIL_SAFE_ENTERED',
  'RECOVERY_ATTEMPTED',
  'MODE_CHANGED',
  'SCHEDULER_DECISION',
  'COMMAND_RECEIVED',
  'COMMAND_REJECTED',
  'MANUAL_OVERRIDE_SET',
  'MANUAL_OVERRIDE_QUEUED',
  'MANUAL_EXPIRED',
  'EMERGENCY_PREEMPTION',
  'EMERGENCY_ENDED',
  'EMERGENCY_BLOCKED',
  'SYSTEM_RESTART',
];

const MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED', 'FAIL_SAFE'];

/** F5: filterable, immutable audit & event history (server-side filtering). */
export default function History() {
  const [junctions, setJunctions] = useState<JunctionState[]>([]);
  const [junctionId, setJunctionId] = useState<number | null>(null);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [eventType, setEventType] = useState('');
  const [direction, setDirection] = useState('');
  const [mode, setMode] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<JunctionState[]>('/api/junctions')
      .then((list) => {
        setJunctions(list);
        setJunctionId((prev) => prev ?? (list[0]?.id ?? null));
      })
      .catch(() => setError('Cannot reach the backend server'));
  }, []);

  const load = useCallback(async () => {
    if (junctionId === null) return;
    const params = new URLSearchParams({ limit: '200' });
    if (eventType) params.set('eventType', eventType);
    if (direction) params.set('direction', direction);
    if (mode) params.set('mode', mode);
    try {
      const data = await api.get<HistoryResponse>(`/api/junctions/${junctionId}/history?${params}`);
      setEntries(data.entries);
      setTotal(data.total);
      setError(null);
    } catch {
      setError('Cannot reach the backend server');
    }
  }, [junctionId, eventType, direction, mode]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 2000);
    return () => clearInterval(t);
  }, [load]);

  return (
    <div>
      <PageHeader
        title="Audit & Event History"
        subtitle="Immutable backend audit log — every telemetry event, command, signal change and fault, filterable by type, direction and mode"
      />
      <ErrorBanner message={error} />

      <div className="form-row" style={{ marginBottom: '1rem' }}>
        <label style={{ marginBottom: 0 }}>
          Junction
          <select value={junctionId ?? ''} onChange={(e) => setJunctionId(Number(e.target.value))}>
            {junctions.map((j) => (
              <option key={j.id} value={j.id}>{j.name}</option>
            ))}
          </select>
        </label>
        <label style={{ marginBottom: 0 }}>
          Event type
          <select value={eventType} onChange={(e) => setEventType(e.target.value)}>
            <option value="">All types</option>
            {EVENT_TYPES.map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
        </label>
        <label style={{ marginBottom: 0 }}>
          Direction
          <select value={direction} onChange={(e) => setDirection(e.target.value)}>
            <option value="">All directions</option>
            {DIRECTIONS.map((d) => (
              <option key={d} value={d}>{d}</option>
            ))}
          </select>
        </label>
        <label style={{ marginBottom: 0 }}>
          Mode
          <select value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="">All modes</option>
            {MODES.map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
        </label>
      </div>

      <p className="muted">{total} matching entries (auto-refreshes every 2s)</p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Event</th>
              <th>Direction</th>
              <th>Mode</th>
              <th>Vehicle</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td>{fmtTime(e.createdAt)}</td>
                <td><strong>{e.eventType}</strong></td>
                <td>{e.direction ?? '—'}</td>
                <td>{e.mode ? <StatusBadge value={e.mode} /> : '—'}</td>
                <td>{e.vehicleId ?? '—'}</td>
                <td style={{ whiteSpace: 'normal', minWidth: 260 }}>{e.details ?? '—'}</td>
              </tr>
            ))}
            {entries.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">No entries match the current filters.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
