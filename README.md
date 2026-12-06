# Factory Logistics & Bay Interlock System

An internal interlock controller for shared factory corridors (forklifts, AGVs, trucks, employee vehicles, emergency vehicles). It ships with **Junction A** seeded and can create **Junction B–D** (or any other layout) at runtime. Nothing in the engine or the UI is tied to Junction A.

```
backend/   TypeScript · Node ≥ 22.13 · zero runtime dependencies (node:http + node:sqlite)
frontend/  React 19 + Vite operator console
```

## Quick start

```bash
# 1. Backend (API on :4000, SQLite file at backend/data/interlock.db)
cd backend
npm install
npm test            # 56 tests: invariants fuzzing, scheduling, concurrency, recovery, HTTP
npm run dev

# 2. Console (dev server on :5173, proxies /api to :4000)
cd ../frontend
npm install
npm run dev         # open http://localhost:5173
```

To run a single process, build the console (`cd frontend && npm run build`). The backend then serves `frontend/dist` at http://localhost:4000.

### API documentation

* **Swagger UI:** `GET /docs` on any running server (local: http://localhost:4000/docs). "Try it out" sends real requests to that server.
* **OpenAPI 3 spec:** `GET /api/openapi.json`, also in `docs/openapi.json`.
* **Postman collection:** `docs/Factory-Interlock.postman_collection.json`.
  - Import it into Postman and set the `baseUrl` collection variable to your local or deployed URL.
  - The folders follow the walkthrough order.
  - *Scenarios* runs the idempotency and out-of-order checks with assertions (Collection Runner).

### Deploying (Render, free tier)

1. Push this folder to a GitHub repository.
2. On render.com: **New → Blueprint**, then pick the repository. `render.yaml` defines one Docker web service. The `Dockerfile` builds the console and runs the API, which serves the console from the same URL.
3. After the build you get `https://<service>.onrender.com`. The console is at `/`, the API docs at `/docs`, and the health check at `/api/health`.

On the free plan the disk is not persistent, so the SQLite file resets when the service restarts or redeploys. Persistence across *process* restarts works as designed. Free services also sleep after about 15 minutes idle; the first request then takes 30–60 s. Any host that runs a Dockerfile works the same way (Railway, Fly.io, a VM). For real durability, mount a volume at `/data`.

Environment variables: `PORT` (4000), `DB_PATH`, `SIM_ACK_DELAY_MS` (250), `SEED=false` (skips seeding Junction A), `STATIC_DIR`.

> The backend uses Node's built-in `node:sqlite`. It is stable enough for this project from Node 22.13 onward, although Node 22 still prints an `ExperimentalWarning` for it. I chose it so that `npm install` never has to compile a native SQLite addon.

---

## 1. Architecture & Concurrency Strategy

### Layers

```
                ┌──────────────────────────────────────────────────────────┐
  HTTP / SSE ──▶│ transport/http.ts   parse + validate shapes, map errors   │
                └───────────────┬──────────────────────────────────────────┘
                                ▼
                ┌──────────────────────────────────────────────────────────┐
                │ app/junctionService.ts  one Actor (mailbox) per junction  │
                │   apply() → persist (1 tx) → dispatch commands → notify   │
                └──────┬──────────────────┬──────────────────────┬─────────┘
                       ▼                  ▼                      ▼
        ┌────────────────────┐ ┌──────────────────────┐ ┌──────────────────────────┐
        │ domain/ (pure)     │ │ persistence/store.ts │ │ controller/simulated...  │
        │ engine, scheduler, │ │ SQLite: junctions,   │ │ ControllerAdapter (PLC)  │
        │ invariants, config │ │ audit_log, processed │ │ ACK/NACK/OFFLINE/STUCK   │
        └────────────────────┘ └──────────────────────┘ └──────────────────────────┘
```

| Layer | What it owns | What it may NOT do |
|---|---|---|
| **Domain** (`src/domain`) | State machine, scheduling, safety invariants, telemetry validation, read model. The engine is a pure function: `apply(config, state, input, now) → { state, audit[], commands[], outcome }` | No I/O, no `Date.now()`, no timers, no HTTP or DB imports. Tests run it with a fake clock. |
| **Application** (`src/app`) | Per-junction actors, transaction boundaries, the clock, the tick loop, dispatching controller commands | Make safety decisions itself; it relies on the domain for those. |
| **Persistence** (`src/persistence`) | SQLite schema, the atomic commit, the optimistic version check, the immutable audit log, the idempotency ledger | — |
| **Controller adapter** (`src/controller`) | The `ControllerAdapter` interface plus a simulated PLC. A real Modbus/OPC-UA/MQTT driver would implement the same `send()` and feed responses back the same way. | Write state. Its responses are inputs to the domain like any other. |
| **Transport** (`src/transport`) | REST, SSE, static files | Accept raw signal states. A body containing `signals`/`state`/`desired_signals` is rejected with 422. |

### Concurrency: per-junction actor plus an optimistic version column

Every mutation is a message in that junction's mailbox: telemetry, operator commands, controller ACK/NACK/OFFLINE, timer ticks and crash recovery all go through `Actor.submit()`. Messages for one junction run strictly one at a time, in arrival order. Separate junctions run independently. Each message runs these steps:

1. Read the in-memory state. It is the authoritative cache of the DB row.
2. Call `apply(...)` from the pure domain. If it throws, nothing is persisted and the state does not change.
3. Write the new state, the audit rows and the idempotency row in **one `BEGIN IMMEDIATE` transaction**. The UPDATE runs as `UPDATE … WHERE id=? AND version=?`, which is an optimistic lock. If it hits 0 rows, another process wrote the junction and the commit is refused.
4. Swap the in-memory state. Only then hand the new controller commands to the adapter (**write-ahead**), then notify SSE listeners.

Why both mechanisms? Node is single-threaded, but handlers `await`. Without the actor, two requests could each read version 41 and both write version 42, which is a lost update. The actor removes that whole class of race inside one process. The version column is defence-in-depth for a future multi-instance deployment. It is also what the operator console's optional **"Reject if stale"** (`expected_version`) uses.

Idempotency is checked **inside** the actor (`processed_events` lookup, then insert in the same transaction), so 25 identical deliveries in the same millisecond produce exactly one `accepted` and 24 `duplicate`. `test/service.test.ts` proves this, and also checks that 300 concurrent events give exact queue counts and 300 distinct versions.

Ticks are coalesced. A junction never has more than one tick waiting in its mailbox, so slow work cannot build up a backlog of timer messages.

### Non-blocking timers

No handler ever sleeps. Time is an input: a 100 ms `setInterval` posts a `TICK` message into each junction's mailbox, and the engine compares `now` with the stage's timestamps. Delayed ACKs in the simulator are `setTimeout`s that post a `CONTROLLER` message later. A tick that changes nothing produces no audit and no DB write.

---

## 2. Scheduling & State Machine

### Signal stages (the only legal cycle)

```
            min green / scheduler / emergency / manual / fault
   GREEN(p) ─────────────────────────────────────────────▶ YELLOW(p)
      ▲                                                       │ ≥ 5 s after controller confirmed YELLOW
      │ ≥ 2 s after controller confirmed ALL_RED              ▼
      └──────────────────────── ALL_RED ◀─────────────────────┘
                     (rests here when there is no demand)
```

* `assertLegalTransition()` makes **`GREEN → GREEN` impossible**. Every stage change goes through `setStage()`, which validates the transition and derives the signals from the stage (`signalsForStage`). It then runs `assertNoConflicts()` and issues a controller command. No code path writes signal colours directly.
* **No conflicting greens.** The invariant is generalised to "at most one phase may show a non-RED aspect". With the default phases (`NS = NORTH+SOUTH`, `EW = EAST+WEST`) this is exactly the "NORTH+SOUTH vs EAST+WEST" rule. It also forbids "NS yellow while EW green". `finish()` re-checks every invariant on every resulting state, so a bug produces `INVARIANT_VIOLATION_BLOCKED` in the audit log instead of an unsafe commit.
* **Clearance timers run from controller confirmation, not from the request.** YELLOW lasts 5 s *after the controller ACKs YELLOW*, and ALL_RED lasts 2 s *after the controller ACKs ALL_RED*. A slow PLC can only make clearance longer, never shorter. `YELLOW=5000` and `ALL_RED=2000` cannot be configured per junction; the API rejects other values.
* **Desired vs actual.** `desired` is what the engine commanded; `actual` is what the controller last confirmed (`null` = unknown). The engine leaves YELLOW or ALL_RED only once `actual` matches `desired`.

### Mode precedence (derived, never stored directly)

`DEGRADED  >  EMERGENCY  >  MANUAL  >  AUTOMATIC`

| Mode | Target phase | Can cut min-green? |
|---|---|---|
| DEGRADED | none: finish any YELLOW (on a timer only, because the controller is untrusted), then hold ALL_RED and retry the fail-safe command every `ackTimeout` | n/a, no green allowed |
| EMERGENCY | phase of the earliest-arrived active emergency vehicle | yes (clearance still mandatory) |
| MANUAL | operator's requested phase | yes (clearance still mandatory) |
| AUTOMATIC | scheduler (below) | no |

### Scoring formula (AUTOMATIC)

```
score(p) = 10·Q  +  4·P  +  1·min(W, 120)  +  S

  Q = vehicles waiting on the phase's directions
  P = Σ priority weight      TRUCK 3 · FORKLIFT 2 · EMPLOYEE_VEHICLE 1
                             (an active EMERGENCY preempts instead of scoring;
                              weight 5 applies only after its hold expired)
  W = oldest wait on the phase, in seconds (capped at 120 s)
  S = 1000 if the phase has demand and has not been GREEN for > 60 s (starvation)
```

All weights are per-junction config (`weights`). While `GREEN(cur)` has run for `t`, the decision rule `decideWhileGreen()` applies these steps in order:

1. No other phase has demand → **hold** (the phase rests in green).
2. `t < minGreen` (8 s) → **hold**.
3. Challenger is starving → **switch** (`STARVATION`).
4. `t ≥ maxGreen` (40 s) → **switch** (`MAX_GREEN`).
5. Current phase queue is empty → **switch** (`GAP_OUT`).
6. `score(challenger) > score(cur) + 15` → **switch** (`HIGHER_SCORE`, hysteresis prevents flapping).
7. Otherwise **hold**.

From ALL_RED the phase the scheduler committed to when it left green wins if it still has demand. Otherwise the best-scoring phase with demand wins. If nothing has demand, the junction rests in ALL_RED. Ties are broken by phase order in the config, so identical inputs always produce identical histories (there is a test for this). The live score breakdown appears in the console.

### Emergency preemption

* An `EMERGENCY` `VEHICLE_ARRIVED` immediately makes the mode EMERGENCY. On that same message, `GREEN(other)` goes to `YELLOW(other)` even inside min-green, then ALL_RED, then `GREEN(emergency phase)`. If the emergency phase is already green, it is held. If a YELLOW toward another phase is already running, it finishes and the ALL_RED then picks the emergency phase.
* The green is held until that vehicle's `VEHICLE_CLEARED`. Several emergencies are served first-come-first-served; a conflicting second one waits for a full clearance.
* After `emergencyMaxHoldMs` (120 s) without a CLEARED event, the hold is released with an `EMERGENCY_HOLD_EXPIRED_ALARM`. This stops a lost sensor event from freezing the junction forever. The vehicle stays in the queue as a high-priority vehicle.

### Manual override policy

* **`MANUAL_GREEN_REQUEST`** (`phase_id` or `direction`, `operator_id`, optional `ttl_ms`) is a safe transition to that phase, held until `RETURN_TO_AUTOMATIC` or the TTL expires. The default TTL is 2 min, clamped to 5 s–1 h. Expiry is audited as `MANUAL_OVERRIDE_EXPIRED`.
* **Conflicting operator commands:** the actor serialises them, and the **last writer wins**. Every supersession is audited with both operators (`MANUAL_OVERRIDE_SUPERSEDED`). Repeating a request for the active phase just refreshes the TTL. An operator who wants "fail if someone else acted first" sends `expected_version` and gets `409 VERSION_CONFLICT` on a stale view; the console exposes this as *Reject if stale*.
* **EMERGENCY during MANUAL:** the emergency wins at once. The manual override is kept and its TTL keeps running. It resumes after the emergency if it has not expired. A manual request made during an emergency is accepted as `deferred_emergency_active`.
* **Manual in DEGRADED:** rejected (`409 COMMAND_REJECTED`) and audited.
* **`RETURN_TO_AUTOMATIC` in DEGRADED** doubles as *fault reset*. It is only accepted when the controller is ONLINE, nothing is pending, the stage is ALL_RED and `actual == desired`. In other words, the PLC must have confirmed all-red before anyone can leave fail-safe.

### Desired/actual divergence → DEGRADED

| Trigger | Reason |
|---|---|
| No ACK within `ackTimeoutMs` (3 s) | `ACK_TIMEOUT` |
| Controller NACKs a command | `COMMAND_NACK` |
| Controller reports offline | `CONTROLLER_OFFLINE` |
| ACK reports signals ≠ desired | `STATE_DIVERGENCE` |
| ACK reports conflicting greens | `CONTROLLER_REPORTED_CONFLICT` |

An ACK for a command that is no longer pending is ignored as stale and audited. On a timeout or OFFLINE, `actual` is reset to *unknown*, because the PLC may or may not have applied the last command. The console then shows grey ACT lamps, and only a fresh ACK can re-establish what the lamps really show.

### Telemetry ingestion

* Strict validation returns 422 with a list of every problem. The checks are: identifier formats, enum values, a non-negative integer `sequence_no`, and an ISO-8601 timestamp with timezone. The direction must also be configured on that junction.
* **Deduplication by `event_id`:** a replay returns `{status:"duplicate", original}` with 202. The same `event_id` with a *different* payload returns `409 IDEMPOTENCY_CONFLICT`.
* **Out-of-order:** the highest `sequence_no` applied is tracked **per vehicle**, and lower or equal ones are ignored as `stale`. That makes "CLEARED(seq 2) arrives before ARRIVED(seq 1)" safe: the clear is a no-op, the late arrival is stale, and no phantom vehicle appears.
* **Queues never go below 0** by construction. A queue is the set of vehicle IDs present, not a counter, and a CLEARED for an unknown vehicle is a no-op (`VEHICLE_CLEARED_UNKNOWN`).

---

## 3. Crash Recovery Protocol

**What is persisted.** Every committed message persists the full junction state as JSON in one row: mode inputs (manual override, degraded reason), stage plus timestamps, desired and actual signals, the pending command, queues, per-vehicle sequence numbers and last-green times. It also persists the audit rows and the idempotency row, all in one SQLite transaction (WAL, `synchronous=FULL`). There is no window where the state says one thing and the audit log another.

**Write-ahead commands.** A controller command is part of the committed state *before* it is sent. A crash can therefore lose a *send*, but never leave a command the database doesn't know about.

**On boot** (`service.boot()` → `RECOVER` message per junction):

1. Load each junction and log `RECOVERY_STARTED` with the last known stage.
2. **Forget what we cannot know.** `actual = null`, the controller link is `UNKNOWN`, and any in-flight command is discarded. We have no idea whether it reached the PLC.
3. **Re-clear from the last stage, conservatively:**
   * Last stage `GREEN(p)` or `YELLOW(p)`: GREEN may still be lit physically, so the junction re-enters **`YELLOW(p)`** with a full 5 s timer, then ALL_RED, then normal scheduling. A crash never produces `GREEN → ALL_RED` without yellow, and never `GREEN → GREEN`.
   * Last stage `ALL_RED`: re-enter ALL_RED with a full 2 s timer.
   * The re-issued command must be ACKed before anything proceeds. If the PLC does not answer, the normal timeout puts the junction in DEGRADED.
4. Mode inputs survive. A MANUAL override resumes if its wall-clock TTL hasn't expired. Emergency vehicles in the queue still preempt. **DEGRADED stays DEGRADED**: a restart is not a fault reset.

Killed mid-transaction: SQLite rolls back the partial transaction. The previous committed state is consistent, so the protocol above applies from it. Replayed telemetry after a restart is deduplicated by the persisted `processed_events`.

**Assumption about the hardware.** While the server is down, nobody is commanding the PLC. A real installation must have a PLC-side watchdog that drops to flashing red / all-red when the supervisor heartbeat stops. Software recovery is the second line of defence, not the first. This is listed under Next steps.

`test/service.test.ts › persistence & crash recovery` simulates `kill -9` (abandoning the process objects without shutdown) and boots a second service on the same DB file.

---

## 4. Assumptions / Questions / Requirement Issues

| # | Ambiguity in the brief | Decision |
|---|---|---|
| 1 | Telemetry fields don't include junction or direction, but both are needed to queue a vehicle. | Added required `junction_id` and `direction` fields, plus `event_type` (`VEHICLE_ARRIVED`/`VEHICLE_CLEARED`). |
| 2 | Scope of `sequence_no`: per sensor, per vehicle or global? | **Per vehicle** (per junction). That ordering is the one that matters for queue correctness. A per-sensor scheme would need a `source_id` field. |
| 3 | "NORTH+SOUTH and EAST+WEST must never be GREEN simultaneously": are N and S themselves compatible? | Yes by default (two phases). For true single-lane corridors where N and S conflict, create a junction with four single-direction phases. The UI has a preset for this. The invariant is enforced as "≤ 1 phase non-RED". |
| 4 | Is YELLOW measured from the command or from physical change? | From **controller confirmation**: conservative, it can only lengthen clearance. |
| 5 | Fail-safe on fault while GREEN: go to ALL_RED instantly, or via YELLOW? | Via YELLOW (time-based, no ACK gating) and then hold ALL_RED. Instant all-red would itself break the mandated sequence. The PLC watchdog covers the case of a dead controller. |
| 6 | Automatic recovery from DEGRADED? | **No.** An operator must reset, and only after the controller confirms ALL_RED. In a safety system a fault that clears itself is worse than one that needs a person. |
| 7 | Which timestamp drives wait time? | Server receive time. Device clocks on the shop floor drift, and the event timestamp is kept in the audit log for forensics. |
| 8 | "Rest" behaviour with no demand | Start: rest in ALL_RED. After serving: rest in the last green until someone else has demand (standard rest-in-green). |
| 9 | Stress-test contents | 7 requests rather than 4–5. It adds a duplicate and an out-of-order pair, so idempotency and sequencing are visible as well as arbitration. |
| 10 | Controller simulator persistence | Its behaviour mode is in memory. It simulates a physical device, so a backend restart resets it to `AUTO_ACK`. |

**Trade-offs**

* JSON state snapshot per junction instead of normalised tables. Simple, atomic and fast to load; ad-hoc SQL over queues is harder. The audit log *is* normalised and indexed for filtering.
* In-process actor instead of DB row locking. Correct for one instance. Scaling out would need either sticky routing of each junction to one instance or `SELECT … FOR UPDATE` on Postgres. The version column already detects violations.
* `node:sqlite` instead of an ORM or a native driver: zero install friction, but it is still flagged experimental on Node 22.
* SSE instead of WebSocket. All traffic flows server → client and every command is a normal REST call, so SSE is simpler and proxies well. The console falls back to 1 s polling if the stream drops, and retries SSE every 10 s.
* `vehicleSeq` (per-vehicle high-water marks) grows without bound. It needs TTL pruning (Next steps).

---

## 5. Implementation Status & Next Steps

### Completed
- Pure, framework-agnostic domain engine: legal-cycle enforcement, conflict invariant, clearance timed from confirmation, mode precedence, scheduler with documented formula, emergency preemption, manual override with TTL, fault handling (timeout / NACK / offline / divergence / reported conflict) and retries.
- Telemetry: strict validation, `event_id` dedupe with payload-mismatch detection, per-vehicle out-of-order protection, queues that never go negative.
- Per-junction actor + single-transaction commits + optimistic version + write-ahead command dispatch.
- SQLite persistence: state, append-only audit log (UPDATE/DELETE blocked by triggers), idempotency ledger. Crash recovery protocol on boot.
- REST API, SSE stream, simulated PLC (AUTO_ACK, MANUAL, AUTO_NACK, OFFLINE, STUCK, delayed ACK), dynamic junction creation with configurable phases.
- Operator console:
  - live intersection with commanded (CMD) vs confirmed (ACT) lamps per approach and mismatch highlighting
  - mode, countdown and score table
  - telemetry, override and controller panels, plus the one-click concurrent stress test with a per-request outcome table
  - filterable, paginated audit log with expandable details
  - junction tabs and a create form
  - busy and disabled button states, an offline banner with automatic retry, and stale-snapshot protection (newer versions are never overwritten by older responses)
- 56 automated tests:
  - property-based fuzzing: 5 seeds × 2,000 random inputs, checked against both state and the controller command stream
  - scheduling rules, emergency and manual policies, fault handling
  - 300-event concurrency, concurrent duplicate delivery, crash or restart recovery, audit immutability, HTTP contract

### Partially implemented / not done
- **MQTT transport (bonus):** not implemented. The adapter interface is ready (`ControllerAdapter.send` plus a response sink).
- **AuthN/AuthZ:** `operator_id` is taken on trust. It needs real identity and role checks (operator vs supervisor for fault reset).
- **Frontend tests:** none. The console was checked by hand and with scripted browser runs, not with Vitest or Playwright suites.
- **Frontend type-check** was not run in my environment. The bundle builds and runs cleanly. Run `npm run typecheck` after `npm install`.

### Next
1. PLC heartbeat / watchdog contract (supervisor heartbeat → PLC falls back to all-red on loss), and a real driver behind `ControllerAdapter`.
2. Multi-instance: Postgres with `SELECT … FOR UPDATE` per junction or a junction-sharded worker, and outbox-pattern dispatch of controller commands.
3. TTL pruning of `vehicleSeq` tombstones and `processed_events`; audit log archival.
4. Supervisor sign-off for fault reset and manual overrides longer than N minutes; per-operator rate limits.
5. Prometheus metrics: mailbox depth, ACK latency, time in DEGRADED, starvation events.
6. Playwright E2E for the console, plus a load test for burst telemetry.

---

## API reference

All bodies are JSON. Errors have the form `{ "error": { "code", "message", "details?" } }`.

| Method & path | Purpose | Notes |
|---|---|---|
| `GET /api/health` | liveness | |
| `GET /api/junctions` | list junction snapshots | |
| `POST /api/junctions` | create junction | `{ id, name?, phases?, timing?, weights? }` → 201; 409 if it exists |
| `GET /api/junctions/:id` | snapshot (desired/actual, queues, scores, mode…) | |
| `POST /api/junctions/:id/commands` | operator intent | `{ type: MANUAL_GREEN_REQUEST \| RETURN_TO_AUTOMATIC, operator_id, phase_id? \| direction?, ttl_ms?, expected_version? }` |
| `GET /api/junctions/:id/history` | audit log | `type` (comma list), `direction`, `mode`, `actor`, `since`, `until`, `limit` (≤500), `before_id` (cursor) |
| `POST /api/telemetry/events` | ingest event | 202 `{status: accepted \| updated \| duplicate \| stale \| ignored_not_in_queue}`; 422 malformed; 409 idempotency conflict |
| `POST /api/controller/ack` | simulate PLC response | `{ junction_id, response: ACK \| NACK \| OFFLINE \| DELAYED_ACK, command_id?, delay_ms?, reported_signals? }` |
| `GET /api/controller/:id` · `PUT /api/controller/:id/behavior` | simulator mode | `{ mode: AUTO_ACK \| MANUAL \| AUTO_NACK \| OFFLINE \| STUCK, ack_delay_ms? }` |
| `GET /api/stream?junction_id=` | SSE `snapshot` events | pushed on every change + 1 s heartbeat |

Example:

```bash
curl -X POST localhost:4000/api/telemetry/events -H 'Content-Type: application/json' -d '{
  "event_id":"evt-001","junction_id":"junction-a","event_type":"VEHICLE_ARRIVED",
  "vehicle_id":"amb-7","vehicle_type":"EMERGENCY","direction":"EAST",
  "sequence_no":1,"timestamp":"2026-12-06T10:00:00Z"}'
```

### Demo script for evaluators

1. Add a few trucks and forklifts on different approaches and watch the scheduler rotate. The score table shows why.
2. Press **Run stress test**. The outcome table should show EMERGENCY winning, the duplicate deduped, and the late ARRIVED marked stale. The audit log shows the serialised order.
3. In the controller panel choose **MANUAL**, trigger a phase change, and let the 3 s ACK timeout fire. The junction goes to DEGRADED: clearance via YELLOW, then ALL_RED is held. Press **ACK** (repeat if a retry is pending), then **Reset fault → automatic**.
4. Choose **STUCK** to see desired/actual divergence, or **Go OFFLINE** for link loss.
5. Kill the backend (`Ctrl-C` or `kill -9`) during a GREEN and restart it. The audit log shows `RECOVERY_STARTED`, then `YELLOW`, then `ALL_RED` before any new green.
6. **+ New junction**, choose *T-junction* or *single-lane*, and drive it independently.
