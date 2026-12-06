import 'dotenv/config';
import app from './app';
import { junctionRuntime } from './services/junctionRuntime';

const port = Number(process.env.PORT ?? 4000);

async function main() {
  // Load persisted junction state and run restart recovery BEFORE serving:
  // queues, mode and audit history survive restarts (brief §3D).
  await junctionRuntime.init();
  // The engine's timers live in this loop — never inside HTTP handlers
  // (brief §3B: no blocking sleep in request handlers).
  junctionRuntime.startLoop();

  app.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`Factory Interlock API (V3 junction system) listening on http://localhost:${port}`);
  });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Failed to start server:', err);
  process.exit(1);
});
