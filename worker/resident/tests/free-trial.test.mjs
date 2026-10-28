import test from 'node:test';
import assert from 'node:assert/strict';
import {freeTrialConfig, FreeTrialSiteClient, startFreeTrial} from '../free-trial.mjs';
import {READ_PATHS, WRITE_PATHS} from '../config.mjs';

const env = {SITE_URL: 'https://site.test', SITE_SERVICE_BEARER: 'private-site-value',
  OPENAI_API_KEY: 'paid-key-must-never-be-used', WORKER_STATE_PATH: '/var/data/paid.sqlite', PORT: '10000'};
const paidPolicy = {enabled: true, aiEnabled: true, externalUseAllowed: true,
  backgroundAiAuthorized: true, costAcknowledged: true, model: 'paid-model',
  maxInputTokens: 1000, maxOutputTokens: 1000, inputUsdPerMillion: 1,
  outputUsdPerMillion: 1, maxRequestUsd: 1};

test('trial configuration ignores paid keys and persistent paths, binds Render public port', () => {
  const config = freeTrialConfig(env);
  assert.equal(config.openaiKey, '');
  assert.equal(config.statePath, ':memory:');
  assert.equal(config.healthHost, '0.0.0.0');
  assert.equal(config.healthPort, 10000);
  assert.ok(Object.isFrozen(config));
  assert.throws(() => freeTrialConfig({...env, PORT: 'not-a-port'}), /TRIAL_PORT_INVALID/);
});

test('trial boundary blocks every paid control and analyst write before the underlying transport', async () => {
  const calls = [], config = freeTrialConfig(env);
  const site = new FreeTrialSiteClient(config, {queuedOriginals: new Map(),
    request(...args) { calls.push(args); return Promise.resolve({}); },
    control(...args) { calls.push(args); return Promise.resolve({}); }});
  for (const name of ['ai-reserve', 'ai-settle', 'config', '../resident-ai-reserve']) {
    assert.throws(() => site.control(name, {}), /TRIAL_CONTROL_DENIED/);
  }
  for (const path of WRITE_PATHS) {
    if (path !== '/api/lab/cloud-pump') assert.throws(() => site.request(path, {}), /TRIAL_WRITE_DENIED/);
  }
  assert.throws(() => site.request('/api/research/resident-ai-reserve'), /TRIAL_PATH_DENIED/);
  assert.throws(() => site.request('/api/research/resident-ai-settle', {}), /TRIAL_PATH_DENIED/);
  assert.throws(() => site.request('https://other.test/api/lab/cloud-pump', {maxSteps: 12}), /TRIAL_PATH_DENIED/);
  assert.throws(() => site.request('/api/lab/cloud-pump', {maxSteps: 13}), /TRIAL_WRITE_DENIED/);
  assert.equal(calls.length, 0);
  await site.request('/api/lab/cloud-pump', {maxSteps: 12});
  await site.control('claim', {});
  assert.equal(calls.length, 2);
});

test('actual ResidentWorker performs one unpaid bounded cycle and health requests never launch another', async () => {
  const calls = [], logs = [];
  const runtime = await startFreeTrial({env, port: 0, log: record => logs.push(record), clientFactory: config => {
    assert.equal(config.openaiKey, '');
    return {origin: config.origin, queuedOriginals: new Map(),
      async request(path, body) {
        calls.push([path, body]);
        if (path === '/api/lab/worker-instructions') return {version: 'trial-test'};
        if (path === '/api/research/execution-plan') return {recommendedBudgetSeconds: 900, maxCalls: 60};
        if (path === '/api/lab/cloud-pump') {
          assert.deepEqual(body, {maxSteps: 12});
          return {productiveSteps: 1};
        }
        if (path === '/api/research/continuation') return {metrics: {privateName: 'hidden-company'}};
        throw new Error('Unexpected Site request');
      },
      async control(name, body) {
        calls.push([name, body]);
        assert.ok(['claim', 'heartbeat', 'complete'].includes(name));
        return name === 'claim' ? {claimed: true, runId: 'trial-run',
          nextActions: [{kind: 'reviews'}], aiPolicy: paidPolicy,
          allowedActions: {read: [...READ_PATHS], write: [...WRITE_PATHS]}} : {verified: true};
      }};
  }});
  try {
    await runtime.completion;
    const count = calls.length;
    const base = `http://127.0.0.1:${runtime.address.port}`;
    for (const path of ['/', '/health', '/health']) {
      const response = await fetch(base + path), body = await response.text();
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(body).paidAi, false);
      assert.equal(JSON.parse(body).phase, 'finished');
      for (const secret of [env.SITE_SERVICE_BEARER, env.OPENAI_API_KEY, env.SITE_URL, 'hidden-company', 'trial-run']) {
        assert.ok(!body.includes(secret), secret);
      }
    }
    assert.equal((await fetch(base + '/health', {method: 'POST'})).status, 404);
    assert.equal((await fetch(base + '/run', {method: 'POST'})).status, 404);
    assert.equal(calls.length, count);
    assert.equal(calls.filter(([path]) => path === '/api/lab/cloud-pump').length, 1);
    assert.equal(calls.filter(([path]) => path === 'claim').length, 1);
    assert.ok(calls.some(([path]) => path === 'complete'));
    assert.ok(calls.some(([path]) => path === '/api/research/continuation'));
    assert.equal(logs[0].paidAi, false);
  } finally { await runtime.stop(); }
});

