import { useState } from 'react';
import type { FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiError, login } from '../lib/api';

export default function Login() {
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(username.trim(), password);
      navigate('/');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Login failed. Is the API server running?');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={submit}>
        <div className="brand brand-center">
          <div className="brand-mark">FF</div>
          <div>
            <div className="brand-name">FactoryFlow</div>
            <div className="brand-sub">Traffic & Bay Interlock System</div>
          </div>
        </div>
        <h2>Sign in</h2>
        {error && <div className="alert alert-error">{error}</div>}
        <label>
          Username
          <input value={username} onChange={(e) => setUsername(e.target.value)} required autoFocus />
        </label>
        <label>
          Password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        <button className="btn btn-primary w-full" disabled={busy} type="submit">
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        <div className="demo-box">
          <strong>Demo accounts</strong>
          <div>admin / admin123 — full access</div>
          <div>operator / operator123 — can create vehicles & run traffic, cannot edit/delete vehicles</div>
        </div>
      </form>
    </div>
  );
}
