import { useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';
import type { Bay, Gate, Movement, Vehicle } from '../lib/api';
import { ErrorBanner, PageHeader, StatusBadge, SuccessBanner } from '../components/ui';

export default function Traffic() {
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [gates, setGates] = useState<Gate[]>([]);
  const [bays, setBays] = useState<Bay[]>([]);
  const [active, setActive] = useState<Movement[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [vehicleId, setVehicleId] = useState<number | ''>('');
  const [gateId, setGateId] = useState<number | ''>('');
  const [bayId, setBayId] = useState<number | ''>('');

  const load = async () => {
    try {
      const [v, g, b, m] = await Promise.all([
        api.get<Vehicle[]>('/api/vehicles'),
        api.get<Gate[]>('/api/gates'),
        api.get<Bay[]>('/api/bays'),
        api.get<Movement[]>('/api/movements?status=IN_PROGRESS'),
      ]);
      setVehicles(v);
      setGates(g);
      setBays(b);
      setActive(m);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load traffic data');
    }
  };

  useEffect(() => {
    load();
  }, []);

  const run = async (fn: () => Promise<unknown>, okMessage: string) => {
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      await fn();
      setSuccess(okMessage);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? `${err.message} (${err.code})` : 'Operation failed');
    } finally {
      setBusy(false);
    }
  };

  const selectedVehicle = vehicles.find((v) => v.id === vehicleId);
  const entryGates = gates.filter((g) => g.type === 'ENTRY');
  const exitGates = gates.filter((g) => g.type === 'EXIT');

  return (
    <div>
      <PageHeader title="Traffic & Movement Control" subtitle="Log gate entries/exits and manage bay assignments — all interlock rules are enforced by the API" />
      <ErrorBanner message={error} />
      <SuccessBanner message={success} />

      <div className="card form-inline">
        <h3>1 · Select a vehicle</h3>
        <div className="form-row">
          <label className="grow">
            Vehicle
            <select value={vehicleId} onChange={(e) => setVehicleId(Number(e.target.value))}>
              <option value="">— choose a vehicle —</option>
              {vehicles.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.plateNumber} ({v.type}) — {v.status}
                </option>
              ))}
            </select>
          </label>
          {selectedVehicle && <StatusBadge value={selectedVehicle.status} />}
        </div>
      </div>

      <div className="two-col">
        <div className="card form-inline">
          <h3>2 · Gate entry / exit</h3>
          <label>
            Gate
            <select value={gateId} onChange={(e) => setGateId(Number(e.target.value))}>
              <option value="">— choose a gate —</option>
              {gates.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name} · {g.type} · {g.status}
                </option>
              ))}
            </select>
          </label>
          <div className="actions">
            <button
              className="btn btn-primary"
              disabled={busy || !vehicleId || !gateId}
              onClick={() => run(() => api.post('/api/movements/entry', { vehicleId, gateId }), 'Entry logged.')}
            >
              Log entry ({entryGates.length} entry gates)
            </button>
            <button
              className="btn"
              disabled={busy || !vehicleId || !gateId}
              onClick={() => run(() => api.post('/api/movements/exit', { vehicleId, gateId }), 'Exit logged.')}
            >
              Log exit ({exitGates.length} exit gates)
            </button>
          </div>
          <p className="muted">Entry is rejected when the gate is closed or the vehicle is already inside. Exit is rejected without an active entry, or while the vehicle is still at a bay.</p>
        </div>

        <div className="card form-inline">
          <h3>3 · Bay assignment</h3>
          <label>
            Bay
            <select value={bayId} onChange={(e) => setBayId(Number(e.target.value))}>
              <option value="">— choose a bay —</option>
              {bays.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.bayNumber} · {b.location} · {b.currentOccupancy}/{b.capacity} · {b.status}
                </option>
              ))}
            </select>
          </label>
          <div className="actions">
            <button
              className="btn btn-primary"
              disabled={busy || !vehicleId || !bayId}
              onClick={() => run(() => api.post('/api/movements/assign-bay', { vehicleId, bayId }), 'Vehicle assigned to bay.')}
            >
              Assign to bay
            </button>
            <button
              className="btn"
              disabled={busy || !vehicleId}
              onClick={() => run(() => api.post('/api/movements/release-bay', { vehicleId }), 'Vehicle released from bay.')}
            >
              Release from bay
            </button>
          </div>
          <p className="muted">Assignment is rejected when the bay is full or under maintenance. Occupancy updates are atomic.</p>
        </div>
      </div>

      <h2 className="section-title">Currently inside the factory</h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Movement</th>
              <th>Vehicle</th>
              <th>Gate</th>
              <th>Bay</th>
              <th>Entered at</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {active.map((m) => (
              <tr key={m.id}>
                <td>#{m.id}</td>
                <td><strong>{m.vehicle?.plateNumber}</strong></td>
                <td>{m.gate?.name ?? '—'}</td>
                <td>{m.bay?.bayNumber ?? '—'}</td>
                <td>{m.entryTime ? new Date(m.entryTime).toLocaleString() : '—'}</td>
                <td><StatusBadge value={m.movementStatus} /></td>
              </tr>
            ))}
            {active.length === 0 && (
              <tr><td colSpan={6} className="muted">No vehicles inside right now.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
