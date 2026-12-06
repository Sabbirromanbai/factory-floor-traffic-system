import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { Bay, Gate, Movement, Vehicle } from '../lib/api';
import { ErrorBanner, fmtTime, PageHeader, StatusBadge } from '../components/ui';

export default function History() {
  const [movements, setMovements] = useState<Movement[]>([]);
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [gates, setGates] = useState<Gate[]>([]);
  const [bays, setBays] = useState<Bay[]>([]);
  const [error, setError] = useState<string | null>(null);

  const [fVehicle, setFVehicle] = useState('');
  const [fGate, setFGate] = useState('');
  const [fBay, setFBay] = useState('');
  const [fDate, setFDate] = useState('');
  const [timelineVehicle, setTimelineVehicle] = useState('');
  const [timeline, setTimeline] = useState<Movement[] | null>(null);

  const load = async () => {
    try {
      const params = new URLSearchParams();
      if (fVehicle) params.set('vehicleId', fVehicle);
      if (fGate) params.set('gateId', fGate);
      if (fBay) params.set('bayId', fBay);
      if (fDate) params.set('date', fDate);
      const [m, v, g, b] = await Promise.all([
        api.get<Movement[]>(`/api/movements?${params.toString()}`),
        api.get<Vehicle[]>('/api/vehicles'),
        api.get<Gate[]>('/api/gates'),
        api.get<Bay[]>('/api/bays'),
      ]);
      setMovements(m);
      setVehicles(v);
      setGates(g);
      setBays(b);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load movements');
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fVehicle, fGate, fBay, fDate]);

  const loadTimeline = async () => {
    if (!timelineVehicle) return;
    try {
      setTimeline(await api.get<Movement[]>(`/api/movements/vehicle/${timelineVehicle}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load timeline');
    }
  };

  return (
    <div>
      <PageHeader title="Vehicle Movement History" subtitle="Every recorded movement, including rejected attempts" />
      <ErrorBanner message={error} />

      <div className="card form-inline">
        <div className="form-row">
          <label>
            Vehicle
            <select value={fVehicle} onChange={(e) => setFVehicle(e.target.value)}>
              <option value="">All vehicles</option>
              {vehicles.map((v) => <option key={v.id} value={v.id}>{v.plateNumber}</option>)}
            </select>
          </label>
          <label>
            Gate
            <select value={fGate} onChange={(e) => setFGate(e.target.value)}>
              <option value="">All gates</option>
              {gates.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </label>
          <label>
            Bay
            <select value={fBay} onChange={(e) => setFBay(e.target.value)}>
              <option value="">All bays</option>
              {bays.map((b) => <option key={b.id} value={b.id}>{b.bayNumber}</option>)}
            </select>
          </label>
          <label>
            Date
            <input type="date" value={fDate} onChange={(e) => setFDate(e.target.value)} />
          </label>
          <button className="btn" onClick={() => { setFVehicle(''); setFGate(''); setFBay(''); setFDate(''); }}>
            Clear filters
          </button>
        </div>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>ID</th>
              <th>Vehicle</th>
              <th>Gate</th>
              <th>Bay</th>
              <th>Direction</th>
              <th>Entry time</th>
              <th>Exit time</th>
              <th>Status</th>
              <th>Reject reason</th>
            </tr>
          </thead>
          <tbody>
            {movements.map((m) => (
              <tr key={m.id}>
                <td>#{m.id}</td>
                <td><strong>{m.vehicle?.plateNumber ?? m.vehicleId}</strong></td>
                <td>{m.gate?.name ?? '—'}</td>
                <td>{m.bay?.bayNumber ?? '—'}</td>
                <td><StatusBadge value={m.direction} /></td>
                <td>{fmtTime(m.entryTime)}</td>
                <td>{fmtTime(m.exitTime)}</td>
                <td><StatusBadge value={m.movementStatus} /></td>
                <td className="muted">{m.rejectReason ?? '—'}</td>
              </tr>
            ))}
            {movements.length === 0 && (
              <tr><td colSpan={9} className="muted">No movements match the filters.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <h2 className="section-title">Vehicle timeline</h2>
      <div className="card form-inline">
        <div className="form-row">
          <label>
            Vehicle
            <select value={timelineVehicle} onChange={(e) => setTimelineVehicle(e.target.value)}>
              <option value="">— choose a vehicle —</option>
              {vehicles.map((v) => <option key={v.id} value={v.id}>{v.plateNumber}</option>)}
            </select>
          </label>
          <button className="btn btn-primary" onClick={loadTimeline} disabled={!timelineVehicle}>
            Show timeline
          </button>
        </div>
        {timeline && (
          <ol className="timeline">
            {timeline.map((m) => (
              <li key={m.id}>
                <span className="timeline-dot" />
                <div>
                  <strong>Movement #{m.id}</strong> · <StatusBadge value={m.movementStatus} />{' '}
                  <span className="muted">
                    gate {m.gate?.name ?? '—'} · bay {m.bay?.bayNumber ?? '—'} · in {fmtTime(m.entryTime)} · out {fmtTime(m.exitTime)}
                    {m.rejectReason ? ` · rejected: ${m.rejectReason}` : ''}
                  </span>
                </div>
              </li>
            ))}
            {timeline.length === 0 && <li className="muted">No movements recorded for this vehicle.</li>}
          </ol>
        )}
      </div>
    </div>
  );
}
