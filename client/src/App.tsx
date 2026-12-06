import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { Layout } from './components/ui';
import Console from './pages/Console';
import History from './pages/History';

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<Console />} />
          <Route path="/history" element={<History />} />
        </Route>
      </Routes>
    </BrowserRouter>
  );
}