test('failed cycle and public responses redact raw error details and credentials', async () => {
  const logs = [];
  const runtime = await startFreeTrial({env, port: 0, log: value => logs.push(value),
    clientFactory: config => ({origin: config.origin, queuedOriginals: new Map()}),
    workerFactory: (config, {ledger}) => {
      assert.equal(ledger.pending().length, 0);
      return {async cycle() { throw new Error(env.SITE_SERVICE_BEARER + env.OPENAI_API_KEY); }, stop() {}};
    }});
  try {
    await runtime.completion;
    const body = await (await fetch(`http://127.0.0.1:${runtime.address.port}/health`)).text();
    assert.equal(JSON.parse(body).phase, 'needs-review');
    for (const secret of [env.SITE_SERVICE_BEARER, env.OPENAI_API_KEY]) {
      assert.ok(!JSON.stringify(logs).includes(secret));
      assert.ok(!body.includes(secret));
    }
  } finally { await runtime.stop(); }
});

test('shutdown aborts the single in-flight cycle before closing ledger and HTTP server', async () => {
  let cycles = 0, stopCalls = 0, release;
  const runtime = await startFreeTrial({env, port: 0, log: () => {},
    clientFactory: config => ({origin: config.origin, queuedOriginals: new Map()}),
    workerFactory: (config, {ledger}) => ({
      async cycle() {
        cycles++;
        await new Promise(resolve => { release = resolve; });
        assert.doesNotThrow(() => ledger.pending());
      },
      stop() { stopCalls++; release?.(); },
    })});
  await new Promise(resolve => setImmediate(resolve));
  await Promise.all([runtime.stop(), runtime.stop()]);
  assert.equal(cycles, 1);
  assert.equal(stopCalls, 1);
  assert.equal(runtime.server.listening, false);
});

test('a handled Site access failure is reported as needs-review without publishing its error code', async () => {
  const runtime = await startFreeTrial({env, port: 0, log: () => {},
    clientFactory: config => ({origin: config.origin, queuedOriginals: new Map()}),
    workerFactory: () => ({async cycle() { return {status: 'access-required', code: 'SITE_ACCESS_REQUIRED'}; }, stop() {}})});
  try {
    await runtime.completion;
    const body = await (await fetch(`http://127.0.0.1:${runtime.address.port}/health`)).text();
    assert.equal(JSON.parse(body).phase, 'needs-review');
    assert.ok(!body.includes('SITE_ACCESS_REQUIRED'));
  } finally { await runtime.stop(); }
});

test('missing connection stays dormant without creating a client, worker or ledger', async () => {
  for (const partial of [{}, {SITE_URL: env.SITE_URL}, {SITE_SERVICE_BEARER: env.SITE_SERVICE_BEARER}]) {
    let factories = 0;
    const runtime = await startFreeTrial({env: {...partial, OPENAI_API_KEY: env.OPENAI_API_KEY}, port: 0,
      clientFactory() { factories++; throw new Error('must not construct a client'); },
      workerFactory() { factories++; throw new Error('must not construct a worker'); },
      log() { throw new Error('must not start a cycle'); }});
    try {
      await runtime.completion;
      const base = `http://127.0.0.1:${runtime.address.port}`;
      for (const path of ['/', '/health']) {
        const response = await fetch(base + path), body = await response.text();
        assert.equal(response.status, 200);
        assert.equal(JSON.parse(body).phase, 'awaiting-connection');
        for (const secret of [env.SITE_URL, env.SITE_SERVICE_BEARER, env.OPENAI_API_KEY]) assert.ok(!body.includes(secret));
      }
      assert.equal(factories, 0);
    } finally { await runtime.stop(); }
  }
});
