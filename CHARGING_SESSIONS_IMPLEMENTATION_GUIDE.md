# CSMS Lab — Charging Sessions: Detailed Implementation Guide

> **Scope:** The complete charging-session management logic — how a session is started,
> authorized, metered, billed, remotely controlled, force-stopped, invoiced, exposed over
> OCPI, and rendered/controlled in every console view (Sessions, Overview, Stations).
>
> **Companion report:** [`ADDING_CHARGERS_AND_STATIONS_REPORT.md`](./ADDING_CHARGERS_AND_STATIONS_REPORT.md)
> covers how chargers/stations (the parents a session hangs off) are created.
>
> **Verified against source on 2026-12-22.** References use `path:line`.

---

## Table of Contents

1. [Executive summary](#1-executive-summary)
2. [Domain model and database schema](#2-domain-model-and-database-schema)
3. [Session lifecycle state machine](#3-session-lifecycle-state-machine)
4. [Starting a session](#4-starting-a-session)
5. [Live meter updates while charging](#5-live-meter-updates-while-charging)
6. [Billing engine (per-meter-tick)](#6-billing-engine-per-meter-tick)
7. [Ending a session normally](#7-ending-a-session-normally)
8. [Remote control: start and stop](#8-remote-control-start-and-stop)
9. [Force stop, reconciliation, and connector reset](#9-force-stop-reconciliation-and-connector-reset)
10. [Wallet safety auto-stop](#10-wallet-safety-auto-stop)
11. [Keeping meter data flowing (sample interval + polling)](#11-keeping-meter-data-flowing)
12. [Read APIs](#12-read-apis)
13. [Real-time events (event bus + SSE)](#13-real-time-events-event-bus--sse)
14. [Frontend — Sessions & Billing page](#14-frontend--sessions--billing-page)
15. [Frontend — Overview page session grid](#15-frontend--overview-page-session-grid)
16. [Frontend — Stations page per-connector controls](#16-frontend--stations-page-per-connector-controls)
17. [Frontend — shared stop helper, SSE hook, toasts](#17-frontend--shared-stop-helper-sse-hook-toasts)
18. [Frontend — GST invoice modal](#18-frontend--gst-invoice-modal)
19. [OCPI session exposure and commands](#19-ocpi-session-exposure-and-commands)
20. [Worked billing example](#20-worked-billing-example)
21. [Sequence diagrams](#21-sequence-diagrams)
22. [Error catalogue](#22-error-catalogue)
23. [Edge cases, quirks, and limitations](#23-edge-cases-quirks-and-limitations)
24. [End-to-end test checklist](#24-end-to-end-test-checklist)
25. [Source file index](#25-source-file-index)

---

## 1. Executive summary

A **charging session** is one transaction: one charger, one connector, one driver (`idTag`),
from start to stop, with live meter telemetry and incremental INR billing folded into a single
database row (`charging_sessions`).

The most important architectural facts:

- **Sessions are never created by the REST API.** There is no `POST /sessions`. A session row
  is created **only** when the charger confirms charging started:
  - OCPP 1.6: `StartTransaction` CALL (`ocpp16.ts:180`)
  - OCPP 2.0.1/2.1: `TransactionEvent` with `eventType: "Started"` (`ocpp201.ts:234`)
  
  "Remote Start" from the console/OCPI only sends a *command* to the charger; the session
  appears when the charger answers with one of the two frames above.
- **Billing is incremental (delta-based), in one transaction per meter tick**
  (`processMeterUpdate`, `billingService.ts:92`): each tick bills only
  `newMeter − lastMeter` at the Time-of-Day rate in force **at that tick's timestamp (IST)**,
  recomputes GST on the cumulative energy charge, and stores the running total. The wallet is
  charged **once, at the end**, inside `finalizeSessionTransaction` (`billingService.ts:143`).
- **Three protocol dialects, one internal model.** 1.6 uses `Start/Meter/StopTransaction`
  with Wh meters and a CSMS-generated numeric transaction id; 2.x uses `TransactionEvent`
  (Started/Updated/Ended) with charger-supplied string ids and unit-aware sampled values.
  Both adapters funnel into the same `sessionRepo` + billing service and emit the same SSE
  events (`session_started`, `session_updated`, `session_ended`).
- **Control is deliberately redundant:** normal remote stop (charger confirms) → `Rejected`
  escalation → **Force Stop** (CSMS finalizes locally + resets connector) → **reconcile**
  (no session, but connector stuck in `Charging` → reset to `Available`). A shared frontend
  helper (`executeGracefulRemoteStop`, `lib/remoteStop.ts`) drives this identical flow from
  all three pages that expose stop buttons.
- **Safety net:** after every meter tick, if a known user's wallet balance is below the
  running session cost, the CSMS fires a remote stop automatically
  (`triggerSafetyAutoStopIfLowWallet`, `base.ts:446`). There is **no** wallet check at start.
- **Views are SSE-driven, not polled:** initial lists come from `GET /api/sessions`, then
  `session_*` events patch React state. A 1-second frontend timer only re-renders elapsed
  clocks; it fetches nothing.

Session lifecycle at a glance:

```text
                 charger sends Start / Started
   (no row) ─────────────────────────────► ACTIVE ───────────────────────────┐
                                              │  meter ticks (MeterValues /  │
                                              │  TransactionEvent Updated)   │
                                              │  → billing deltas, SSE       │
                                              │  → CostUpdated (2.x only)    │
                                              │  → low-wallet auto-stop      │
                                              ▼                              │
                        charger sends Stop / Ended, OR remote stop accepted, │
                        OR safety auto-stop, OR operator Force Stop          │
                                              │                              │
                                              ▼                              │
                                         COMPLETED ──► invoice number minted, │
                                                      wallet deducted,      │
                                                      connector Available   │
```

---

## 2. Domain model and database schema

### 2.1 Table: `charging_sessions` (`backend/src/db/schema.sql:82-110`)

| Column | Type / constraint | Meaning |
|--------|-------------------|---------|
| `id` | `INTEGER PRIMARY KEY AUTOINCREMENT` | Internal session id (API paths, invoice padding) |
| `external_tx_id` | `TEXT NOT NULL UNIQUE` | Transaction id **as stored**: CSMS-generated 6-digit string for 1.6; charger-supplied string for 2.x |
| `charger_id` | `NOT NULL REFERENCES chargers(id) ON DELETE RESTRICT` | Owning charger |
| `connector_id` | `NOT NULL REFERENCES connectors(id) ON DELETE RESTRICT` | DB connector row (not connector number) |
| `cpo_id` | `NOT NULL REFERENCES cpo_tenants(id) ON DELETE RESTRICT` | Owning tenant (copied from charger at creation) |
| `ev_user_id` | nullable, `ON DELETE SET NULL` | Registered driver; `NULL` for guests (unknown idTags) |
| `id_tag` | `TEXT NOT NULL` | Driver tag as presented (kept even for guests) |
| `tariff_id` | nullable, `ON DELETE SET NULL` | Tariff snapshot resolved at start; billing re-resolves if null/deleted |
| `status` | `CHECK IN ('ACTIVE','COMPLETED','FAILED') DEFAULT 'ACTIVE'` | **`FAILED` is never written by any code path** — it exists only in schema, type, and the list filter (§23) |
| `meter_start_kwh` | `REAL NOT NULL DEFAULT 0` | First meter reading (kWh) |
| `last_meter_kwh` | `REAL NOT NULL DEFAULT 0` | Latest accepted reading (monotonic — §6) |
| `energy_kwh` | `REAL NOT NULL DEFAULT 0` | Cumulative billed energy = Σ deltas |
| `power_kw` | `REAL NOT NULL DEFAULT 0` | Latest reported power (0 after completion) |
| `soc_percent` | nullable `REAL` | Battery %, when the charger reports SoC |
| `voltage_v`, `current_a` | nullable `REAL` | Latest voltage/current |
| `last_meter_at` | nullable text | Timestamp of last meter tick (drives the "Meter sync" badge + auto-poll staleness) |
| `energy_cost` | `REAL NOT NULL DEFAULT 0` | Cumulative energy charge ₹ (ex-GST) |
| `gst_amount` | `REAL NOT NULL DEFAULT 0` | Cumulative GST ₹ |
| `total_cost` | `REAL NOT NULL DEFAULT 0` | `energy_cost + gst_amount` (what the wallet is charged) |
| `applied_rate_per_kwh` | `REAL NOT NULL DEFAULT 0` | Rate of the **most recent delta** (overwritten every tick — see §23) |
| `is_peak_applied` | `INTEGER 0/1` | Peak flag of the most recent delta |
| `invoice_number` | `TEXT UNIQUE`, nullable | `INV-WB-<year>-<sessionId padded to 4>`; minted at finalization |
| `stop_reason` | nullable text | `Local`, `Remote`, charger-supplied reason, `ForceStopped*`, … |
| `started_at` / `updated_at` | `TEXT NOT NULL`, default now | Creation sets both; every tick updates `updated_at` |
| `ended_at` | nullable text | Set only at finalization |

Indexes: `status`, `charger_id`, `cpo_id`, `external_tx_id`, `ev_user_id` (`schema.sql:132-136`).

### 2.2 Related tables a session touches

| Table | Session-relevant fields |
|-------|------------------------|
| `chargers` (`schema.sql:39-56`) | `charge_point_id` (WS identity), `cpo_id`, `tariff_id` (nullable), `ocpp_version`, `charger_type`, `is_online` |
| `connectors` (`schema.sql:58-69`) | `evse_id`, `connector_number`, `connector_type`, `status`. Identity = `UNIQUE(charger_id, evse_id, connector_number)` |
| `ev_users` (`schema.sql:71-80`) | `id_tag UNIQUE`, `wallet_balance`, `is_blocked` |
| `tariffs` (`schema.sql:25-37`) | `base_rate_per_kwh`, `peak_rate_per_kwh`, `peak_start_hour` (18), `peak_end_hour` (22), `gst_percent` (18), `is_default`, currency INR |

### 2.3 Types (mirrored backend/frontend)

- `ChargingSession` — the raw row (`backend/src/types.ts:118-146`, `frontend/src/types.ts:118-146`).
- `ChargingSessionWithDetails` — row + joins (`types.ts:148-166`): `charge_point_id`,
  `ocpp_version`, `charger_type`, `station_id`, `charger_is_online`, `station_name`,
  `cpo_name`, `cpo_gstin`, `connector_number`, `evse_id`, `connector_type`, `user_name`,
  `user_wallet_balance`, `tariff_name`, `gst_percent`, `base_rate_per_kwh`,
  `peak_rate_per_kwh`. **Every API list/event payload is this shape** — the views never join.
- `SessionStatus = 'ACTIVE' | 'COMPLETED' | 'FAILED'` (`types.ts:3`).
- `GstInvoice` (`types.ts:180-215`), `LowWalletCheckResult` (`types.ts:217-223`),
  `FinalizeSessionResult` (`types.ts:225-230`).

### 2.4 Repository: `sessionRepo` (`backend/src/db/repositories.ts:814-1124`)

One shared SELECT (`SESSION_SELECT_SQL`, lines 785–812): `charging_sessions.*` INNER JOINed to
charger/station/CPO/connector (so every field above is always present), LEFT JOINed to user and
tariff (null if deleted/`SET NULL`).

| Method | Lines | Behaviour |
|--------|-------|-----------|
| `listAll({status?, cpoId?, chargerId?, limit?})` | 815–846 | Dynamic WHERE on supplied filters only; `ORDER BY started_at DESC, id DESC`; LIMIT only if provided |
| `getById(id)` | 848–852 | WithDetails row |
| `getRawById(id)` | 854–858 | Bare row — used by the billing service inside transactions |
| `getByExternalTxId(txId)` | 860–864 | WithDetails by `external_tx_id` (adapter lookups, stop resolution) |
| `getActiveByChargerAndConnector(chargerId, connectorId?)` | 866–878 | Latest `ACTIVE` session. ⚠️ `connectorId` here is the **DB `connectors.id`**, not the connector number. Omitted → latest active on the charger |
| `create(input)` | 880–917 | INSERT `status='ACTIVE'`, `last_meter_kwh = meter_start_kwh`, energy/costs 0, `started_at = updated_at = input.started_at ?? now`. Returns WithDetails |
| `updateMeterAndBilling(id, input)` | 919–970 | UPDATE meter/billing columns. `soc_percent`, `voltage_v`, `current_a`, `last_meter_at` use `COALESCE(?, col)` — **passing NULL never clears** a stored value (§23) |
| `markCompleted(id, input)` | 972–1019 | `status='COMPLETED'`, `power_kw=0`, invoice, `stop_reason` (repo default `'Remote'`), `updated_at = ended_at` |
| `getOverviewStats(cpoId?)` | 1021–1123 | KPI counts, Σenergy/Σrevenue, connector distribution, per-station breakdown (Overview page) |

All SQL is parameterised via a prepared-statement cache (`repositories.ts:22-31`); there is no
ORM.

---

## 3. Session lifecycle state machine

```mermaid
stateDiagram-v2
    [*] --> ACTIVE : StartTransaction (1.6)\nTransactionEvent Started (2.x)
    ACTIVE --> ACTIVE : MeterValues / TransactionEvent Updated\n(delta billing, session_updated SSE)
    ACTIVE --> ACTIVE : safety auto-stop fired (low wallet)\n(remote stop sent, still ACTIVE until charger confirms)
    ACTIVE --> COMPLETED : StopTransaction / TransactionEvent Ended\nOR remote stop accepted + charger confirms\nOR Force Stop (CSMS-local finalize)
    COMPLETED --> COMPLETED : duplicate Stop/Ended arrives\n(alreadyFinalized = true, no double charge)
    note right of ACTIVE : FAILED exists in schema/type/filter\nbut no code path writes it
```

Invariants enforced by the billing service:

- Meter ticks and finalization only act on `ACTIVE` rows; a second finalization is a no-op
  that returns the existing result (`billingService.ts:153-163`) — this is what makes
  concurrent charger-stop + operator-stop races safe.
- `external_tx_id` uniqueness makes a duplicate `Started` for the same charger transaction a
  no-op rather than a duplicate session (§4.3).

---

## 4. Starting a session

### 4.1 Authorization (`Authorize`, both adapters)

Called by the charger before `StartTransaction`/`Started` in the normal OCPP flow, and
re-checked inside the start handlers themselves (defense in depth — a buggy charger that skips
`Authorize` is still blocked here).

| Case | 1.6 (`ocpp16.ts:163-178`) | 2.x (`ocpp201.ts:164-184`) |
|------|--------------------------|--------------------------|
| Empty idTag / token | `{idTagInfo:{status:'Invalid'}}` | `{idTokenInfo:{status:'Invalid'}}` (token = `idToken.idToken` trimmed) |
| Registered user, `is_blocked=1` | `Blocked` | `Blocked` |
| Registered user, active | `Accepted` | `Accepted` |
| **Unknown idTag** | **`Accepted`** | **`Accepted`** |

⚠️ Unknown tags are accepted everywhere and become **guest sessions** (`ev_user_id = NULL`,
`id_tag` preserved). Only a *registered + blocked* user is rejected. Blocking a user does not
interrupt an already-running session.

### 4.2 OCPP 1.6 — `StartTransaction` (`ocpp16.ts:180-234`)

1. `ensureChargerExists()` (§4.4) — charger row guaranteed.
2. Parse `connectorId` (min 1), `idTag` (default `'GUEST'`), `meterStart` (Wh), `timestamp`.
3. Look up user by idTag; if blocked → reply
   `{transactionId: 0, idTagInfo:{status:'Blocked'}}`, **no session, no connector change**.
4. `ensureConnectorExists(charger, connectorId, evse=1, 'Charging')`, then upsert the connector
   to `Charging`/`NoError` and emit `connector_status`.
5. **Transaction id is minted by the CSMS**, not taken from the charger:
   `generateNumericTransactionId()` (`ocpp16.ts:39-47`) picks a random 100000–999999 not present
   in `external_tx_id` (≤10 tries, then `Date.now() % 2e9` fallback).
6. Tariff snapshot via `resolveChargerTariff(charger)` (§4.4) → `tariff_id` (may be null),
   initial `applied_rate_per_kwh`/`is_peak_applied` **at start time**.
7. `sessionRepo.create(...)` with `meter_start_kwh = meterStartWh / 1000` (1.6 `meterStart` is
   Wh), `ev_user_id = user?.id ?? null`.
8. Emit `session_started`; reply `{transactionId, idTagInfo:{status:'Accepted'}}`.

### 4.3 OCPP 2.0.1 / 2.1 — `TransactionEvent` `Started` (`ocpp201.ts:186-288`)

1. Parse `transactionInfo.transactionId` (**required** — missing throws
   `OcppRpcError('PropertyConstraintViolation')` → gateway CALLERROR, lines 227–232),
   `evse.id` / `evse.connectorId` (default 1, min 1), `idToken` → `idTag` (default `'GUEST'`),
   first `meterValue` array.
2. Blocked-user check (only when an `idToken` was present) → `{idTokenInfo:{status:'Blocked'}}`,
   no session.
3. **Idempotency:** if a session already exists for this `external_tx_id`, do nothing further;
   reply `{idTokenInfo:{status:'Accepted'}}` (or `{}` if no token). Retried `Started` frames
   cannot double-create sessions (also backed by the UNIQUE column).
4. Otherwise: ensure connector; initial connector status from `transactionInfo.chargingState`
   via `mapChargingStateToConnectorStatus` (`ocpp201.ts:40-55`:
   `Charging→Charging`, `EVConnected→Preparing`, `SuspendedEV→SuspendedEV`,
   `SuspendedEVSE→SuspendedEVSE`, `Idle→Available`, unknown → default `Charging`);
   `meter_start_kwh` = normalized energy of the **first** meterValue (0 if none);
   tariff snapshot as in 1.6; `sessionRepo.create(...)` with the **charger-supplied** id;
   emit `session_started`; reply as above.

OCPP 2.1 (`ocpp21.ts`) **extends** the 2.0.1 adapter, so all of the above applies unchanged;
2.1 only adds unconfirmed `SEND` frame handling (logged, heartbeat touched, never answered)
and `SetDefaultTariff` push.

### 4.4 Shared start helpers (`backend/src/ocpp/adapters/base.ts`)

- **`ensureChargerExists(cpId, version)`** (lines 171–185): returns existing charger or
  auto-registers it (creating default CPO/station/tariff if needed — see the chargers report
  §7) and emits `charger_status`. Called at the top of every adapter handler.
- **`ensureConnectorExists(charger, number, evseId=1, status='Available')`** (lines 187–209):
  inserts a missing connector (type `CCS2` if DC else `Type2`, charger power inherited).
  This is how connectors beyond the provisioned count appear mid-flight.
- **`resolveChargerTariff(charger)`** (lines 154–169): charger-pinned tariff →
  CPO default (`tariffRepo.getDefaultForCpo`) → `{tariff: undefined, rate 12, isPeak false}`.
  The rate/peak snapshot is taken **now** for display; actual per-tick billing re-resolves
  (§6) via the longer chain in `resolveSessionTariff`.
- **`emitSessionEvent(name, session)`** (lines 147–152): publishes `{session}` on the event bus.

### 4.5 Remote start (operator / OCPI initiated)

Remote start does **not** create a session. It sends a command and waits for the charger to
respond with `StartTransaction`/`Started` (§8.1 for the REST endpoint and wire payloads).
Consequently the session's `started_at`, tariff snapshot and connector state are all decided
by the charger's confirmation frame, exactly as for a locally-initiated start. The console
makes no optimistic local insert either — the new card appears via SSE `session_started`.

---

## 5. Live meter updates while charging

### 5.1 OCPP 1.6 — `MeterValues` (`ocpp16.ts:236-296`)

1. Resolve session: by `transactionId` (`external_tx_id`) → else latest ACTIVE on
   (charger, connector DB id obtained from `connectorId`).
2. Non-existent or non-ACTIVE session → reply `{}` (silently dropped).
3. For **each** entry in `meterValue[]` (in order):
   - `extractMeterReadings(sampledValue)` (§5.3);
   - `currentMeterKwh` = reported energy, or the session's current `last_meter_kwh` if this
     entry carried no energy reading (power/SoC-only ticks still update telemetry);
   - `processMeterUpdate({... timestamp: entry timestamp ?? now})` (§6); chain
     `latestSession = updated`.
4. If at least one meterValue was present: emit `session_updated(latestSession)`, then run the
   low-wallet safety check (§10).
5. Reply `{}`.

### 5.2 OCPP 2.x — `TransactionEvent` `Updated` (`ocpp201.ts:290-355`)

Differences from 1.6:

- Session is found **only** by `external_tx_id` (no connector fallback); non-ACTIVE → `{}`.
- If `chargingState` present, the session's connector status is remapped (§4.3 table) and
  `connector_status` emitted — note this happens **even if there are no meterValues**, but in
  that case no `session_updated`, no `CostUpdated`, and no safety check occur.
- Per meterValue: same `processMeterUpdate` chaining as 1.6.
- After a meter-bearing update: emit `session_updated`, then fire-and-forget
  **`CostUpdated {totalCost, transactionId}`** back to the charger (`ocpp201.ts:337-345`,
  `sendCostUpdated` at 429–437; failures only debug-logged), then the safety check.
- **Standalone 2.x `MeterValues` CALLs are acknowledged with `{}` and do no billing at all**
  (`ocpp201.ts:76-79`). Live data on 2.x must arrive as `TransactionEvent` meterValues —
  including when the charger answers a `TriggerMessage` (§11).

### 5.3 Meter reading normalization (`base.ts:44-115`)

`extractMeterReadings()` scans `sampledValue[]` and picks out measurands (default measurand
when omitted: `Energy.Active.Import.Register`):

| Measurand | Normalized to | Rule |
|-----------|---------------|------|
| `Energy.Active.Import.Register` | `energyKwh` | Unit default **Wh** → ÷1000; `kWh` as-is; `MWh` ×1000; `multiplier` applied as ×10^m first (`base.ts:44-59`) |
| `Power.Active.Import` | `powerKw` | Default **W** → ÷1000; `kW` as-is; `MW` ×1000 (`base.ts:65-80`) |
| `SoC` | `socPercent` | Clamped 0–100, rounded 2dp (`base.ts:82-85`) |
| `Voltage` | `voltageV` | Raw number, round2 (no unit conversion) |
| `Current.Import` | `currentA` | Raw number, round2 (no unit conversion) |

Non-numeric values are skipped; unrecognized measurands ignored. Note the 1.6 shortcuts:
`meterStart`/`meterStop` in `Start/StopTransaction` are assumed Wh (`/1000`) regardless of any
unit fields, because 1.6 carries no unit metadata there.

### 5.4 Connector status during charging

Out-of-band `StatusNotification` CALLs also move connectors while a session runs
(1.6: `connectorId>0` → that connector on EVSE 1; `connectorId=0` → **all** connectors,
`ocpp16.ts:127-161`. 2.x: by `evseId`/`connectorId`, error code forced to `NoError`,
`ocpp201.ts:138-162`). Both upsert via `connectorRepo.upsertStatus` and emit
`connector_status`. Session `Charging` state drives the connector to `Charging` at start
(§4) and back to `Available` at end (§7) — manually reported states in between are displayed
as-is.

---

## 6. Billing engine (per-meter-tick)

File: `backend/src/services/billingService.ts`. All money math is INR, rounded with
`round2` (2dp) money / `round4` (4dp) energy (lines 20–26).

### 6.1 Tariff and rate resolution

Two resolvers exist — know both:

| Resolver | Used by | Chain |
|----------|---------|-------|
| `resolveChargerTariff(charger)` (`base.ts:154`) | Session **creation snapshot** | charger `tariff_id` → CPO default → `undefined` (rate 12 fallback) |
| `resolveSessionTariff(session)` (`billingService.ts:59-85`) | **Every billing tick + finalization** | `session.tariff_id` → charger `tariff_id` → CPO default (`getDefaultForCpo`, which itself falls back to *any* CPO's preferred tariff) → hard-coded ₹12/kWh flat, 18% GST |

Rate selection (`getApplicableRate`, lines 48–57): peak iff `isPeakHour` (lines 37–46) —
IST hour via `Asia/Kolkata` (`getIstHour`, lines 28–35); `start===end` ⇒ never peak;
`start<end` normal window; `start>end` wraps midnight. Returns peak or base rate + flag.

### 6.2 `processMeterUpdate()` step by step (lines 92–137)

Runs in **one DB transaction**; returns `undefined` (silent drop) if the session is missing or
not `ACTIVE`.

1. Resolve tariff (§6.1, session chain).
2. **Monotonic meter:** `effective = max(last_meter_kwh, reported)`;
   `deltaKwh = max(0, effective − last_meter_kwh)`. A regressing/glitching meter reading can
   never un-bill energy.
3. Rate for **this tick's timestamp** (`input.timestamp ?? now`): `ratePerKwh`, `isPeak`.
4. Money (cumulative, GST recomputed from the full energy charge each tick):
   ```text
   newEnergyKwh  = round4(energy_kwh + deltaKwh)
   newEnergyCost = round2(energy_cost + deltaKwh × rate)
   gst           = round2(newEnergyCost × gst%/100)
   total         = round2(newEnergyCost + gst)
   ```
5. Persist via `sessionRepo.updateMeterAndBilling`: `last_meter_kwh = effective`,
   power (≥0, round2; previous value kept if undefined), SoC/voltage/current
   (NULL does not clear — §2.4), `last_meter_at = updated_at = tick timestamp`,
   and **`applied_rate_per_kwh` / `is_peak_applied` overwritten with this tick's rate/flag**.

Consequences (§23 expands):

- A session spanning the peak boundary bills **blended correctly in total**, but its stored
  `applied_rate_per_kwh`/`is_peak_applied` describe only the **last** delta. History/invoice
  views therefore show "last tick's rate" next to a blended total.
- Power/SoC-only ticks (no energy delta) still refresh telemetry and `last_meter_at` at zero cost.

---

## 7. Ending a session normally

### 7.1 Charger-initiated end

**OCPP 1.6 — `StopTransaction`** (`ocpp16.ts:298-347`):
session by `transactionId` → else latest ACTIVE on charger. `meterStop` Wh→kWh,
`reason` (default `'Local'`), `timestamp` parsed. Then finalize (§7.2), clear the auto-stop
guard, reset connector `Available`, emit `session_ended` if newly finalized. **Always** replies
`{idTagInfo:{status:'Accepted'}}` — even if no session existed.

**OCPP 2.x — `TransactionEvent` `Ended`** (`ocpp201.ts:357-400`):
session by `external_tx_id`; final meter = **last** energy reading across `meterValue[]`;
stop reason = `transactionInfo.stoppedReason ?? payload.triggerReason`; same finalize
sequence; reply `{}`. Unknown session → silent `{}`.

### 7.2 `finalizeSessionTransaction()` (lines 143–221)

One DB transaction:

1. Missing session → `undefined`. Already `COMPLETED` → return existing with
   `alreadyFinalized: true` (**idempotent: no double wallet deduction, no duplicate invoice**).
2. Resolve tariff (session chain). End rate = rate at `endedAt` (not at last tick).
3. If `finalMeterKwh > last_meter_kwh`: add one last delta at the **end rate**, and overwrite
   `applied_rate_per_kwh`/`is_peak_applied` with it.
4. Recompute GST on cumulative energy cost; `total = energy + GST`.
5. Invoice number: existing ?? `generateInvoiceNumber(id)` =
   `INV-WB-<year>-<id padded to 4>` (lines 87–90; note: keyed on session id, not a sequence).
6. `sessionRepo.markCompleted(...)`: `status='COMPLETED'`, `power_kw=0`, invoice,
   `stop_reason ?? 'Local'`, `ended_at`.
7. **Wallet deduction:** if `ev_user_id` set and `total > 0`:
   `userRepo.deductBalance(userId, total)` → `ROUND(wallet_balance − total, 2)` with **no
   floor check — balances can go negative**. Zero-cost sessions just re-read the user.
   Guests (`ev_user_id = NULL`) pay nothing here; their cost lives only on the session/invoice.
8. Return `{session (raw), sessionDetails (WithDetails), user, invoiceNumber, alreadyFinalized}`.

### 7.3 GST invoice model — `buildGstInvoice(sessionId)` (lines 259–313)

Also one transaction-free read; **works for ACTIVE sessions too** (live preview;
`issued_at = ended_at ?? updated_at`, invoice number generated on-the-fly if not persisted).

- Joins session → CPO (name/code/GSTIN/email), station (`"address, city, state"`), user
  (by `ev_user_id`, else by `id_tag`; fallback name `'Guest EV Driver'`).
- Tariff looked up **only** via `session.tariff_id` (not the §6.1 chain); GST% falls back
  tariff → joined session fields → 18; currency default `'INR'`.
- GST split: CGST% = SGST% = GST%/2 (round2); CGST amount = round2(gst/2);
  **SGST amount = remainder** (`gst − cgst`) so the halves always sum exactly (lines 271–275).
- Returns the full `GstInvoice` (§2.3): seller/station/buyer blocks, tariff name, base/peak/
  applied rates, `is_peak_applied` (bool), energy, energy charges, CGST/SGST/total GST,
  total paid, timestamps, stop reason.

---

## 8. Remote control: start and stop

Shared plumbing in `base.ts` (lines 225–235, 340–369): both commands require a live registry
connection, pick the adapter by the **connection's negotiated version**, and go through
`connectionRegistry.sendCall` (15 s timeout, pending-call matching by message id).

### 8.1 Remote start — `POST /api/chargers/:chargePointId/remote-start`

Handler `api.ts:539-581`; body schema `api.ts:167-172`:
`{idTag: string 1–64 (required), connectorNumber?, connectorId?, evseId?}` (coerced positive ints;
`connectorNumber ?? connectorId` forwarded).

| Outcome | Response |
|---------|----------|
| Unknown charger '+ offline | `404 {error: Charger "<id>" not found}` |
| Known but offline | `409 {error: … is offline …}` |
| Charger/OCPP error reply (`OcppRpcError`) | `502 {error, code, details}` |
| Timeout / other error | `504` if message contains `timeout`, else `400 {error}` |
| Sent | `200 {status: response.status ?? 'Accepted', message: 'Remote start command sent', response}` |

No blocked-user or wallet pre-check is done in REST — the charger decides (its
`StartTransaction`/`Started` then hits §4 checks). Wire payloads:

- 1.6 (`ocpp16.ts:353-357`): `RemoteStartTransaction {connectorId: connectorNumber ?? 1, idTag}`
- 2.x (`ocpp201.ts:410-417`): `RequestStartTransaction {idToken:{idToken:idTag, type:'ISO14443'},
  remoteStartId: random 1..1e6, evseId: evseId ?? connectorNumber ?? 1}`

### 8.2 Remote stop — `POST /api/chargers/:chargePointId/remote-stop`

Handler `api.ts:583-737`; body `api.ts:174-181`:
`{sessionId?, externalTxId?, connectorId? (DB connector id), force?: boolean}` (default `{}`).

**Session resolution first** — `resolveActiveSessionForStop(cpId, {...})` (`base.ts:245-272`),
precedence: `sessionId` → `externalTxId` → latest ACTIVE on (charger, `connectorId`).
Supplying an id that is inactive or belongs to another charger returns `undefined`
**immediately** (no fallback down the chain). `sendRemoteStop` additionally accepts a raw
`externalTxId` with *no* DB record at all (legacy path, `base.ts:352-358`).

Then the decision tree:

```mermaid
flowchart TD
    A["POST remote-stop"] --> B{"charger row exists\nAND connected?"}
    B -- "neither" --> X1["404 CHARGER_NOT_FOUND"]
    B -- yes --> C{"connected?"}
    C -- no --> D{"active session?"}
    D -- yes + force --> F1["ForceStopped\nforce-finalize + connector reset"]
    D -- yes, no force --> X2["409 CHARGER_OFFLINE\ncanForceStop:true, sessionId"]
    D -- no --> F2["AlreadyStopped + reconcile\nstale connectors"]
    C -- yes --> E{"active session?"}
    E -- no --> F2
    E -- yes --> G["sendRemoteStop to charger"]
    G -- Accepted --> OK["200 {status, 'Remote stop command sent'}\nsession ends when charger confirms (§7)"]
    G -- Rejected + force --> F1
    G -- Rejected --> R["200 {status:'Rejected', canForceStop:true}\nUI flips button to Force Stop"]
    G -- throws --> H{"session completed\nconcurrently?"}
    H -- yes --> F2
    H -- no + force --> F1
    H -- no --> X3["502 (OcppRpcError, code+details)\nor 504/400 — all with canForceStop:true"]
```

Wire payloads: 1.6 `RemoteStopTransaction {transactionId: numeric if finite else string}`
(`ocpp16.ts:363-368`); 2.x `RequestStopTransaction {transactionId: String}` (`ocpp201.ts:424-426`).
An `Accepted` reply does **not** complete the session — completion still happens when the
charger's `StopTransaction`/`Ended` arrives (§7). Until then the card stays ACTIVE live.

---

## 9. Force stop, reconciliation, and connector reset

- **`forceFinalizeActiveSession(charger, session, stopReason='ForceStopped')`** (`base.ts:310-338`):
  calls `finalizeSessionTransaction` with **no final meter** (bills up to last known meter at
  the *current* end-rate GST recompute), clears the auto-stop guard, resets the connector to
  `Available` using the finalized session's EVSE/number, emits `connector_status` and (if newly
  finalized) `session_ended`. Stop reasons written by the REST paths:
  `ForceStoppedOffline` (offline+force), `ForceStoppedAfterReject` (rejected+force),
  `ForceStoppedAfterError` (send threw + force).
- **`reconcileStaleConnectors(charger, connectorId?)`** (`base.ts:277-304`): for each connector
  in `{Charging, SuspendedEV, SuspendedEVSE, Finishing, Occupied}` (`base.ts:237-243`) that has
  **no** ACTIVE session, reset to `Available`/`NoError` + emit. Returns the reset list (its
  length surfaces as `resetConnectors` in `AlreadyStopped` responses). This is the repair path
  for connectors left "Charging" by a dropped connection or a missed stop frame.
- **Connector reset endpoint** — `POST /api/chargers/:chargePointId/connectors/:connectorId/reset-status`
  (`api.ts:739-787`; `:connectorId` = DB connector id): manual one-connector version of
  reconcile. `400` invalid id · `404 CHARGER_NOT_FOUND` / connector not on charger ·
  `409` if that connector has an ACTIVE session (`…stop the session first`, with `sessionId`) ·
  else upserts `Available`, emits `connector_status`, returns the bare `Connector`.

---

## 10. Wallet safety auto-stop

- `checkLowWalletBalance(sessionId)` (`billingService.ts:223-257`): user by `ev_user_id`,
  else by `id_tag`; missing session/user → `isLow:false`; `isLow = wallet_balance < total_cost`
  (strict). Guests (`ev_user_id` null and unknown tag) are therefore exempt.
- `triggerSafetyAutoStopIfLowWallet(cpId, sessionId, externalTxId)` (`base.ts:446-476`):
  fire-and-forget `sendRemoteStop`; an in-flight `Set` per session suppresses duplicate stops —
  added before sending, removed only on send error or when the session actually ends
  (`clearAutoStopGuard` called in both adapters' end paths and in force-finalize).
- Invoked **only** from meter paths after a meter-bearing update: 1.6 `MeterValues`
  (`ocpp16.ts:288`), 2.x `TransactionEvent Updated` (`ocpp201.ts:347`). Not invoked at start,
  on connector-only updates, or by any timer — see §23.

---

## 11. Keeping meter data flowing (sample interval + polling)

Live cards are only as fresh as the charger's meter frames. Three mechanisms stack:

1. **Boot configuration** (`gateway.ts:204-215`): 500 ms after a successful
   `BootNotification` response (once per connection), send sample-interval = 5 s —
   1.6: `ChangeConfiguration {key:'MeterValueSampleInterval', value:'5'}`;
   2.x: `SetVariables` `SampledDataCtrlr.TxUpdatedInterval` (`base.ts:419-442`).
   Failures are swallowed; mechanism 3 covers refusal.
2. **Immediate first read** (`gateway.ts:217-227`): 1.5 s after `StartTransaction`/`Started`,
   `requestLiveMeterValues()` (`gateway.ts:108-131`) sends `TriggerMessage(MeterValues)`
   unless unsupported/in-flight. A `Rejected`/`NotImplemented` reply (or matching
   `OcppRpcError`) marks the charger `triggerUnsupported` until reconnect — polling then stops
   permanently for that connection. (⚠️ The connector number is read from top-level
   `payload.connectorId`, which 2.x frames nest under `evse` — usually undefined there, §23.)
3. **Staleness poller** (`gateway.ts:519-537`): every 4 s, for each ACTIVE session on a
   connected, trigger-capable charger whose `last_meter_at ?? started_at` is ≥ 4.5 s old,
   trigger a meter read for that session's connector number. One poll per charger in flight.

Manual equivalents (`api.ts:789-871`):

- `POST …/trigger-meter {connectorNumber?}` — invalid connector values silently ignored;
  `404 CHARGER_NOT_FOUND` unknown+offline, `409 CHARGER_OFFLINE` known+offline; success
  `{status, message:'TriggerMessage(MeterValues) sent', response}`. Wire: 1.6
  `{requestedMessage:'MeterValues', connectorId?}`; 2.x `{…, evse:{id:1, connectorId}}`
  when a connector is given (`base.ts:399-417`).
- `POST …/sample-interval {seconds?}` — default 5, must be finite 1–3600 (`400` otherwise;
  validated **after** connectivity checks, so 404/409 win). Success message echoes the rounded
  seconds. This is the *5s Interval* button on the OCPP Inspector page; session pages don't use it.

⚠️ On 2.x, trigged reads only bill if the charger answers with `TransactionEvent` meterValues;
a plain 2.x `MeterValues` CALL is a no-op (§5.2).

---

## 12. Read APIs

### 12.1 `GET /api/sessions` (`api.ts:877-912`)

| Query param | Rule | Effect |
|-------------|------|--------|
| `cpoId` | `parseOptionalCpoId` (`api.ts:46-56`); invalid → 400 | Tenant scope (console CPO filter) |
| `status` | uppercased; must be `ACTIVE`/`COMPLETED`/`FAILED` else `400` | Status filter |
| `chargerId` | positive int else `400` | Single-charger filter (unused by the UI) |
| `limit` | positive int else `400`, capped `Math.min(n, 500)` | Row cap (UI sends none — see §23) |

Response: bare `ChargingSessionWithDetails[]`, newest first (`repositories.ts:843-845`).

### 12.2 `GET /api/sessions/:id/invoice` (`api.ts:914-928`)

Invalid id → `400`; unknown → `404 {error: 'Session <id> not found'}`; else `200` `GstInvoice`
(§7.3) — including for ACTIVE sessions.

### 12.3 Overview aggregation

`GET /api/overview?cpoId=` (`api.ts:279-305`) returns KPIs (online/total chargers, active
sessions, Σenergy, Σrevenue incl. GST), per-station breakdown, connector-status distribution,
and the ACTIVE list — all from `sessionRepo.getOverviewStats()` + `listAll({status:'ACTIVE'})`.
Revenue sums `total_cost` over **all** sessions incl. still-active running totals.

---

## 13. Real-time events (event bus + SSE)

Backend: typed `EventEmitter` bus (`backend/src/events/eventBus.ts`, max 100 listeners);
`GET /api/events` (`api.ts:234-273`) streams `event: <name>\ndata: <json>` with a 25 s
heartbeat comment, optional `?cpoId=` server-side filter (events carrying a different
`cpo_id` are dropped; `ocpp_log` has none and always passes), cleanup on socket close.

Session-relevant events (payload `{session: ChargingSessionWithDetails}`, `base.ts:147-152`):

| Event | Emitted when | Call sites |
|-------|--------------|------------|
| `session_started` | Session row created | `ocpp16.ts:228`, `ocpp201.ts:284` |
| `session_updated` | Meter-bearing tick processed (after **all** meterValues of the frame) | `ocpp16.ts:287`, `ocpp201.ts:335` |
| `session_ended` | **Newly** finalized (not on duplicate stop) | `ocpp16.ts:339`, `ocpp201.ts:394`, `base.ts:333` (force) |
| `connector_status` | Connector upsert/reset | start, StatusNotification, Updated-remap, end, reconcile, reset-status |
| `charger_status` | Connect/disconnect/heartbeat/boot | Gateway + adapters (drives `charger_is_online` on cards) |

Frontend transport (`frontend/src/hooks/useSse.ts`): one `EventSource('/api/events')` in
`SseProvider`; named listeners per event; on error it reconnects with backoff
1500 ms ×1.5 → max 10 s, reset on open; malformed frames are ignored.
`useSseEvent(events, handler)` keeps the latest handler in a ref (no stale closures).
App-level toasts (`App.tsx`): `session_started` → info *"Session started on {cpId} ({idTag})"*;
`session_ended` → success with kWh + ₹ total; **`session_updated` has no toast** (silent patch).

---

## 14. Frontend — Sessions & Billing page

File: `frontend/src/pages/SessionsPage.tsx` (621 lines). Route tab `sessions` (`App.tsx`).
Receives the global CPO filter as `selectedCpoId`.

### 14.1 Data loading and timers

- `loadSessions(silent)` (lines 66–87): parallel
  `api.getSessions({status:'ACTIVE', cpoId})` + `({status:'COMPLETED', cpoId})`
  (`lib/api.ts:253-256`). Non-silent shows the full-page spinner (only while both lists are
  empty, lines 213–220); silent sets the header Refresh spinner. Errors toast only non-silent.
- Runs on mount and whenever `selectedCpoId` changes (lines 89–91).
- **1-second tick** (`tick` state, lines 93–97, `void tick` at 211): exists solely to re-render
  so `formatDuration(started_at)` advances with zero fetching (§13).

### 14.2 Tabs

`Tabs defaultValue="active"` (line 242): **Active Sessions** (Activity icon + count badge,
`info` variant when >0) and **Completed History & Invoices** (History icon + raw completed
count badge — unfiltered). Empty-active state explains the two ways to start (Stations remote
start or a simulator), lines 265–275.

### 14.3 Active session cards (lines 277–452)

Grid `lg:grid-cols-2`, blue-tinted border. Per session:

```ts
const hasSoc    = session.soc_percent !== null && session.soc_percent !== undefined;
const isOffline = session.charger_is_online === 0;
const canForce  = isOffline || forceStopIds.has(session.id);   // line 281
```

**Header:** presence dot (pulsing emerald online / amber offline) · `charge_point_id` (mono) ·
`OCPP 1.6J|2.0.1|2.1` badge · `TX #{external_tx_id}` badge · `Offline` warning badge when
offline · subtitle `{station_name} ({cpo_name}) · Connector #{n} ({type})`.

**Actions:**

| Button | Behaviour |
|--------|-----------|
| **Fetch Meter** | Disabled when polling this session or charger offline. `api.triggerMeter(cpId, connector_number)` (`lib/api.ts:235-242`); success toast shows the charger's reply status; **no local state change** — the card updates when the resulting `session_updated` SSE arrives. State: `pollingMeterId` (lines 176–186) |
| **Remote Stop / Force Stop** | Destructive; label/tooltip flip when `canForce`. Click → shared helper (§17) with `{sessionId, externalTxId, connectorId, force: canForce}` and callbacks below. `stoppingId` disables while in flight (lines 143–174) |

Stop callbacks on this page: `onReconciled` → remove card + clear force flag + silent reload;
`onCanForceStop` → add to `forceStopIds` (button becomes Force Stop); `onRefresh` → silent reload.

**Telemetry tiles (4-up grid):**

| Tile | Content |
|------|---------|
| EV Driver | `user_name \|\| 'Guest'`, `id_tag` mono beneath |
| Elapsed | `formatDuration(started_at)` live-ticking; subtext start time-of-day |
| Energy / Power | `formatKwh(energy_kwh)`; `{power_kw.toFixed(2)} kW` + optional `· {voltage_v} V · {current_a} A` |
| Live Total (incl. GST) | `formatINR(total_cost)`; subtext `{energy_cost} + {gst_amount} GST` |

**Status row:** SoC — progress bar + `%` when reported; else badge `Waiting / N/A (AC)` for AC
chargers or `Waiting for SoC`. Meter-sync badge: `Meter sync HH:MM:SS` (outline) when
`last_meter_at` set, else warning `Awaiting first MeterValues`. Rate text
`Rate: {applied_rate}/kWh` + `Peak ToD` (warning) / `Base Rate` (outline) badge from
`is_peak_applied`. (Recall: this rate is the *last delta's* rate, §6.2.)

### 14.4 SSE handling on this page (lines 99–141)

All four handlers patch local state in place; tenant guard
(`selectedCpoId !== null && session.cpo_id !== selectedCpoId → ignore`) on the three session
events:

- `session_started` / `session_updated`: identical upsert — replace by `id`, else prepend.
- `charger_status`: **no tenant guard**; sets `charger_is_online` on cards matching
  `charge_point_id` **or** `charger_id` (lines 118–126 — broader match than elsewhere, §23).
- `session_ended`: remove from active, clear force flag, **prepend to completed** (deduped by
  id) — the session jumps tabs without a refetch.

### 14.5 Completed History tab (lines 455–611)

Filters are **100% client-side** over the already-loaded completed list
(`filteredCompleted` memo, lines 193–209):

- Search (lowercase substring over `charge_point_id`, `station_name`, `id_tag`,
  `user_name`, `invoice_number`, `external_tx_id`);
- Protocol select `ALL|1.6|2.0.1|2.1`;
- ToD select `ALL|PEAK|BASE` on `is_peak_applied`.

Table columns (8): **Invoice/TX** (`invoice_number || SESSION-{id}`, subtext TX) ·
**Charger & Station** (cpId + OCPP badge, station beneath) · **EV User** (`user_name||'Guest'`
+ idTag) · **Duration** (`formatDuration(started, ended)` + end datetime) ·
**Energy** (right) · **ToD Rate** (`{applied_rate}/kWh` + Peak/Base badge) ·
**Total Paid** (right; subtext `incl. {gst} GST`) · **Receipt** → *View GST Invoice* button
opens the modal (§18). Empty filter result: one spanning cell.

---

## 15. Frontend — Overview page session grid

File: `frontend/src/pages/OverviewPage.tsx`. Data via `api.getOverview(cpoId)` (`lib/api.ts:154`)
→ `{kpis, stationBreakdown, connectorDistribution, activeSessions}` (`fetchOverview`, lines 64–81);
same 1 s tick trick (lines 87–91) for elapsed clocks.

**KPI cards** (lines 277–353): Online Chargers (`{online}/{total}` + progress + `% WebSocket
connected`) · Active Sessions (count + pulsing `Live` pill when >0) · Total Energy ·
Total Revenue incl. GST (ToD + 18% GST note). Charts (energy/revenue by station bar, connector
distribution donut) are non-session aggregates from §12.3.

**Active grid** (lines 500–627): deliberately a *subset* of the Sessions card — header
(cpId, OCPP badge, `#{external_tx_id}`, Offline badge; subtitle station · connector# —
no CPO/type, no presence dot), **Stop/Force Stop button only** (same `canForce` rule and shared
helper, lines 183–208; `onReconciled` removes locally + silent overview refetch), 4 mini-metrics
(Driver = `user_name || id_tag` single-line, Elapsed, `Energy · {power.toFixed(1)} kW`,
Live Cost total only), SoC row. **No Fetch Meter, no meter-sync badge, no rate badge, no
voltage/current.**

**SSE differences vs Sessions page** (§14.4): `session_started` upserts **and** syncs
`kpis.activeSessions` **and** refetches overview; `session_ended` likewise; but
`session_updated` (lines 130–143) only patches the card — KPIs/charts stay stale until the
next started/ended/connector event or manual refresh. `charger_status` matches on
`charge_point_id` only (no `charger_id`, no tenant guard) and refetches.

---

## 16. Frontend — Stations page per-connector controls

File: `frontend/src/pages/StationsPage.tsx`. Sessions surface here indirectly: the page loads
ACTIVE sessions alongside stations/chargers (`loadAll`, line 189) purely to decide which
connector buttons to enable.

**Matching a session to a connector row** (lines 928–947):

```ts
activeSession = activeSessions.find(s =>
  s.charger_id === charger.id &&
  (s.connector_id === conn.id
   || (s.evse_id === conn.evse_id && s.connector_number === conn.connector_number)
   || charger.connectors.length === 1))            // single-connector fallback (§23)
canForceStop  = hasActiveSession && (!isOnline || forceStopConnectorKeys.has(stopKey))
isStaleStatus = !hasActiveSession && ['Charging','SuspendedEV','SuspendedEVSE','Finishing'].includes(conn.status)
canStart      = isOnline && !hasActiveSession && ['Available','Preparing','Occupied'].includes(conn.status)
```

**Exactly one control group renders per connector** (lines 977–1053):

| State | Button(s) | Behaviour |
|-------|-----------|-----------|
| Has active session | **Remote Stop / Force Stop** (destructive; disabled while stopping) | Shared helper with `{sessionId, externalTxId, connectorId: conn.id, force}`; label from `canForceStop` |
| Stale status, no session | **Reset Status** (+ Remote Start if online and status ≠ `Charging`) | `api.resetConnectorStatus` → patch returned connector locally; 404/409 → info toast + silent reload (lines 511–544) |
| Otherwise | **Remote Start** (disabled unless `canStart`, tooltip explains why) | Opens dialog below |

**Remote Start dialog** (lines 1387–1464; opener `openRemoteStart` lines 436–441):

- Names the wire action by version (`RemoteStartTransaction` vs `RequestStartTransaction`).
- EV-user select lists **all** users as `{name} ({id_tag}) · {wallet} [BLOCKED]` — blocked
  users are selectable here; the REST layer does no pre-check (§8.1), the charger refuses via §4.
  Preselects the first non-blocked user; a custom idTag input **overrides** the dropdown.
- Submit: `api.remoteStart(cpId, {connectorNumber, evseId, idTag})` → toast
  *"Remote start sent to {cpId} (Connector #{n}) for {idTag}"*, dialog closes. No local session
  insert — appearance is via SSE.

**SSE on this page** (lines 251–338): `session_started/updated` upsert into `activeSessions`
(flipping buttons start↔stop live); `session_ended` removes + clears that connector's force key
(key `` `${charge_point_id}-${connector_id}` ``).

---

## 17. Frontend — shared stop helper, SSE hook, toasts

### 17.1 `executeGracefulRemoteStop()` (`frontend/src/lib/remoteStop.ts:18-69`)

The single stop flow used by Sessions, Overview, and Stations pages. Inputs:
`{sessionId?, externalTxId?, connectorId?, force?, label?}` + callbacks
`{onReconciled?, onCanForceStop?, onRefresh?}`. It calls `api.remoteStop` (`lib/api.ts:212-227`)
and branches on the result:

| Result | Toast | Callback |
|--------|-------|----------|
| `200 status='ForceStopped'` | success (server message) | `onReconciled` |
| `200 'AlreadyStopped'` or `reconciled:true` | info "state synced" | `onReconciled` |
| `200 'Rejected'` | **warning** "…rejected remote stop — click Force Stop" | `onCanForceStop` only (caller flips its button; no refresh) |
| `200` anything else (normal Accepted) | generic success "Remote stop sent" | **none** — card removal waits for `session_ended` SSE |
| throw `ApiError 404` | info "no longer available — refreshing" | `onRefresh` |
| throw `ApiError.canForceStop` (409 offline / 502 / 504…) | warning + "click Force Stop" | `onCanForceStop` **and** `onRefresh` |
| other throw | error toast | — |

`canForceStop`/`sessionId`/`code` ride on `ApiError` (`lib/api.ts:16-38,59-74`), populated from
the server's error bodies — the backend's §8.2 tree is what makes this escalation work.

### 17.2 SSE hook and toasts

Covered in §13: `SseProvider` single stream + exponential-backoff reconnect
(`useSse.ts:52-99`), `useSseEvent` latest-handler ref (lines 150–167), App toasts for
started/ended only. All pages are mounted conditionally by tab (`App.tsx:92-98`), so
unmounted pages' subscriptions are torn down while App-level toasts persist; the global CPO
filter (`selectedCpoId`, `App.tsx:17`) is threaded into every page's fetch and SSE guards.

---

## 18. Frontend — GST invoice modal

File: `frontend/src/components/GstInvoiceModal.tsx`. Props `{sessionId, open, onOpenChange}`
(lines 25–29).

- **Fetch lifecycle:** effect loads `api.getSessionInvoice(id)` (`lib/api.ts:257-258`) when
  `open && sessionId!==null`; closing clears invoice/error (lines 70–77). Loading → spinner
  *"Generating itemized GST invoice…"*; error → message + **Retry** button re-calling load
  (lines 168–178).
- **Display:** seller banner (CPO name/code/GSTIN/email; `TAX INVOICE` badge, invoice no.,
  issued time, TX id) → Station card (name, `"address, city, state"`, cpId/OCPP/type badges)
  and Billed-To card (user or *Guest Driver*, idTag, email?, session span, duration, stop
  reason?) → itemized table: energy row (tariff name, Peak/Base badge with the *plan's*
  peak/base rate, qty `formatKwh`, `@ applied_rate`, amount) → Taxable Value → CGST (%) →
  SGST (%) → **Total Paid (incl. {gst}% GST = {total_gst})**. Footer: HSN/SAC 998719 note.
- **Exports** (helpers lines 31–49: CSV cell escaping for `,`/`"`/newline; Blob download):
  - **CSV** (lines 83–137): 23 columns (invoice … stop reason), money `toFixed(2)`, energy
    `toFixed(3)`, ToD as `Peak ToD`/`Base Rate`; file `{invoice_number}.csv`.
  - **JSON** (lines 139–146): raw invoice object → `{invoice_number}.json`.
  - **Print / Save PDF**: `window.print()`; header/actions carry `no-print`, invoice body
    `printable-invoice` CSS hooks (lines 151, 182, 365–387).

---

## 19. OCPI session exposure and commands

File: `backend/src/routes/ocpi.ts`, mounted `/ocpi`, envelope
`{data, status_code:1000, status_message:'Success', timestamp}` (errors use 2001 invalid
payload / 2003 unknown object; list replies set `X-Total-Count`/`X-Limit`).

| Endpoint | Role | Session behaviour |
|----------|------|-------------------|
| `GET /ocpi/2.2.1/sessions` | SENDER | All sessions (limit 500) via `mapSessionToOcpi` (lines 209–242): `id`=DB id, `kwh`, token `{uid:id_tag,type:'RFID'}`, `authorization_reference`=external tx, `location_id`, `evse_uid`=charge_point_id, `connector_id`=String(number), cost `{excl_vat: energy_cost, incl_vat: total_cost}`, status `ACTIVE→ACTIVE`, `COMPLETED→COMPLETED`, else `INVALID` |
| `GET /ocpi/2.2.1/cdrs` | SENDER | COMPLETED only → `mapSessionToOcpiCdr` (lines 244–314): `id = invoice_number ?? CDR-<id>`, one charging period (ENERGY volume + TIME volume hours round4 — note connector standard hardcoded `IEC_62196_T2_COMBO`), totals. `end_date_time`/`total_time` fall back to `now` if `ended_at` null |
| `POST /ocpi/2.2.1/commands/START_SESSION` | RECEIVER | Validates token (`uid` required) + `location_id`; blocked user → `{result:'REJECTED', timeout:15}`; charger by `evse_uid` else first **online** charger at location, missing/offline → `{result:'UNKNOWN_LOCATION'}`; else internal `sendRemoteStart` (§8.1 wire) → `ACCEPTED`; any throw → `REJECTED` + message. Always HTTP 200 envelope. `response_url` accepted but never called (§23) |
| `POST /ocpi/2.2.1/commands/STOP_SESSION` | RECEIVER | Resolves by numeric DB id else `external_tx_id`; missing/not ACTIVE → `{result:'UNKNOWN_SESSION'}`; charger offline/missing → `REJECTED`; else `sendRemoteStop` (no force fallback, unlike §8.2) → `ACCEPTED`/`REJECTED` |

Tokens (`PUT …/tokens/…`, `POST …/tokens/:uid/authorize`) write the same `is_blocked` flag the
OCPP adapters consult (§4.1), so a partner-blocked token blocks the next hardware start too.

---

## 20. Worked billing example

Setup: tariff base ₹12/kWh, peak ₹22/kWh, peak window 18:00–22:00 IST, GST 18%.
Charger tariff = this plan. Session starts 17:58 IST.

| # | Tick (IST) | Meter reading | Δ billed | Rate used | energy_kwh (cum) | energy_cost (cum) | GST | total_cost | applied_rate stored |
|---|-----------|---------------|----------|-----------|------------------|--------------------|-----|-----------|---------------------|
| — | 17:58 start | 10 000 Wh → 10.000 kWh | — | 12 (snapshot) | 0 | ₹0.00 | ₹0.00 | ₹0.00 | 12 / base |
| 1 | 18:10 | 13.500 kWh | 3.500 | **22** (peak) | 3.500 | 3.5×22 = ₹77.00 | ₹13.86 | ₹90.86 | 22 / peak |
| 2 | 18:40 | 13.400 kWh (glitch ↓) | 0 (monotonic clamp) | 22 | 3.500 | ₹77.00 | ₹13.86 | ₹90.86 | 22 / peak |
| 3 | 22:05 (+0.500 final at stop) | 14.000 kWh | 0.500 | **12** (endedAt 22:05, base) | 4.000 | 77 + 6 = ₹83.00 | ₹14.94 | ₹97.94 | **12 / base** |

Finalization: invoice `INV-WB-2026-0007` (say session id 7); wallet deducted ₹97.94 once;
connector → `Available`. Note the display trap (§6.2): the row now shows
`applied_rate = ₹12/base` beside a ₹97.94 total that was actually billed mostly at peak —
`4.000 kWh × 12 ≠ 83.00`. The **total is always right**; the rate fields describe only the
last delta. GST split on the invoice: CGST ₹7.47, SGST ₹14.94 − ₹7.47 = ₹7.47.

---

## 21. Sequence diagrams

### 21.1 OCPP 1.6 full lifecycle

```mermaid
sequenceDiagram
    participant CP as Charger (1.6)
    participant AD as ocpp16 adapter
    participant BILL as billingService
    participant UI as Console (SSE)
    CP->>AD: Authorize {idTag}
    AD-->>CP: Accepted (Blocked only if registered+blocked)
    CP->>AD: StartTransaction {connectorId, idTag, meterStart(Wh)}
    AD->>AD: connector→Charging; mint numeric txId; tariff snapshot
    AD->>BILL: sessionRepo.create(ACTIVE, meterStart/1000)
    AD-->>CP: {transactionId, Accepted}
    AD-->>UI: session_started
    loop every MeterValueSampleInterval (5s) + TriggerMessage reads
        CP->>AD: MeterValues {transactionId, meterValue[]}
        AD->>BILL: processMeterUpdate ×N (delta billing, IST ToD, GST recompute)
        AD-->>UI: session_updated (+ CostUpdated n/a on 1.6)
        AD->>AD: low-wallet? → RemoteStopTransaction (auto-stop)
    end
    CP->>AD: StopTransaction {transactionId, meterStop(Wh), reason}
    AD->>BILL: finalize (idempotent): final delta, invoice no., wallet deduct
    AD->>AD: connector→Available
    AD-->>UI: session_ended
```

### 21.2 OCPP 2.x update with cost push

```mermaid
sequenceDiagram
    participant CP as Charger (2.0.1/2.1)
    participant AD as ocpp201 adapter
    participant BILL as billingService
    CP->>AD: TransactionEvent Started {transactionInfo{transactionId, chargingState}, idToken, meterValue[]}
    AD->>BILL: create session (idempotent by external_tx_id); connector from chargingState map
    AD-->>CP: {idTokenInfo:{status:'Accepted'}}
    loop TransactionEvent Updated
        CP->>AD: Updated {transactionId, chargingState, meterValue[]}
        AD->>BILL: processMeterUpdate per meterValue
        AD-->>CP: CostUpdated {totalCost, transactionId} (fire-and-forget)
        Note over AD,CP: low wallet → RequestStopTransaction
    end
    CP->>AD: TransactionEvent Ended {transactionId, stoppedReason, meterValue[]}
    AD->>BILL: finalize with last energy reading
    AD-->>CP: {}
```

### 21.3 Operator remote stop → rejection → force stop

```mermaid
sequenceDiagram
    participant UI as SessionsPage card
    participant API as POST remote-stop
    participant CP as Charger
    participant DB as sessionRepo/billing
    UI->>API: {sessionId, externalTxId, connectorId, force:false}
    API->>CP: RemoteStopTransaction / RequestStopTransaction
    CP-->>API: {status:'Rejected'}
    API-->>UI: 200 {status:'Rejected', canForceStop:true} → button flips to Force Stop
    UI->>API: {sessionId, ..., force:true}
    API->>DB: forceFinalize (last known meter, stopReason ForceStoppedAfterReject)
    DB->>DB: connector→Available, invoice minted, wallet deducted
    API-->>UI: 200 {status:'ForceStopped', reconciled:true}
    Note over UI: card removed via onReconciled + session_ended SSE
```

---

## 22. Error catalogue

| Situation | Surface | Result |
|-----------|---------|--------|
| Missing `transactionInfo.transactionId` (2.x) | OCPP | CALLERROR `PropertyConstraintViolation` (gateway) |
| Blocked user `Authorize`/`Start`/`Started` | OCPP | `Blocked` status; no session created |
| Empty idTag/token | OCPP | `Invalid` status |
| Meter tick for unknown/completed session | OCPP | `{}` reply, silently dropped |
| Unknown session on Stop/Ended | OCPP | 1.6: `{idTagInfo:{status:'Accepted'}}`; 2.x: `{}` — never an error |
| `GET /sessions` bad `status`/`chargerId`/`limit`/`cpoId` | REST | `400` with specific message |
| `GET /sessions/:id/invoice` bad/unknown id | REST | `400` / `404 Session <id> not found` |
| Remote start: unknown charger | REST | `404` |
| Remote start: known charger offline | REST | `409` offline |
| Remote start: OCPP CALLERROR / timeout | REST | `502 {code, details}` / `504` (timeout in message) |
| Remote stop: unknown + offline | REST | `404 {code:'CHARGER_NOT_FOUND'}` |
| Remote stop: offline + active, no force | REST | `409 {code:'CHARGER_OFFLINE', canForceStop:true, sessionId}` |
| Remote stop: charger `Rejected`, no force | REST | `200 {status:'Rejected', canForceStop:true, sessionId}` |
| Remote stop: send throws, session still ACTIVE | REST | `502` (RPC, with code/details) or `504`/`400` — all `canForceStop:true` |
| Trigger-meter / sample-interval offline/unknown | REST | `409 CHARGER_OFFLINE` / `404 CHARGER_NOT_FOUND`; sample-interval range `400` |
| Reset-status: connector missing / has active session | REST | `404` / `409 …stop the session first` (+`sessionId`) |
| OCPI commands: bad payload | OCPI | HTTP 400, status_code 2001 |
| OCPI START: blocked token / no charger | OCPI | `200 {result:'REJECTED'}` / `{result:'UNKNOWN_LOCATION'}` |
| OCPI STOP: unknown/inactive session | OCPI | `200 {result:'UNKNOWN_SESSION'}` |
| Frontend stop helper: 404 | UI | info toast + refresh (card was stale) |
| Frontend stop helper: `canForceStop` error | UI | warning toast; button → Force Stop; refresh |

---

## 23. Edge cases, quirks, and limitations

1. **`FAILED` is dead code.** The enum value exists in schema/type/filter/OCPI mapping, but no
   path ever writes it — ended sessions are always `COMPLETED`, even force-stopped or
   charger-rejected ones.
2. **Guests ride free authorization-wise.** Unknown idTags are `Accepted` and create guest
   sessions (`ev_user_id=NULL`); they are never wallet-charged and exempt from auto-stop.
   Only registered+blocked users are refused. There is no "unknown tag" policy toggle.
3. **No wallet check at start; balances can go negative.** Protection is purely reactive after
   meter ticks (§10), and final deduction has no floor. A guest/unknown-tag session can also
   accumulate arbitrary cost.
4. **`applied_rate_per_kwh` / `is_peak_applied` describe only the last delta** (§6.2, §20).
   Blended totals are correct, but history rows and the invoice's "@ rate" line will not
   multiply out on sessions that crossed a ToD boundary. The invoice's Peak/Base badge comes
   from the same last-delta flag.
5. **Invoice tariff lookup is narrower than billing's.** `buildGstInvoice` reads only
   `session.tariff_id` (then joined snapshots, then defaults), while billing re-resolves via
   charger/CPO. If the session's tariff was null or deleted, invoice plan rates may fall back
   to joined/applied values that differ from what billing used.
6. **NULL telemetry can never clear.** `COALESCE` in `updateMeterAndBilling` means once
   SoC/voltage/current/`last_meter_at` are set they stick even if later ticks report nothing
   (power is the exception: undefined/none → keeps previous too; only completion zeroes it).
7. **2.x standalone `MeterValues` is a no-op** (§5.2) — simulators must send
   `TransactionEvent`. Likewise 2.x `NotifyReport`/`NotifyEvent` are swallowed.
8. **Trigger-poll connector quirk** (§11): the post-start immediate poll reads a top-level
   `connectorId` that 2.x frames don't carry, and 2.x `TriggerMessage` always targets
   `evse.id = 1`. The 4 s staleness poller (session's real connector number) compensates.
9. **Disconnects strand sessions.** Socket close only marks the charger offline
   (`gateway.ts:486-494`); ACTIVE sessions/connectors stay frozen indefinitely until an
   operator force-stops (§9) or the charger reconnects and ends the transaction. There is no
   timeout-based expiry.
10. **Remote `Accepted` ≠ stopped.** After a successful remote-stop command the session remains
    ACTIVE (and keeps billing any further ticks) until the charger's Stop/Ended lands; the
    generic-success UI path does no local removal and relies on that `session_ended` SSE
    (`remoteStop.ts:52`) — if the charger never confirms, the operator must escalate manually.
11. **Duplicate-end safe, duplicate-start safe, but asymmetric identities:** 1.6 ignores the
    charger's transaction id entirely (CSMS-minted, §4.2) while 2.x trusts the charger's
    verbatim — a 2.x charger reusing an old `transactionId` will collide with the UNIQUE
    constraint and its `Started` becomes a silent no-op replying `Accepted`.
12. **Force stop bills to the last known meter** at the *current* rate (§9) — energy delivered
    after the last tick (or while offline) is unbilled, and the connector reset is CSMS-side
    only; a still-charging physical EVSE is out of sync until it reports status.
13. **Overview KPIs lag on `session_updated`** (§15) — revenue/energy KPI cards refresh only on
    started/ended/connector/charger events or manual refresh, though the session card itself
    patches live.
14. **Sessions page `charger_status` has no tenant guard** and matches by `charger_id` too
    (§14.4); similarly Overview matches by charge-point id only. Cross-tenant online flips can
    therefore briefly patch a filtered view (values are the charger's own, so impact is cosmetic).
15. **Stations page single-connector fallback** (§16): with one connector, any session on that
    charger is attributed to it regardless of EVSE/number — fine for 1-connector chargers,
    misleading if a lazy second connector exists in DB but not in the loaded list.
16. **Completed history is unbounded client-side.** The page fetches all COMPLETED sessions
    (no `limit` sent; API cap would be 500 anyway) and filters in memory (§14.5) — fine at lab
    scale, not at production scale. No pagination exists anywhere in the sessions UI.
17. **Blocked users are selectable in the Remote Start dialog** (§16) — the REST layer has no
    pre-check; failure surfaces only as the charger's refusal (no session, generic toast flow).
18. **OCPI `response_url` is accepted and ignored** — command results are synchronous HTTP
    replies only; there is no async callback. CDR connector standard is hardcoded regardless
    of actual connector type (§19).
19. **Invoice for an ACTIVE session is generatable** (§7.3) with an on-the-fly (unpersisted)
    invoice number and `issued_at = updated_at` — the UI only exposes it for completed rows,
    but the API does not forbid it.
20. **No session mutation surface in REST:** no create/edit/delete/pause endpoints. Correctness
    relies entirely on charger frames + the stop escalation ladder (§8.2/§9).

---

## 24. End-to-end test checklist

**Happy path (per OCPP version):**
1. Connect charger; send `BootNotification` → `Accepted`; meter interval configured (5 s).
2. `Authorize` known user → `Accepted`; `StartTransaction`/`Started` → session card appears on
   Sessions + Overview (SSE, no refresh), connector → `Charging`.
3. Send meter ticks (Wh for 1.6; kWh + `unitOfMeasure` for 2.x) → energy/power/SoC/total tick
   live on all views; `Meter sync` badge updates; 2.x charger receives `CostUpdated`.
4. Stop (charger-initiated) → card moves Active → Completed; invoice opens with CGST+SGST;
   wallet decreased by exactly `total_cost` (Tariffs & EV Users page).

**Authorization & billing edges:**
5. Blocked user (`BLOCKED_99`-style): `Authorize` → `Blocked`; start attempt → no session.
6. Unknown tag → session starts as Guest; completion deducts nothing.
7. Peak-boundary session (§20 shape): total blends rates; verify GST = 18% of cumulative
   energy cost at every tick in the OCPP Inspector / API response.

**Control paths:**
8. Remote Start from Stations → charger accepts → session appears; Remote Stop → accepted →
   charger sends Stop/Ended → completed.
9. Remote Stop with a simulator that replies `Rejected` → button becomes **Force Stop** →
   click → session completes CSMS-side, connector `Available`, wallet deducted to last meter.
10. Disconnect charger mid-session → card shows Offline, button is Force Stop → force-stop
    completes it; reconnect → no duplicate session.
11. Remote-stop an idle connector with stale `Charging` status → `AlreadyStopped` +
    **Reset Status** path returns it to `Available`.
12. Low wallet: set user balance below a few ticks of cost → after a meter tick the CSMS
    auto-sends stop (visible in OCPP Inspector OUT frames); no duplicate stops on later ticks.

**Views:**
13. Sessions history: search by invoice/TX/tag, filter by protocol and Peak/Base; open invoice;
    Export CSV (check escaping), Export JSON, Print.
14. Overview: start/stop sessions → KPI Active count tracks; note `session_updated` alone does
    not refresh revenue KPI (§23.13).
15. OCPI (optional): `GET /ocpi/2.2.1/sessions` + `/cdrs`; START/STOP commands → same session
    lifecycle as console remote control.

---

## 25. Source file index

| Concern | File | Key lines |
|---------|------|-----------|
| `charging_sessions` schema | `backend/src/db/schema.sql` | 82–110 (indexes 132–136) |
| Session repository | `backend/src/db/repositories.ts` | 785–1123 (`create` 880–917, `updateMeterAndBilling` 919–970, `markCompleted` 972–1019) |
| Billing: ToD rates, meter ticks, finalize, wallet check, invoice | `backend/src/services/billingService.ts` | 28–57, 92–137, 143–221, 223–257, 259–313 |
| Meter normalization, session events, tariff resolvers | `backend/src/ocpp/adapters/base.ts` | 44–115, 117–169 |
| Stop resolution, reconcile, force-finalize, auto-stop guard | `backend/src/ocpp/adapters/base.ts` | 237–338, 340–369, 444–480 |
| Remote start/stop wire commands (shared) | `backend/src/ocpp/adapters/base.ts` | 225–235, 399–442 |
| OCPP 1.6 session handlers | `backend/src/ocpp/adapters/ocpp16.ts` | 163–347 (remote: 349–369) |
| OCPP 2.x TransactionEvent | `backend/src/ocpp/adapters/ocpp201.ts` | 40–55, 164–403 (remote: 405–437) |
| OCPP 2.1 deltas | `backend/src/ocpp/adapters/ocpp21.ts` | 13–89 |
| Sample interval, immediate + staleness meter polling | `backend/src/ocpp/gateway.ts` | 44–45, 108–131, 204–227, 519–537 |
| REST: remote-start / remote-stop / reset / trigger / interval | `backend/src/routes/api.ts` | 539–871 |
| REST: sessions list + invoice | `backend/src/routes/api.ts` | 877–928 |
| REST: overview aggregates | `backend/src/routes/api.ts` | 279–305 |
| SSE stream | `backend/src/routes/api.ts` | 234–273 |
| OCPI sessions/CDRs/commands | `backend/src/routes/ocpi.ts` | 209–314, 415–428, 500–602 |
| Types (session, invoice, wallet) | `backend/src/types.ts` / `frontend/src/types.ts` | 118–230 / 118–215 |
| Sessions page (active cards + history) | `frontend/src/pages/SessionsPage.tsx` | 66–209, 242–452, 455–611 |
| Overview session grid/KPIs | `frontend/src/pages/OverviewPage.tsx` | 64–208, 277–353, 500–627 |
| Stations per-connector controls + Remote Start dialog | `frontend/src/pages/StationsPage.tsx` | 178–207, 436–544, 928–1053, 1387–1464 |
| Shared graceful-stop helper | `frontend/src/lib/remoteStop.ts` | 18–69 |
| API client (sessions/remote) | `frontend/src/lib/api.ts` | 16–38, 201–258 |
| SSE provider/hook, App toasts | `frontend/src/hooks/useSse.ts`, `frontend/src/App.tsx` | 34–167 / 52–79 |
| GST invoice modal | `frontend/src/components/GstInvoiceModal.tsx` | 51–146, 148–393 |
