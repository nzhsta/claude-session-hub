import fs from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { tempDir } from './helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setup() {
  const dataDir = await tempDir('api');
  const built = await buildApp({ dataDir, startBackground: false, webDir: dataDir });
  cleanups.push(async () => {
    await built.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  return built;
}

describe('local API boundary', () => {
  it('rejects non-loopback hosts, including DNS-rebinding style requests', async () => {
    const { app } = await setup();
    const res = await app.inject({ method: 'GET', url: '/api/bootstrap', headers: { host: 'evil.example' } });
    expect(res.statusCode).toBe(403);
    const ok = await app.inject({ method: 'GET', url: '/api/bootstrap', headers: { host: '127.0.0.1:4317' } });
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body).token).toMatch(/^[0-9a-f]{48}$/);
  });

  it('requires the per-launch token for reads and writes, and rejects foreign origins', async () => {
    const { app, token } = await setup();
    const noToken = await app.inject({ method: 'GET', url: '/api/sessions' });
    expect(noToken.statusCode).toBe(403);
    const withToken = await app.inject({ method: 'GET', url: '/api/sessions', headers: { 'x-app-token': token } });
    expect(withToken.statusCode).toBe(200);
    expect(JSON.parse(withToken.body).items).toEqual([]);

    const write = await app.inject({ method: 'POST', url: '/api/batch', payload: { action: 'archive', ids: [] } });
    expect(write.statusCode).toBe(403);
    const foreign = await app.inject({
      method: 'POST',
      url: '/api/batch',
      headers: { 'x-app-token': token, origin: 'http://evil.example' },
      payload: { action: 'archive', ids: [] },
    });
    expect(foreign.statusCode).toBe(403);
    const allowed = await app.inject({
      method: 'POST',
      url: '/api/batch',
      headers: { 'x-app-token': token, origin: 'http://127.0.0.1:5173' },
      payload: { action: 'archive', ids: [] },
    });
    expect(allowed.statusCode).toBe(200);
  });

  it('rejects malformed settings changes and validates folders without creating residue', async () => {
    const { app, token, services } = await setup();
    const headers = { 'x-app-token': token };
    const bad = await app.inject({ method: 'PUT', url: '/api/settings', headers, payload: { scanRoots: [] } });
    expect(bad.statusCode).toBe(400);
    const folder = await services.scanner.withLock(async () => null);
    expect(folder).toBeNull();

    const dir = await tempDir('folder');
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const res = await app.inject({ method: 'POST', url: '/api/folders/validate', headers, payload: { path: dir } });
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body);
    expect(data.exists).toBe(true);
    expect(data.writable).toBe(true);
    expect(data.problem).toBeNull();
    const left = (await fs.readdir(dir)).filter((n) => n.startsWith('.claude-hub-write-test'));
    expect(left).toEqual([]);
  });
});
