import { expect, it } from 'vitest';
import { startReportServer } from '../src/report-server.js';

it('refuses a non-loopback listener', async () => {
  await expect(startReportServer({ stateDir: '.', host: '0.0.0.0', port: 0 })).rejects.toThrow(/loopback/);
});

it('accepts local health requests but rejects foreign origins and encoded paths', async () => {
  const app = await startReportServer({ stateDir: '.', port: 0 });
  try {
    expect((await fetch(app.baseUrl + '/api/health')).status).toBe(200);
    expect((await fetch(app.baseUrl + '/reports/a%2Fb')).status).toBe(400);
    expect((await fetch(app.baseUrl + '/api/replay/sample', {
      method: 'POST', headers: { Origin: 'https://example.org' },
    })).status).toBe(403);
  } finally {
    await app.close();
  }
});
