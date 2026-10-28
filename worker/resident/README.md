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
`--once` processes one claimed unit and exits. No flag starts the persistent loop.
The root server's stored delegation, pause state, lease and AI cost policy govern
every cycle. Without explicit AI permission or a runtime OpenAI key, allowed
free collection and deterministic report/price/audit/event steps can run. These
steps do not interpret new original sources or fabricate AI analysis. Every step
uses the latest advertised server capability and the current claim allowlist;
exact report/task/cursor acknowledgements require independent saved readback.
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

Pause is checked by every server-side write guard. Resident policy is also
refreshed by heartbeat (at most 45 seconds between operations) and each new claim;
an in-flight request is not retracted. Startup and final continuation reads,
checkpoint/reclaim calls, deterministic stages, external AI/original requests
and independent readbacks share the same per-cycle clock and call counter.

The health endpoint reports process state only. A healthy process is not proof
of collected evidence, a completed report, or independently validated predictive
accuracy.
