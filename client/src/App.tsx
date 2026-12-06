import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { Layout, RequireAuth } from './components/ui';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Vehicles from './pages/Vehicles';
import GatesBays from './pages/GatesBays';
import Traffic from './pages/Traffic';
import History from './pages/History';
import AuditLogs from './pages/AuditLogs';

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route element={<RequireAuth />}>
          <Route element={<Layout />}>
            <Route path="/" element={<Dashboard />} />
            <Route path="/vehicles" element={<Vehicles />} />
            <Route path="/gates-bays" element={<GatesBays />} />
            <Route path="/traffic" element={<Traffic />} />
            <Route path="/history" element={<History />} />
            <Route path="/audit" element={<AuditLogs />} />
          </Route>
        </Route>
      </Routes>
    </BrowserRouter>
  );
}
