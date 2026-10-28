#!/usr/bin/env node
import http from 'node:http';
import {pathToFileURL} from 'node:url';
import {configFromEnv} from './config.mjs';
import {Ledger} from './ledger.mjs';
import {SiteClient} from './site-client.mjs';
import {ResidentWorker} from './main.mjs';

function trialPort(env) {
  const port = Number(env.PORT || 10000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('TRIAL_PORT_INVALID');
  return port;
}

/** A separate, unpaid-only trial: never use a persistent or paid-request ledger. */
export function freeTrialConfig(env = process.env) {
  const config = configFromEnv({SITE_URL: env.SITE_URL,
    SITE_SERVICE_BEARER: env.SITE_SERVICE_BEARER, OPENAI_API_KEY: ''});
  const port = trialPort(env);
  return Object.freeze({...config, openaiKey: '', statePath: ':memory:',
    healthHost: '0.0.0.0', healthPort: port});
}

/** Defense in depth: this entrypoint cannot submit any analyst or paid-AI write. */
export class FreeTrialSiteClient {
  constructor(config, client = new SiteClient(config)) {
    this.client = client;
    this.origin = config.origin;
    this.queuedOriginals = client.queuedOriginals;
  }
  request(path, body, options) {
    let url;
    try { url = new URL(path, this.origin); } catch { throw new Error('TRIAL_PATH_DENIED'); }
    if (url.origin !== this.origin || !path.startsWith('/api/') || url.hash ||
        /resident-ai-(reserve|settle)/.test(url.pathname)) throw new Error('TRIAL_PATH_DENIED');
    if (body !== undefined && (path !== '/api/lab/cloud-pump' ||
        !body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== 1 || body.maxSteps !== 12)) throw new Error('TRIAL_WRITE_DENIED');
    return this.client.request(path, body, options);
  }
  control(name, body, options) {
    if (!['claim', 'heartbeat', 'complete'].includes(name)) throw new Error('TRIAL_CONTROL_DENIED');
    return this.client.control(name, body, options);
  }
}

/** Listen first, perform one bounded cycle, then remain an inert status server. */
export async function startFreeTrial({env = process.env, port,
  clientFactory = config => new SiteClient(config),
  workerFactory = (config, options) => new ResidentWorker(config, options),
  log = record => process.stdout.write(JSON.stringify(record) + '\n')} = {}) {
  const awaitingConnection = !env.SITE_URL || !env.SITE_SERVICE_BEARER;
  const config = awaitingConnection ? {healthHost: '0.0.0.0', healthPort: trialPort(env)} : freeTrialConfig(env);
  // Deployment can be reviewed without transmitting a Site credential. This
  // dormant branch has no client, worker, ledger, or external network activity.
  const ledger = awaitingConnection ? null : new Ledger(':memory:', {secrets: [config.siteToken, env.OPENAI_API_KEY]});
  const site = awaitingConnection ? null : new FreeTrialSiteClient(config, clientFactory(config));
  const worker = awaitingConnection ? null : workerFactory(config, {site, ledger, log: () => {}});
  let phase = awaitingConnection ? 'awaiting-connection' : 'running';
  let stopping = false, closed = false, stopPromise;
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || !['/', '/health'].includes(req.url)) {
      res.writeHead(404, {'cache-control': 'no-store'}).end();
      return;
    }
    res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'});
    res.end(JSON.stringify({ok: true, mode: 'free-trial', phase, paidAi: false,
      cyclesPlanned: 1, verification: 'Process status only; check saved results in the private Site.'}));
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port ?? config.healthPort, config.healthHost, resolve);
    });
  } catch (error) {
    ledger?.close();
    throw new Error('TRIAL_LISTEN_FAILED');
  }
  const completion = Promise.resolve().then(async () => {
    if (awaitingConnection) return;
    if (stopping) { phase = 'stopped'; return; }
    try {
      ledger.recover();
      const result = await worker.cycle();
      const failed = result?.code || ['access-required', 'retry-wait'].includes(result?.status);
      phase = stopping ? 'stopped' : failed ? 'needs-review' : 'finished';
      log({event: 'free_trial_cycle_finished', paidAi: false, goalCompleted: false});
    } catch {
      phase = stopping ? 'stopped' : 'needs-review';
      log({event: 'free_trial_cycle_failed', paidAi: false, goalCompleted: false});
    }
  });
  const stop = () => {
    if (stopPromise) return stopPromise;
    stopping = true;
    worker?.stop();
    // ResidentWorker aborts in-flight work and performs bounded Site checkpointing.
    stopPromise = completion.finally(() => {
      if (!closed) { closed = true; ledger?.close(); }
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    }).finally(() => {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
    });
    return stopPromise;
  };
  const onSignal = () => { void stop(); };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  return {server, address: server.address(), completion, stop};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startFreeTrial().catch(() => {
    process.stderr.write(JSON.stringify({event: 'free_trial_startup_failed', credentialsPrinted: false}) + '\n');
    process.exitCode = 1;
  });
}
