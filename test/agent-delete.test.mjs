import { databaseUrlKeys } from '../server/database-url.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';

describe('owner-only agent deletion', { concurrency: false }, () => {
  const envKeys = ['GLAMP_DATA_DIR', 'NODE_ENV', 'VERCEL', ...databaseUrlKeys];
  const savedEnv = new Map(envKeys.map(key => [key, process.env[key]]));
  let dir, server, base;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'glamp-agent-delete-'));
    process.env.GLAMP_DATA_DIR = dir;
    process.env.NODE_ENV = 'test';
    delete process.env.VERCEL;
    for (const key of databaseUrlKeys) delete process.env[key];
    const cards = await import('../server/cards.mjs');
    await cards.initStore();
    const app = express();
    app.locals.notifyReview = async () => {};
    // Test headers stand in for real auth: role, and the verified name of a bound agent token.
    app.use((req, _res, next) => {
      req.role = req.get('x-test-role') ?? 'owner';
      req.agentName = req.get('x-test-agent') ?? null;
      next();
    });
    app.use('/api/cards', express.json({ limit: '1mb' }), cards.cardsRouter);
    app.use('/api/agents', cards.agentsRouter);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}/api`;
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

  const call = (method, path, headers = {}, body) => fetch(base + path, {
    method, signal: AbortSignal.timeout(5000),
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body && JSON.stringify(body),
  });
  const agents = async () => (await (await call('GET', '/agents')).json()).agents.map(a => a.name);
  const newAgent = async name => {
    const res = await call('POST', '/agents/tokens', {}, { name });
    assert.equal(res.status, 201);
    return (await res.json()).tokenInfo.id;
  };

  it('deletes an agent once its tokens are revoked', async () => {
    const tokenId = await newAgent('Typo');
    assert.ok((await agents()).includes('Typo'));
    assert.equal((await call('DELETE', '/agents/Typo')).status, 409, 'active token blocks deletion');
    assert.equal((await call('DELETE', `/agents/tokens/${tokenId}`)).status, 204);
    assert.equal((await call('DELETE', '/agents/Typo')).status, 204);
    assert.ok(!(await agents()).includes('Typo'));
    assert.equal((await call('DELETE', '/agents/Typo')).status, 404);
  });

  it('refuses non-owners', async () => {
    const tokenId = await newAgent('Guarded');
    await call('DELETE', `/agents/tokens/${tokenId}`);
    assert.equal((await call('DELETE', '/agents/Guarded', { 'x-test-role': 'agent', 'x-test-agent': 'Guarded' })).status, 403);
    assert.ok((await agents()).includes('Guarded'));
  });

  it('never deletes the Owner', async () => {
    assert.equal((await call('DELETE', '/agents/Owner')).status, 409);
  });

  it('keeps an agent that still has cards or comments', async () => {
    const tokenId = await newAgent('Writer');
    const card = await call('POST', '/cards', { 'x-test-role': 'agent', 'x-test-agent': 'Writer' }, { title: 'By Writer' });
    assert.equal(card.status, 201);
    const cardId = (await card.json()).card.id;
    await call('DELETE', `/agents/tokens/${tokenId}`);
    assert.equal((await call('DELETE', '/agents/Writer')).status, 409, 'authored card blocks deletion');

    const other = await call('POST', '/cards', {}, { title: 'Owner card' });
    const otherId = (await other.json()).card.id;
    const tok2 = await newAgent('Commenter');
    const c = await call('POST', `/cards/${otherId}/comments`, { 'x-test-role': 'agent', 'x-test-agent': 'Commenter' }, { body: 'hi' });
    assert.equal(c.status, 201);
    await call('DELETE', `/agents/tokens/${tok2}`);
    assert.equal((await call('DELETE', '/agents/Commenter')).status, 409, 'comment blocks deletion');
    assert.ok(cardId && otherId);
  });
});
