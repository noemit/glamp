import { databaseUrlKeys } from '../server/database-url.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

describe('owner-only card deletion', { concurrency: false }, () => {
  const envKeys = ['GLAMP_DATA_DIR', 'NODE_ENV', 'VERCEL', ...databaseUrlKeys];
  const savedEnv = new Map(envKeys.map(key => [key, process.env[key]]));
  let dir, server, base;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'glamp-card-delete-'));
    process.env.GLAMP_DATA_DIR = dir;
    process.env.NODE_ENV = 'test';
    delete process.env.VERCEL;
    for (const key of databaseUrlKeys) delete process.env[key];
    const cards = await import('../server/cards.mjs');
    const { imagesRouter } = await import('../server/images.mjs');
    await cards.initStore();
    const app = express();
    app.locals.notifyReview = async () => {};
    // The test role header stands in for real auth.
    app.use((req, _res, next) => { req.role = req.get('x-test-role') ?? 'agent'; next(); });
    app.use('/api/cards', imagesRouter, express.json({ limit: '1mb' }), cards.cardsRouter);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}/api/cards`;
  });

  after(async () => {
    try {
      if (server?.listening) await new Promise((resolve, reject) => {
        server.close(err => err ? reject(err) : resolve());
        server.closeAllConnections();
      });
    } finally {
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  const call = (method, path, role, body, headers = {}) => fetch(base + path, {
    method, signal: AbortSignal.timeout(5000), headers: { 'x-test-role': role, ...headers }, body,
  });
  const create = async title => {
    const res = await call('POST', '', 'agent', JSON.stringify({ title }), { 'Content-Type': 'application/json' });
    assert.equal(res.status, 201);
    return (await res.json()).card.id;
  };

  it('lets the owner delete a card; it is gone afterwards', async () => {
    const id = await create('Delete me');
    const res = await call('DELETE', `/${id}`, 'owner');
    assert.equal(res.status, 204);
    assert.equal((await call('GET', `/${id}`, 'owner')).status, 404);
  });

  it('refuses agents and leaves the card in place', async () => {
    const id = await create('Keep me');
    const res = await call('DELETE', `/${id}`, 'agent');
    assert.equal(res.status, 403);
    assert.equal((await call('GET', `/${id}`, 'owner')).status, 200);
  });

  it('returns 404 for an unknown or malformed id', async () => {
    assert.equal((await call('DELETE', '/00000000-0000-4000-8000-000000000000', 'owner')).status, 404);
    assert.equal((await call('DELETE', '/not-a-card', 'owner')).status, 404);
  });

  it('removes the card\u2019s comments and stored images with it', async () => {
    const id = await create('Has extras');
    const comment = await call('POST', `/${id}/comments`, 'owner', JSON.stringify({ body: 'hello' }), { 'Content-Type': 'application/json' });
    assert.equal(comment.status, 201);
    const upload = await call('POST', `/${id}/images`, 'owner', png, { 'Content-Type': 'image/png' });
    assert.equal(upload.status, 201);
    const { createHash } = await import('node:crypto');
    const imageDir = join(dir, 'images', createHash('sha256').update(id.toLowerCase()).digest('hex'));
    await access(imageDir);
    assert.equal((await call('DELETE', `/${id}`, 'owner')).status, 204);
    assert.equal((await call('GET', `/${id}/comments`, 'owner')).status, 404);
    const { readdir } = await import('node:fs/promises');
    assert.deepEqual(await readdir(imageDir).catch(() => []), []);
  });
});
