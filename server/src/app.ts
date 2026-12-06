import express from 'express';
import cors from 'cors';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import junctionRoutes from './routes/junctions';
import telemetryRoutes from './routes/telemetry';
import controllerRoutes from './routes/controller';

const app = express();

app.use(cors());
app.use(express.json());

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

// V3 brief: the REST transport layer. No authentication scheme is specified
// in the brief (telemetry comes from machines/sensors), so the API is open
// on the plant's internal network — see README "Assumptions".
app.use('/api/junctions', junctionRoutes);
app.use('/api/telemetry', telemetryRoutes);
app.use('/api/controller', controllerRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
