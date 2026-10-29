import {performance} from 'node:perf_hooks';

const CHOICES = new Map([[900, 60], [1800, 120], [2700, 180]]);
const YIELDS = new Set(['WORKER_BUDGET', 'WORKER_STOPPING', 'WORKER_LEASE_LOST', 'WORKER_NO_WORK', 'WORKER_POLICY_CHANGED']);
export function yieldError(code) {
  const error = new Error(code);
  error.sent = false;
  return error;
}
export const isWorkerYield = error => YIELDS.has(error?.message);

/** One immutable clock origin and cumulative request counter per bounded cycle. */
export class RuntimeBudget {
  constructor({clock = () => performance.now(), signal} = {}) {
    this.clock = clock;
    this.startedAt = clock();
    this.seconds = 900;
    this.maxCalls = 60;
    this.calls = 0;
    this.signal = signal;
    this.configured = false;
    this.documentLimit = 12;
    this.documents = 0;
    this.documentIds = new Set();
    this.pumpDocumentLimitSupported = false;
  }
  configure(plan) {
    if (this.configured) return;
    this.configured = true;
    if (CHOICES.has(plan?.recommendedBudgetSeconds) && CHOICES.get(plan.recommendedBudgetSeconds) === plan.maxCalls) {
      this.seconds = plan.recommendedBudgetSeconds;
      this.maxCalls = plan.maxCalls;
    }
  }
  get remainingMs() { return this.startedAt + this.seconds * 1000 - this.clock(); }
  get remainingDocuments() { return Math.max(0, this.documentLimit - this.documents); }
  reserveDocument(id) {
    if (this.documentIds.has(id)) return;
    if (!this.remainingDocuments) throw new Error('TOOL_DOCUMENT_LIMIT');
    this.documentIds.add(id); this.documents++;
  }
  recordPump(result) {
    const outcomes=(result?.outcomes||[]).filter(o=>o.lane==='documents'||o.stage==='company-document');
    const count=Number.isInteger(result?.documentsProcessed)?result.documentsProcessed:outcomes.length;
    if(count<0||count>this.remainingDocuments)throw new Error('PUMP_DOCUMENT_LIMIT_MISMATCH');
    this.documents+=count;
    for(const o of outcomes)if(o.documentId)this.documentIds.add(o.documentId);
  }
  check({write = false, final = false, timeoutMs = 30000} = {}) {
    if (!final && this.signal?.aborted) throw yieldError('WORKER_STOPPING');
    // Four requests remain available for checkpoint and independent final reads.
    if (this.calls >= this.maxCalls - (final ? 0 : 4)) throw yieldError('WORKER_BUDGET');
    const reserve = final ? 0 : 60000;
    if (this.remainingMs <= reserve + (write && !final ? timeoutMs : 0)) throw yieldError('WORKER_BUDGET');
  }
  request({write = false, final = false, timeoutMs = 30000, signal} = {}) {
    this.check({write, final, timeoutMs});
    const available = this.remainingMs - (final ? 0 : 60000);
    const timeout = Math.max(1, Math.floor(Math.min(timeoutMs, available)));
    const signals = [AbortSignal.timeout(timeout), signal, !final && this.signal].filter(Boolean);
    this.calls++;
    return {signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals), timeoutMs: timeout};
  }
  snapshot() {
    return {budgetSeconds: this.seconds, maxCalls: this.maxCalls, calls: this.calls,
      remainingSeconds: Math.max(0, Math.floor(this.remainingMs / 1000)),documents:this.documents,documentLimit:this.documentLimit};
  }
}

/** Count Site controls as well as ordinary research requests, exactly once. */
export class BudgetedSite {
  constructor(site, budget, beforeOperation = async () => {}, currentRun = () => null) {
    this.site = site;
    this.budget = budget;
    this.beforeOperation = beforeOperation;
    this.currentRun = currentRun;
    this.origin = site.origin;
    this.queuedOriginals = site.queuedOriginals;
  }
  async send(method, path, body, options = {}) {
    if (!options.maintenance) await this.beforeOperation();
    if (!options.maintenance && method === 'control' && body?.runId && this.currentRun()) {
      body = {...body, runId: this.currentRun()};
    }
    const scope = this.budget.request({write: body !== undefined, final: options.final === true,
      timeoutMs: options.timeoutMs ?? 30000, signal: options.signal});
    return this.site[method](path, body, {...options, signal: scope.signal});
  }
  request(path, body, options) { return this.send('request', path, body, options); }
  control(path, body, options) { return this.send('control', path, body, options); }
}

export function interruptibleSleep(ms, signal, sleep) {
  if (signal?.aborted) return Promise.reject(yieldError('WORKER_STOPPING'));
  if (!sleep) {
    return new Promise((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        reject(yieldError('WORKER_STOPPING'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', abort, {once: true});
    });
  }
  if (!signal) return sleep(ms);
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(yieldError('WORKER_STOPPING')); };
    signal.addEventListener('abort', abort, {once: true});
    Promise.resolve(sleep(ms)).then(value => {
      signal.removeEventListener('abort', abort); resolve(value);
    }, error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}
