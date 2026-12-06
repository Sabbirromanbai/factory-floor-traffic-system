import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError, loadSession } from '../lib/api';
import type { Vehicle } from '../lib/api';
import { ErrorBanner, PageHeader, StatusBadge, SuccessBanner } from '../components/ui';

export default function Vehicles() {
  const session = loadSession();
  const isAdmin = session?.user.role === 'ADMIN';

  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [plateNumber, setPlateNumber] = useState('');
  const [type, setType] = useState('Truck');
  const [editing, setEditing] = useState<Vehicle | null>(null);
  const [editPlate, setEditPlate] = useState('');
  const [editType, setEditType] = useState('');

  const load = async () => {
    try {
      setVehicles(await api.get<Vehicle[]>('/api/vehicles'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load vehicles');
    }
  };

  useEffect(() => {
    load();
  }, []);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    try {
      await api.post('/api/vehicles', { plateNumber, type });
      setPlateNumber('');
      setSuccess('Vehicle created.');
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create vehicle');
    }
  };

  const startEdit = (v: Vehicle) => {
    setEditing(v);
    setEditPlate(v.plateNumber);
    setEditType(v.type);
  };

  const saveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    setError(null);
    setSuccess(null);
    try {
      await api.put(`/api/vehicles/${editing.id}`, { plateNumber: editPlate, type: editType });
      setEditing(null);
      setSuccess('Vehicle updated.');
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to update vehicle');
    }
  };

  const remove = async (v: Vehicle) => {
    if (!window.confirm(`Delete vehicle ${v.plateNumber}?`)) return;
    setError(null);
    setSuccess(null);
    try {
      await api.del(`/api/vehicles/${v.id}`);
      setSuccess('Vehicle deleted.');
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to delete vehicle');
    }
  };

  return (
    <div>
      <PageHeader
        title="Vehicle Management"
        subtitle={isAdmin ? 'Admin: full CRUD access' : 'Operator: you can register new vehicles (edit/delete is admin-only)'}
      />
      <ErrorBanner message={error} />
      <SuccessBanner message={success} />

      <form className="card form-inline" onSubmit={create}>
        <h3>Register a vehicle</h3>
        <div className="form-row">
          <label>
            Plate number
            <input
              value={plateNumber}
              onChange={(e) => setPlateNumber(e.target.value)}
              placeholder="e.g. DHA-1234"
              required
            />
          </label>
          <label>
            Type
            <select value={type} onChange={(e) => setType(e.target.value)}>
              <option>Truck</option>
              <option>Van</option>
              <option>Pickup</option>
              <option>Forklift Carrier</option>
              <option>Container Lorry</option>
            </select>
          </label>
          <button className="btn btn-primary" type="submit">Add vehicle</button>
        </div>
      </form>

      {editing && (
        <form className="card form-inline" onSubmit={saveEdit}>
          <h3>Edit vehicle #{editing.id}</h3>
          <div className="form-row">
            <label>
              Plate number
              <input value={editPlate} onChange={(e) => setEditPlate(e.target.value)} required />
            </label>
            <label>
              Type
              <input value={editType} onChange={(e) => setEditType(e.target.value)} required />
            </label>
            <button className="btn btn-primary" type="submit">Save</button>
            <button className="btn" type="button" onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </form>
      )}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>ID</th>
              <th>Plate number</th>
              <th>Type</th>
              <th>Status</th>
              {isAdmin && <th>Actions</th>}
            </tr>
          </thead>
          <tbody>
            {vehicles.map((v) => (
              <tr key={v.id}>
                <td>{v.id}</td>
                <td><strong>{v.plateNumber}</strong></td>
                <td>{v.type}</td>
                <td><StatusBadge value={v.status} /></td>
                {isAdmin && (
                  <td className="actions">
                    <button className="btn btn-sm" onClick={() => startEdit(v)}>Edit</button>
                    <button className="btn btn-sm btn-danger" onClick={() => remove(v)}>Delete</button>
                  </td>
                )}
              </tr>
            ))}
            {vehicles.length === 0 && (
              <tr><td colSpan={isAdmin ? 5 : 4} className="muted">No vehicles yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
