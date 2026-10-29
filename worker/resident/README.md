# Resident worker recovery

The process runs with Node 22 and the runtime secrets described in
`worker-deploy/README.ko.md` (Render: `worker-deploy/Render.ko.md`). Do not put service or OpenAI credentials in command
arguments, source files, prompts, log output or an `.env` file. Keep the SQLite
volume across container or process restarts.

## Inspect without credentials or network access

```sh
node worker/resident/main.mjs --status
```

This shows pending local request IDs, states, response IDs and fixed error codes.
It does not print prompts or indicate that an investment-research goal is done.

## Recover a known OpenAI response without resubmitting it

If a response creation lost its reply, obtain the existing response ID from the
provider's request records. With `OPENAI_API_KEY` already supplied in the runtime
environment, run:

```sh
node worker/resident/main.mjs --resolve-request REQUEST_ID --response-id resp_EXISTING
```

The command makes only a GET for that response. Its returned
`metadata.resident_request_id` must match the local request ID. A different
response, missing metadata or an unknown ID is rejected. Successful reconciliation
restores polling; the next ordinary worker cycle retrieves the same response,
settles observed usage and independently verifies Site writes. It never creates
a replacement response or executes the returned tools during this command.

Every new response creation includes this request metadata before input-size and
cost checks. Older ambiguous requests without matching metadata remain blocked;
there is no automatic reset or “assume not billed” action.

An uncertain **Site write** is different: a known provider response does not prove
whether the Site stored its result. Such records require checking the relevant
Site task/report independently. This CLI deliberately rejects provider-only
reconciliation of a Site write.

## Runtime behavior

`--check` validates runtime configuration without making network requests.
`--once` processes one bounded cycle and exits. No flag starts the persistent loop.
The root server's stored delegation, pause state, lease and AI cost policy govern
every cycle. Without explicit AI permission or a runtime OpenAI key, allowed
free collection and deterministic report/price/audit/event steps can run. These
steps do not interpret new original sources or fabricate AI analysis. Every step
uses the latest advertised server capability and the current claim allowlist;
exact report/task/cursor acknowledgements require independent saved readback.
When the server advertises the forward-price workflow, the free worker can freeze
an actual stored numeric forecast and compare it with mature stored prices. It
checks the exact prediction/comparison hash through the per-forecast readback;
waiting periods, unavailable inputs and unchanged snapshots never count as new
analysis. These price comparisons do not train a business model or promote a
forecast into investment ranking.

Within one selected 15/30/45-minute cycle, productive collection and verified
deterministic rounds continue under the same cumulative call cap. A zero-progress
round yields even if the broad plan still lists blocked analyst work. The AI
engine runs at most once in a cycle, preserving its per-run turn allowance; the
continuation checkpoint, reclaim and five-minute plan reassessments never restart
the clock or counters. A temporary initial plan failure retains the conservative
15-minute/60-call fallback without repeated plan lookup.
The server-advertised `maxDocuments` pump allowance and original-fetch/write
tools share one twelve-document counter through every checkpoint and reclaim.
After that counter reaches zero, collection may still advance non-document
lanes, but cannot interpret or extract another original in that cycle. A legacy
server without the allowance capability receives at most one pump per cycle.
No claim is made that background Responses keep the
worker itself alive: Docker/systemd owns process restart and persistent storage.

`node worker/resident/start-local.mjs` prompts for credentials without echo and
starts the same continuous worker with a durable local ledger. Windows users can
double-click `worker-deploy/Start-Worker.cmd`. Neither requires PowerShell policy
changes. The computer and terminal must remain running; Site/browser tabs can close.

`node worker/resident/free-trial.mjs` is a separate Render Free preview. It loops
while the platform keeps the process awake, but Render Free may sleep and cannot
guarantee 24-hour operation. It ignores any OpenAI key, forbids paid controls and
analyst writes, and uses only transient progress metadata with no paid-request
ledger. No self-ping or keepalive is provided. Its public status has no private
research or Site credentials; health requests never launch research work.

The free preview requires `SITE_ACCESS_OBTAINED_AT`, the exact UTC ISO timestamp
when a trusted launcher obtained official same-Site access with `get_site`
(`YYYY-MM-DDTHH:mm:ss.sssZ`). Missing, invalid or future timestamps leave it
dormant. New work and claims stop after 510 seconds; only bounded final completion
and saved-result reads may continue until 600 seconds, when all Site access stops.
Process start, cycles and restarts never renew this timestamp. The trusted
launcher must obtain fresh access and replace both runtime values. This does not
implement automatic access renewal or guarantee continuous execution.

Pause is checked by every server-side write guard. Heartbeats maintain the lease
(at most 45 seconds between operations); each new claim refreshes resident policy,
and every AI reservation checks the current server policy and remaining cost.
An in-flight request is not retracted. Startup and final continuation reads,
checkpoint/reclaim calls, deterministic stages, external AI/original requests
and independent readbacks share the same per-cycle clock and call counter.

The health endpoint reports process state only. A healthy process is not proof
of collected evidence, a completed report, or independently validated predictive
accuracy.

The standalone process cannot invoke the ChatGPT Sites `get_site` connector. It
does not claim to refresh official service credentials automatically. On rejected
access it stops new work and exposes `access-required`; a trusted launcher must
obtain fresh same-Site access and replace the in-memory runtime credentials.
Keys must not be put in source, prompt text, logs or credential files. Real
heartbeat/completion records publish the worker mode (`free-deterministic` or
`resident`) separately from an approved AI policy, so a free process is never
misrepresented as an AI analyst server.
