import express from 'express';
import cors from 'cors';
import { basicAuth } from './middleware/auth';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import authRoutes from './routes/auth';
import vehicleRoutes from './routes/vehicles';
import gateRoutes from './routes/gates';
import bayRoutes from './routes/bays';
import movementRoutes from './routes/movements';
import dashboardRoutes from './routes/dashboard';
import auditRoutes from './routes/audit';

const app = express();

app.use(cors());
app.use(express.json());

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

// Login verifies credentials itself; everything else requires Basic auth.
app.use('/api/auth', authRoutes);
app.use('/api', basicAuth);
app.use('/api/vehicles', vehicleRoutes);
app.use('/api/gates', gateRoutes);
app.use('/api/bays', bayRoutes);
app.use('/api/movements', movementRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/audit-logs', auditRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
