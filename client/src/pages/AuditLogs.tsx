import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { AuditLog } from '../lib/api';
import { ErrorBanner, fmtTime, PageHeader } from '../components/ui';

const ACTIONS = [
  'GATE_ENTRY',
  'GATE_EXIT',
  'BAY_ASSIGNED',
  'BAY_RELEASED',
  'GATE_ENTRY_REJECTED',
  'GATE_EXIT_REJECTED',
  'BAY_ASSIGN_REJECTED',
  'VEHICLE_CREATED',
];

export default function AuditLogs() {
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [action, setAction] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const params = new URLSearchParams();
      if (action) params.set('action', action);
      setLogs(await api.get<AuditLog[]>(`/api/audit-logs?${params.toString()}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load audit logs');
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action]);

  return (
    <div>
      <PageHeader title="Audit Log Viewer" subtitle="Immutable trail of every traffic event — including rejected attempts">
        <button className="btn" onClick={load}>Refresh</button>
      </PageHeader>
      <ErrorBanner message={error} />

      <div className="card form-inline">
        <div className="form-row">
          <label>
            Action type
            <select value={action} onChange={(e) => setAction(e.target.value)}>
              <option value="">All actions</option>
              {ACTIONS.map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
          </label>
        </div>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Timestamp</th>
              <th>Action</th>
              <th>Vehicle</th>
              <th>Gate / Bay</th>
              <th>By</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {logs.map((log) => (
              <tr key={log.id}>
                <td>{fmtTime(log.createdAt)}</td>
                <td>
                  <span className={`badge ${log.action.includes('REJECTED') ? 'badge-red' : 'badge-blue'}`}>
                    {log.action}
                  </span>
                </td>
                <td>{log.vehicle?.plateNumber ?? '—'}</td>
                <td>{log.gate?.name ?? log.bay?.bayNumber ?? '—'}</td>
                <td>{log.user?.username ?? '—'}</td>
                <td className="muted">{log.details ?? '—'}</td>
              </tr>
            ))}
            {logs.length === 0 && (
              <tr><td colSpan={6} className="muted">No audit events yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
