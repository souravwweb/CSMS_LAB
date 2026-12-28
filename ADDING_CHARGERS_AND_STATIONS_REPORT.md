# CSMS Lab — Adding Chargers and Stations: Detailed Logic Report

> **Scope:** How stations and chargers (charge points) are created in this codebase — every entry
> point, validation rule, default value, database write, and UI refresh step.
>
> **Verified against source on 2026-12-21.** File references below use `path:line` so each claim
> can be checked directly in the code.

---

## Table of Contents

1. [Executive summary](#1-executive-summary)
2. [Domain model — how stations and chargers relate](#2-domain-model--how-stations-and-chargers-relate)
3. [The three ways a charger can appear](#3-the-three-ways-a-charger-can-appear)
4. [Adding a station manually (operator flow)](#4-adding-a-station-manually-operator-flow)
5. [Adding a charger manually — pre-registration](#5-adding-a-charger-manually--pre-registration)
6. [Connector provisioning logic](#6-connector-provisioning-logic)
7. [Auto-registration when a charger connects over WebSocket](#7-auto-registration-when-a-charger-connects-over-websocket)
8. [BootNotification upgrade: `Pending` → `Accepted`](#8-bootnotification-upgrade-pending--accepted)
9. [Lazy safety-net creation (`ensureChargerExists` / `ensureConnectorExists`)](#9-lazy-safety-net-creation)
10. [Related mutations (location, tariff, move station)](#10-related-mutations)
11. [Reading stations and chargers back](#11-reading-stations-and-chargers-back)
12. [Frontend refresh and live updates after creation](#12-frontend-refresh-and-live-updates-after-creation)
13. [Worked examples](#13-worked-examples)
14. [Error catalogue](#14-error-catalogue)
15. [Edge cases, quirks, and limitations found in the code](#15-edge-cases-quirks-and-limitations-found-in-the-code)
16. [End-to-end test checklist](#16-end-to-end-test-checklist)
17. [Source file index](#17-source-file-index)

---

## 1. Executive summary

There is **no seed data**. `seedDatabaseIfEmpty()` deliberately creates nothing
(`backend/src/db/seed.ts:8-11`):

> *"Intentionally seeds no mock CPOs, stations, chargers, tariffs, or EV users. All chargers and
> live topology arrive dynamically from OCPP WebSocket connections (or can be created manually
> in the Admin Panel)."*

Therefore every station and charger in the system is created by one of these paths:

| # | Path | Who initiates | Backend entry point | Created record state |
|---|------|---------------|---------------------|----------------------|
| A | **Add Station** (manual) | Operator in the console | `POST /api/stations` → `stationRepo.create()` | Station row only, 0 chargers |
| B | **Register Charger** (manual pre-registration) | Operator in the console | `POST /api/chargers` → `chargerRepo.createWithConnectors()` | Charger `is_online = 0`, `boot_status = 'Pending'`, plus N connector rows |
| C | **WebSocket auto-registration** | Physical/simulated charger | `chargerRepo.autoRegisterCharger()` from the OCPP gateway on connect, from `BootNotification` handlers, and from `ensureChargerExists()` | Charger `is_online = 1`, one connector; a default CPO / station / tariff are created if none exist |

Key design facts:

- A station **must belong to a CPO tenant** (`stations.cpo_id` is `NOT NULL` with a foreign key).
  A charger **must belong to a station and a CPO** and **may** carry an explicit tariff.
- Manual creation is **pre-registration only**: it writes database rows but does not open any
  connection. The charger shows as *Offline / Pending* until it actually connects over OCPP.
- Auto-registration is the opposite: it is driven by a live connection, marks the charger online
  immediately, and invents missing parents (CPO → station → tariff) so a simulator can be used
  with zero operator setup.
- All charger creation — manual or automatic — funnels into **one repository method**,
  `chargerRepo.createWithConnectors()` (`backend/src/db/repositories.ts:439`), which inserts the
  charger and its connectors inside a single SQLite transaction. Station creation funnels into
  `stationRepo.create()` (`backend/src/db/repositories.ts:132`).

---

## 2. Domain model — how stations and chargers relate

### 2.1 Hierarchy

```text
cpo_tenants  (the operator company, e.g. "WBSEDCL")
└── stations         (a physical site / hub, e.g. "Salt Lake Sector V Hub")
    └── chargers     (one OCPP charge point, identified by charge_point_id, e.g. "WB-CP-101")
        └── connectors   (sockets; identified by charger + evse_id + connector_number)

tariffs      (price plans, owned by a CPO; optionally pinned onto a charger)
```

### 2.2 Database schema

Defined in `backend/src/db/schema.sql`. The database is a single SQLite file
(`backend/data/csms.db`) opened with `journal_mode = WAL` and `foreign_keys = ON`
(`backend/src/db/database.ts:17-18`, re-applied in `initDatabase()` at lines 23–24).
Foreign-key enforcement is what makes the parent-existence checks meaningful at the SQL level.

#### `stations` table (`schema.sql:13-23`)

| Column | Type / constraint | Meaning |
|--------|-------------------|---------|
| `id` | `INTEGER PRIMARY KEY AUTOINCREMENT` | Internal station id (used by the API) |
| `cpo_id` | `NOT NULL REFERENCES cpo_tenants(id) ON DELETE RESTRICT` | Owning CPO. Deleting a CPO that still has stations is blocked |
| `name` | `TEXT NOT NULL` | Display name. **Not unique** — two stations may share a name |
| `address` | `TEXT NOT NULL` | Street address (required at API level; see §4) |
| `city` | `TEXT NOT NULL DEFAULT 'Kolkata'` | Defaulted again in the repository if omitted |
| `state` | `TEXT NOT NULL DEFAULT 'West Bengal'` | Defaulted again in the repository if omitted |
| `latitude` / `longitude` | `REAL`, nullable | Optional geo coordinates; no pair constraint in SQL |
| `created_at` | ISO-8601 UTC text default | Set explicitly by the repository (`nowIso()`) |

#### `chargers` table (`schema.sql:39-56`)

| Column | Type / constraint | Meaning |
|--------|-------------------|---------|
| `id` | `INTEGER PRIMARY KEY AUTOINCREMENT` | Internal charger id |
| `charge_point_id` | `TEXT NOT NULL UNIQUE` | The OCPP identity from the WebSocket URL `/ocpp/<charge_point_id>`. This uniqueness is the main duplicate guard |
| `station_id` | `NOT NULL REFERENCES stations(id) ON DELETE CASCADE` | Deleting a station would delete its chargers (no delete endpoint exists — see §15) |
| `cpo_id` | `NOT NULL REFERENCES cpo_tenants(id) ON DELETE RESTRICT` | Owning CPO (denormalised from the station, stored on the charger itself) |
| `tariff_id` | nullable, `ON DELETE SET NULL` | Optional explicit tariff; `NULL` means "use the CPO default at billing time" |
| `ocpp_version` | `CHECK IN ('1.6','2.0.1','2.1') DEFAULT '1.6'` | Protocol the charger speaks |
| `charger_type` | `CHECK IN ('AC','DC_FAST') DEFAULT 'AC'` | Power class |
| `max_power_kw` | `REAL NOT NULL DEFAULT 22.0` | Nameplate power |
| `vendor`, `model`, `serial_number`, `firmware_version` | `TEXT NOT NULL DEFAULT ''` | Identity strings, filled from `BootNotification` when auto-registered |
| `is_online` | `INTEGER NOT NULL DEFAULT 0` | `1` while a WebSocket connection is live |
| `last_heartbeat_at` | nullable text | Last OCPP `Heartbeat` / WS `pong` time |
| `boot_status` | `TEXT NOT NULL DEFAULT 'Pending'` | `Pending` → `Accepted` after `BootNotification` |

#### `connectors` table (`schema.sql:58-69`)

| Column | Type / constraint | Meaning |
|--------|-------------------|---------|
| `charger_id` | `NOT NULL REFERENCES chargers(id) ON DELETE CASCADE` | Owning charger |
| `evse_id` | `INTEGER NOT NULL DEFAULT 1` | EVSE number. OCPP 2.x chargers use one EVSE per connector; OCPP 1.6 uses EVSE 1 with many connectors |
| `connector_number` | `INTEGER NOT NULL DEFAULT 1` | Connector number within the EVSE |
| `connector_type` | `TEXT NOT NULL DEFAULT 'Type2'` | e.g. `Type2`, `CCS2`, `CHAdeMO`, `GB/T` |
| `max_power_kw` | `REAL NOT NULL DEFAULT 22.0` | Per-connector power |
| `status` | `TEXT NOT NULL DEFAULT 'Available'` | `Available`, `Preparing`, `Charging`, `Faulted`, … |
| `error_code` | `TEXT NOT NULL DEFAULT 'NoError'` | Last connector error |
| | `UNIQUE(charger_id, evse_id, connector_number)` | A connector is identified by this triple |

Indexes exist on `stations(cpo_id)`, `chargers(station_id)`, `chargers(cpo_id)`, and
`chargers(charge_point_id)` (`schema.sql:125-129`), which are exactly the lookups creation and
listing perform.

### 2.3 Shared types

The same shapes are mirrored in TypeScript on both sides:

- Backend: `Station`, `StationWithDetails`, `Charger`, `ChargerWithDetails`, `Connector`
  in `backend/src/types.ts:29-105`.
- Frontend: identical interfaces in `frontend/src/types.ts:29-105`, plus the create-input
  interfaces `CreateStationInput` and `CreateChargerInput` in `frontend/src/lib/api.ts:98-120`.

`StationWithDetails` adds `cpo_name`, `cpo_code`, `charger_count`, `online_charger_count`.
`ChargerWithDetails` adds `station_name`, `station_latitude/longitude`, `cpo_name`, `cpo_code`,
`tariff_name`, and the nested `connectors` array. Creation endpoints return these enriched
shapes, so the UI can refresh without a second fetch.

---

## 3. The three ways a charger can appear

```mermaid
flowchart TD
    subgraph manual["Manual (operator)"]
        A1["Stations page<br/>Register Charger dialog"] --> A2["POST /api/chargers<br/>api.ts:405"]
        A2 --> A3["chargerRepo.createWithConnectors<br/>repositories.ts:439"]
    end
    subgraph auto1["Automatic — connection"]
        B1["WS connect /ocpp/&lt;id&gt;<br/>gateway.ts:422"] --> B2{"charger exists?"}
        B2 -- "no" --> B3["autoRegisterCharger<br/>boot_status=Pending<br/>gateway.ts:452"]
        B2 -- "yes" --> B4["updateConnectionStatus online<br/>gateway.ts:443"]
    end
    subgraph auto2["Automatic — first frame"]
        C1["BootNotification CALL<br/>ocpp16.ts:82 / ocpp201.ts:88"] --> C2["autoRegisterCharger<br/>vendor/model/serial/firmware<br/>boot_status=Accepted"]
        C3["Any other CALL<br/>Heartbeat, StatusNotification…"] --> C4["ensureChargerExists<br/>base.ts:171"]
    end
    A3 --> DB[("SQLite: chargers + connectors")]
    B3 --> DB
    B4 --> DB
    C2 --> DB
    C4 --> DB
```

Stations have only two creation paths: the manual `POST /api/stations`, and the fallback
creation inside `autoRegisterCharger()` when no station exists at all (§7.2).

---

## 4. Adding a station manually (operator flow)

### 4.1 Frontend — the "Add Station" dialog

File: `frontend/src/pages/StationsPage.tsx`.

**Opening the dialog** (`openAddStation`, line 340): the form is reset with sensible defaults —
CPO pre-selected to the globally selected tenant filter (`selectedCpoId`) or the first tenant,
city `Kolkata`, state `West Bengal`, blank name/address/coordinates.

**Form fields** (dialog at lines 1069–1196):

| Field | Input | Notes |
|-------|-------|-------|
| CPO Tenant | Select of all tenants (`name (code)`) | Required; drives `cpo_id` |
| Station Name | Text, `required` | e.g. *"Howrah Maidan Fast Hub"* |
| Street Address | Text | Placeholder shown; see fallback below |
| City / State | Text | Pre-filled `Kolkata` / `West Bengal` |
| Latitude / Longitude | Number inputs, `min/max` attributes | Optional; paired (see validation) |
| **Use Current Location** button | `navigator.geolocation.getCurrentPosition` (line 554) | Fills both fields with `toFixed(6)` values; errors surface as a toast |

**Coordinate validation** is centralised in `parseLatLongPair()` (lines 89–110) and reused by
both the create dialog and the later *Edit Lat/Long* dialog:

- both blank → `{ latitude: null, longitude: null }` (accepted);
- exactly one blank → error *"Please enter both latitude and longitude"*;
- non-numeric or out of range → latitude must be in `[-90, 90]`, longitude in `[-180, 180]`.

**Submit** (`handleCreateStation`, lines 354–384):

1. Guard: CPO selected and name non-blank, otherwise a toast error and no request.
2. Validate the coordinate pair (above).
3. Call `api.createStation(...)` (`frontend/src/lib/api.ts:168-172`) with trimmed values and
   these **frontend fallbacks**: empty address → `'Sector V, Salt Lake'`, empty city →
  `'Kolkata'`, empty state → `'West Bengal'`. (The backend would reject an empty address —
  see §4.2 — so the UI silently substitutes one.)
4. On success: toast `Station "<name>" created`, close the dialog, `loadAll(true)` (silent
  refresh, §12). On failure: toast the server error message; the dialog stays open.

There is no `Delete` or full-edit UI for stations: after creation only the **location**
(lat/long) can be changed (§10.1).

### 4.2 Backend — `POST /api/stations`

Handler in `backend/src/routes/api.ts:349-373`. Steps:

1. **Validate body** with `createStationSchema` (lines 113–121) via `parseBody()` (lines 58–72).
   A Zod failure returns **HTTP 400** `{ error: "<field>: <message>", details: … }`.

   | Field | Rule |
   |-------|------|
   | `cpo_id` | `z.coerce.number().int().positive()` — required, coerced from string |
   | `name` | trimmed string, 1–120 chars |
   | `address` | trimmed string, 1–300 chars |
   | `city` | optional trimmed string, 1–80 chars |
   | `state` | optional trimmed string, 1–80 chars |
   | `latitude` | optional nullable number, −90…90 |
   | `longitude` | optional nullable number, −180…180 |

   > Note: the *pair* rule (both or neither) is **not** in this schema — it is enforced by the
   > frontend and by the `PATCH …/location` schema (§10.1), but a direct API caller may store
   > latitude without longitude. See §15.

2. **Check the CPO exists**: `cpoRepo.getById(data.cpo_id)`; if missing → **HTTP 404**
   `CPO tenant <id> not found`. (This pre-check gives a clean error; the FK would also catch it.)
3. **Insert** via `stationRepo.create()` (§4.3) and return **HTTP 201** with the enriched row.
4. SQLite errors are mapped by `handleSqliteError()` (lines 74–86): `UNIQUE` → 409, `FOREIGN KEY`
   → 400, anything else → 500 with a generic message (the real error is logged server-side).

### 4.3 Repository — `stationRepo.create()` (`repositories.ts:132-155`)

- Single parameterised `INSERT` into `stations` (prepared-statement cache, lines 22–31; all
  queries in the codebase are parameterised, so no SQL injection surface).
- Defaults applied here as a second layer: `city ?? 'Kolkata'`, `state ?? 'West Bengal'`,
  `latitude ?? null`, `longitude ?? null`, `created_at = nowIso()`.
- Returns `this.getById(lastInsertRowid)`, i.e. the row joined with its CPO name/code and
  `charger_count = 0`, `online_charger_count = 0` (`listAll`/`getById` SQL at lines 90–124 uses
  `LEFT JOIN chargers … COUNT(ch.id)`).

### 4.4 Sequence (manual station)

```mermaid
sequenceDiagram
    participant U as Operator
    participant FE as StationsPage.tsx
    participant API as POST /api/stations
    participant DB as stationRepo / SQLite
    U->>FE: Add Station → fill form → Create Station
    FE->>FE: parseLatLongPair() validation + fallbacks
    FE->>API: { cpo_id, name, address, city, state, latitude, longitude }
    API->>API: Zod parse (400 on failure)
    API->>DB: cpoRepo.getById(cpo_id) — 404 if missing
    API->>DB: INSERT INTO stations …
    DB-->>API: row
    API-->>FE: 201 StationWithDetails (counts = 0)
    FE->>FE: toast success, close dialog, loadAll(true)
```

---

## 5. Adding a charger manually — pre-registration

### 5.1 Frontend — the "Register Charger" dialog

File: `frontend/src/pages/StationsPage.tsx`, dialog at lines 1198–1385, open logic at
`openRegisterCharger` (line 386), submit at `handleCreateCharger` (lines 404–434).

**Defaults when opened:** station pre-selected to the currently filtered station card
(`selectedStationId`) or the first station; tariff pre-selected to the first tariff (or `NONE`
if none); OCPP version `2.0.1`; type `DC_FAST`; power `60` kW; vendor `Delta Electronics`;
model `DC Wallbox 60kW`; connectors `2`; connector type `CCS2`.

**Fields:**

| Field | Input | Behaviour |
|-------|-------|-----------|
| Charge Point ID | Text, `required`, monospace | Becomes the `/ocpp/<id>` URL segment and the unique key |
| Station | Select of stations (`name (cpo_code)`) | Required; its `cpo_id` is sent along (see below) |
| OCPP Version | Select: `1.6` (shown "OCPP 1.6J"), `2.0.1`, `2.1` | Stored verbatim; also drives connector numbering (§6) |
| Charger Type | Select: `AC` / `DC Fast` | **Side effect:** choosing AC sets power `22` and connector type `Type2`; DC Fast sets `60` and `CCS2` (lines 1266–1272) |
| Max Power (kW) | Number, min 1 | Sent as `max_power_kw`; `|| 22` fallback in submit |
| Connectors | Number 1–8 | Sent as `connectors_count` (shorthand path, §6) |
| Connector Type | Select: `CCS2`, `Type2`, `CHAdeMO`, `GB/T` | Sent as `connector_type` |
| Tariff Plan | Select: `NONE` = *"Use CPO Default"*, or a tariff id | `NONE` is sent as explicit `null` (important — §5.3) |
| Vendor / Model | Text | Fallbacks in submit: `'Generic'` / `'OCPP EVSE'` |

**Submit logic** (`handleCreateCharger`):

1. Guard: charge-point id non-blank and a station chosen, else toast error.
2. Look up the chosen station in local state to obtain its `cpo_id` — the UI sends
   `cpo_id: station?.cpo_id` explicitly.
3. Call `api.createCharger(...)` (`frontend/src/lib/api.ts:186-190`, input type at lines
   108–120). Note the UI never sends `serial_number`, `firmware_version`, or an explicit
   `connectors` array — only the count/type shorthand.
4. Success → toast `Charger <id> registered`, close, `loadAll(true)`. Failure (e.g. duplicate
   id → 409) → toast the server message.

### 5.2 Backend — `POST /api/chargers`

Handler in `backend/src/routes/api.ts:405-472`. Steps, in order:

1. **Validate body** with `createChargerSchema` (lines 123–148). Key rules:

   | Field | Rule |
   |-------|------|
   | `charge_point_id` | trimmed string, 1–64 chars, required |
   | `station_id` | coerced positive int, required |
   | `cpo_id` | optional coerced positive int |
   | `tariff_id` | optional, nullable coerced positive int |
   | `ocpp_version` | enum `1.6` / `2.0.1` / `2.1`, default `'1.6'` |
   | `charger_type` | enum `AC` / `DC_FAST`, default `'AC'` |
   | `max_power_kw` | optional number, `> 0` and `≤ 1000` |
   | `vendor`, `model`, `serial_number`, `firmware_version` | optional strings ≤ 80 chars |
   | `connectors_count` | optional int, **1–8** |
   | `connector_type` | optional string, 1–32 chars |
   | `connectors` | optional explicit array of `{ evse_id?, connector_number (required), connector_type?, max_power_kw? (≤1000), status? }` |

2. **Resolve the station**: `stationRepo.getById(data.station_id)`; missing → **404**
   `Station <id> not found`.
3. **Resolve the CPO**: `resolvedCpoId = data.cpo_id ?? station.cpo_id` (line 415). If the
   caller omits `cpo_id`, it is inherited from the station. If it cannot be found → **404**.
   > The backend does **not** verify that a supplied `cpo_id` equals the station's CPO — a
   > direct API caller could create a charger whose `cpo_id` disagrees with its station.
   > The UI always sends the station's own CPO, and the "move station" flow (§10.3) re-derives
   > both together, so in practice they stay consistent.
4. **Duplicate guard**: `chargerRepo.getByChargePointId(...)` → **409**
   `Charger "<id>" already exists` (backed by the `UNIQUE` column constraint as a second line
   of defence, mapped to 409 by `handleSqliteError`).
5. **Resolve the tariff** (§5.3).
6. **Resolve power** (§5.4) and **build the connector list** (§6).
7. **Insert** via `chargerRepo.createWithConnectors(...)` (§5.5) → **201** with
   `ChargerWithDetails` (charger + station/CPO/tariff names + connectors).

### 5.3 Tariff resolution (three-way)

```ts
let resolvedTariffId: number | null = data.tariff_id ?? null;
if (resolvedTariffId !== null) {
    if (!tariffRepo.getById(resolvedTariffId)) → 404 Tariff <id> not found
} else if (data.tariff_id === undefined) {
    resolvedTariffId = tariffRepo.getDefaultForCpo(resolvedCpoId)?.id ?? null;
}
```

(`api.ts:426-434`) — the three cases are:

| Caller sends | Stored `tariff_id` | Effect at billing time |
|--------------|--------------------|------------------------|
| a tariff id | that id (validated to exist) | Charger-pinned tariff wins |
| `null` explicitly | `NULL` | Billing falls back: charger tariff → CPO default → hard-coded ₹12/kWh + 18% GST (`resolveChargerTariff`, `base.ts:154-169`) |
| field omitted | CPO's default tariff id copied in (or `NULL` if the CPO has none) | Same price, but pinned at creation time |

**Consequence worth knowing:** the console's *"Use CPO Default"* option sends explicit `null`,
so UI-registered chargers store `NULL` and resolve their price dynamically. A raw API caller
who omits the field gets the default **copied** onto the row. Both bill identically today, but
they diverge if the CPO default later changes: `NULL` follows the new default; a copied id does
not.

`tariffRepo.getDefaultForCpo()` itself (`repositories.ts:196-204`) picks the CPO's tariff ordered
by `is_default DESC, id ASC`; if that CPO has **no** tariff at all, it falls back to the
highest-preference tariff of **any** CPO (see §15).

### 5.4 Power resolution

```ts
const maxPower = data.max_power_kw ?? (data.charger_type === 'DC_FAST' ? 60 : 22);
```

(`api.ts:436`; the repository re-applies the same default at `repositories.ts:464`.)
Explicit power always wins; otherwise AC → 22 kW, DC Fast → 60 kW.

### 5.5 Repository — `chargerRepo.createWithConnectors()` (`repositories.ts:439-524`)

The single funnel for all charger creation:

1. Wraps everything in `db.transaction(...)` — charger row + all connector rows commit or roll
   back together (better-sqlite3 synchronous transactions).
2. Computes defaults: `chargerType ?? 'AC'`, `maxPower ?? (DC_FAST ? 60 : 22)`,
   `ocpp_version ?? '1.6'`, empty strings for vendor/model/serial/firmware, `tariff_id ?? null`.
3. Inserts the charger with creation-time state:
   `is_online = input.is_online ?? 0`, `last_heartbeat_at = now` only if online else `NULL`,
   `boot_status = input.boot_status ?? 'Pending'`, `created_at = now`.
   → For **manual** registration this means: **offline, `Pending`, no heartbeat** — a pure
   pre-registration record.
4. Determines connectors: explicit array if non-empty, else one default connector
   (EVSE 1 / connector 1, `CCS2` for DC else `Type2`, charger power, `Available`) — lines 490–501.
5. Inserts each connector with `error_code = 'NoError'`, per-connector defaults
   (`evse_id ?? 1`, type by charger class, power = charger power, status `Available`).
6. Returns `getById(newId)` — the fully joined `ChargerWithDetails`.

> If the explicit connector list contains a duplicate `(evse_id, connector_number)` pair, the
> `UNIQUE(charger_id, evse_id, connector_number)` constraint aborts the transaction and the API
> returns 409 — no half-created charger is left behind.

### 5.6 Sequence (manual charger)

```mermaid
sequenceDiagram
    participant U as Operator
    participant FE as StationsPage.tsx
    participant API as POST /api/chargers
    participant R as repositories.ts
    U->>FE: Register Charger → fill form → Register Charger
    FE->>API: { charge_point_id, station_id, cpo_id, tariff_id|null, ocpp_version,<br/>charger_type, max_power_kw, vendor, model, connectors_count, connector_type }
    API->>API: Zod validate (400 on failure)
    API->>R: station exists? (404) · CPO = body ?? station.cpo_id (404)<br/>charge_point_id unique? (409) · tariff exists? (404)
    API->>API: resolve tariff / power / connector list
    API->>R: createWithConnectors() — one DB transaction
    R->>R: INSERT charger (offline, Pending) + INSERT connectors
    R-->>API: ChargerWithDetails
    API-->>FE: 201
    FE->>FE: toast, close dialog, loadAll(true)
    Note over FE: charger appears Offline until it connects via /ocpp/&lt;id&gt;
```

---

## 6. Connector provisioning logic

Connectors are **always provisioned at charger-creation time** in the manual path; there is no
separate "add connector" endpoint. Logic in `api.ts:437-451`:

1. **Explicit list wins.** If the caller sends a non-empty `connectors` array, it is used
   verbatim (each entry defaulted in the repository).
2. **Otherwise expand the shorthand:** `count = connectors_count ?? 1`,
   `type = connector_type ?? (DC_FAST ? 'CCS2' : 'Type2')`, and generate `count` connectors
   numbered according to the OCPP version — this mirrors how the protocols address connectors:

   | OCPP version | Generated rows | Addressing model |
   |--------------|----------------|------------------|
   | `1.6` | `evse_id = 1`, `connector_number = 1..count` | One EVSE, many connectors |
   | `2.0.1` / `2.1` | `evse_id = 1..count`, `connector_number = 1` | One connector per EVSE |

   Every generated connector inherits the charger's resolved `max_power_kw` and starts as
   `Available` / `NoError`.

3. **Repository backstop:** if `createWithConnectors` ever receives an empty/absent list, it
   creates exactly one default connector (§5.5 step 4). This is the path auto-registration
   relies on conceptually, although auto-registration passes an explicit single connector.

Connectors can also appear **later, lazily**: when a connected charger reports status or starts
a transaction on an EVSE/connector that was never provisioned, `ensureConnectorExists()`
upserts it (`base.ts:187-209`, §9). The Stations page also renders such late connectors
correctly via SSE (§12).

---

## 7. Auto-registration when a charger connects over WebSocket

This is the path that makes simulators "just work": point any OCPP client at
`ws://<host>/ocpp/<chargePointId>` with a supported subprotocol and a charger row appears —
no console steps needed.

### 7.1 Gateway connection handling

File: `backend/src/ocpp/gateway.ts`, `setupOcppGateway()` (lines 389–547).

1. **URL parsing** (`parseChargePointIdFromUrl`, lines 64–75): the path must match
   `/ocpp/<single-segment>` exactly; the segment is URL-decoded and trimmed. Anything else →
   HTTP 404 on upgrade.
2. **Subprotocol negotiation** (lines 77–95, 392–399): the client must offer one of
   `ocpp2.1`, `ocpp2.0.1`, `ocpp1.6` in `Sec-WebSocket-Protocol`; the server picks by priority
   `2.1 > 2.0.1 > 1.6`. Missing/unsupported → HTTP 400. The winner maps to internal version
   `2.1` / `2.0.1` / `1.6` (`subprotocolToVersion`, lines 51–62). **The negotiated version,
   not anything in the payload, decides how the charger is classified at auto-registration.**
3. **Connection registered** in the in-memory `connectionRegistry` (line 435; a reconnect
   replaces and closes any previous socket for the same id).
4. **Existence check** (`chargerRepo.getByChargePointId`, line 441):
   - *Exists* → `updateConnectionStatus(id, true, version)` sets `is_online = 1`, refreshes
     `ocpp_version` and `last_heartbeat_at`, then emits `charger_status` over SSE (lines 442–450).
   - *Unknown* → `chargerRepo.autoRegisterCharger({ charge_point_id, ocpp_version, boot_status: 'Pending' })`
     (lines 452–456), then emits `charger_status`. **The charger row is created at connect
     time, before any OCPP frame — hence `Pending`,** to be upgraded by `BootNotification` (§8).
5. **Liveness:** WS `pong` updates heartbeat + emits status (lines 460–466); a 30 s ping timer
   terminates sockets that missed a pong (lines 502–517); on `close`, the charger is marked
   offline and `charger_status` is emitted (lines 486–494).

### 7.2 `chargerRepo.autoRegisterCharger()` (`repositories.ts:526-619`)

Two behaviours depending on whether the charge point is already known:

**Already exists → update, never duplicate** (lines 535–547): calls `updateBootInfo()` with the
supplied version/vendor/model/serial/firmware, `boot_status ?? 'Accepted'`, `is_online = 1`,
`last_heartbeat_at = now`. Fields not supplied keep their previous values
(`updateBootInfo`, lines 639–678, uses `?? existing.…` per column).

**New charger → create the missing parents, in one transaction** (lines 549–616):

1. **Default CPO**: `cpoRepo.getDefault()` — first active tenant (`is_active = 1 ORDER BY id`,
   lines 53–57). If the database has *no* CPO at all, create one:
   `name 'Connected OCPP Network'`, `code 'LIVE-CPO'`, empty GSTIN/email, active.
2. **Default station**: first station of that CPO (`getDefaultByCpo`, lines 126–130); failing
   that, the first station of *any* CPO; failing that, create
   `name 'Socket-Connected Chargers'`, `address 'Auto-registered via OCPP WebSocket'`,
   empty city/state, `latitude = 0`, `longitude = 0`. ← This is the second station-creation path.
3. **Default tariff**: `tariffRepo.getDefaultForCpo(defaultCpo.id)`; if none exists anywhere,
   create `'Default Standard Tariff'`: ₹12/kWh base and peak, peak window 18–22, 18% GST,
   `is_default = 1`, currency INR.
4. **Classify by protocol version**: `isDc = ocpp_version !== '1.6'` — i.e. *any* 2.x charger
   is assumed `DC_FAST` (60 kW, `CCS2`), and 1.6 is assumed `AC` (22 kW, `Type2`). The operator
   can correct this afterwards only by moving/retariffing — type/power are not editable via any
   endpoint (§15).
5. **Create via `createWithConnectors`**: defaults `vendor ?? 'Unknown Vendor'`,
   `model ?? 'OCPP-<version>'`, `boot_status ?? 'Accepted'` (the gateway overrides this to
   `'Pending'`), `is_online = 1`, and an explicit **single connector**
   (EVSE 1 / connector 1, `Available`).

The outer `db.transaction` plus the inner transaction in `createWithConnectors` nest via
better-sqlite3 savepoints, so parent creation and charger+connector creation are atomic together.

### 7.3 Sequence (first-ever connection to an empty database)

```mermaid
sequenceDiagram
    participant CP as Charger / simulator
    participant GW as gateway.ts
    participant R as autoRegisterCharger
    participant DB as SQLite
    CP->>GW: WS upgrade /ocpp/SIM-01 (Sec-WebSocket-Protocol: ocpp2.0.1)
    GW->>GW: negotiate version 2.0.1, register socket
    GW->>R: getByChargePointId(SIM-01) → not found
    GW->>R: autoRegisterCharger(SIM-01, 2.0.1, boot_status=Pending)
    R->>DB: no CPO → create LIVE-CPO
    R->>DB: no station → create "Socket-Connected Chargers" (0,0)
    R->>DB: no tariff → create Default Standard Tariff ₹12 / 18%
    R->>DB: INSERT charger (DC_FAST 60kW, online, Pending) + 1 connector CCS2
    R-->>GW: ChargerWithDetails
    GW-->>CP: (socket open; no frame sent yet)
    GW->>GW: emit charger_status (SSE) → console shows new charger online/Pending
    CP->>GW: [2, id, "BootNotification", {...}]
    GW->>R: autoRegisterCharger(...) → existing → updateBootInfo → Accepted + vendor/model
    GW-->>CP: [3, id, { status: "Accepted", interval: 60, currentTime }]
```

---

## 8. BootNotification upgrade: `Pending` → `Accepted`

When the charger sends its first CALL, the version-specific adapter enriches the row created in
§7.1. Both adapters call `autoRegisterCharger` again — which now takes the *existing* branch
and updates identity fields — then emit `charger_status` and reply `Accepted`.

**OCPP 1.6** (`backend/src/ocpp/adapters/ocpp16.ts:82-114`) maps flat payload fields:
`chargePointVendor → vendor`, `chargePointModel → model`,
`chargePointSerialNumber → serial_number`, `firmwareVersion → firmware_version`
(non-string values are ignored). Reply: `{ status:'Accepted', currentTime, interval: 60 }`.

**OCPP 2.0.1** (`backend/src/ocpp/adapters/ocpp201.ts:88-124`) maps the nested `chargingStation`
object: `vendorName → vendor`, `model`, `serialNumber`, `firmwareVersion`; version comes from
`this.version`, so **OCPP 2.1 inherits this handler unchanged**. Reply:
`{ currentTime, interval: 60, status:'Accepted' }`.

After a successful `BootNotification` reply, the gateway also (once per connection) schedules
`sendMeterSampleInterval(id, 5)` after 500 ms (`gateway.ts:204-215`) — `ChangeConfiguration`
for 1.6, `SetVariables` for 2.x. Failure is swallowed; the 4 s auto-poll fallback covers
chargers that refuse configuration.

Edge case: if a charger sends `BootNotification` *without* the gateway having auto-registered
it (not possible through the normal gateway path, but the adapters don't assume it), the same
call simply creates the row with `boot_status = 'Accepted'` directly.

---

## 9. Lazy safety-net creation

Two helpers in `backend/src/ocpp/adapters/base.ts` guarantee that *no* OCPP frame can fail just
because its charger/connector row is missing:

- **`ensureChargerExists(chargePointId, version)`** (lines 171–185): returns the existing
  charger, or auto-registers it (with `boot_status` defaulting to `'Accepted'`) and emits
  `charger_status`. Called at the top of essentially every adapter handler — `Heartbeat`,
  `StatusNotification`, `Authorize`, `StartTransaction`/`TransactionEvent`, `MeterValues`,
  `StopTransaction` in both `ocpp16.ts` and `ocpp201.ts`. This is what rescues flows where a
  frame arrives on a connection whose gateway registration was somehow skipped.
- **`ensureConnectorExists(charger, connectorNumber, evseId = 1, initialStatus = 'Available')`**
  (lines 187–209): looks up `(charger_id, evse_id, connector_number)`; if absent, inserts via
  `connectorRepo.upsertStatus` with type/power inherited from the charger. Used when a charger
  reports a connector beyond the provisioned count (e.g. a 2-connector DC charger that was
  auto-registered with only one connector) — the connector materialises with status `Charging`
  at transaction start, or whatever `StatusNotification` reported. `upsertStatus`
  (`repositories.ts:307-344`) itself never fails on an existing row: it updates status/error.

Practical consequence: **auto-registered chargers start with exactly one connector, but their
real connector count self-heals** as soon as the charger reports the others. The console
mirrors this (§12).

---

## 10. Related mutations

Creation is not the whole lifecycle. The pieces that *change* a station/charger after creation:

### 10.1 Update station location — `PATCH /api/stations/:id/location`

Handler `api.ts:375-393`; schema `updateStationLocationSchema` (lines 158–165) **requires both
coordinates together** (`.refine((v) => (v.latitude === null) === (v.longitude === null))`) —
both numbers (ranges −90…90 / −180…180) or both `null` to clear. Unknown station → 404.
`stationRepo.updateLocation()` (`repositories.ts:157-168`) updates and returns the enriched row.
UI: *Edit Lat/Long* / *Set Lat/Long* dialog on each station card, plus *Clear Location*
(`StationsPage.tsx:546-627`); after saving, local state for both the station and its chargers'
denormalised `station_latitude/longitude` is patched in place.

### 10.2 Assign charger tariff — `PATCH /api/chargers/:id/tariff`

Handler `api.ts:474-497`; body `{ tariff_id: number | null }`. Validates charger (404) and
tariff if non-null (404), then `chargerRepo.assignTariff()` (`repositories.ts:689-692`) sets
`tariff_id` (null clears to "CPO default"). Used from the *Tariffs & EV Users* page's
per-charger tariff assignment table.

### 10.3 Move charger to another station — `PATCH /api/chargers/:id/station`

Handler `api.ts:499-537`; UI *Change Station* dialog (`StationsPage.tsx:629-654`, 1570–1647)
shows the target station's address/coordinates before confirming. Backend logic:

1. Validate charger (404) and target station (404).
2. **Cross-CPO tariff reconciliation:** if the target station belongs to a different CPO than
   the charger, and the charger's current tariff belongs to the *old* CPO (or is absent), the
   tariff is replaced with the new CPO's default (`tariffRepo.getDefaultForCpo(target.cpo_id)`,
   possibly `null`). If the current tariff already belongs to the target CPO, it is kept.
3. `chargerRepo.assignStation()` (`repositories.ts:694-707`) updates `station_id`, `cpo_id`,
   and `tariff_id` in one statement — keeping the charger's denormalised CPO consistent with
   its station, unlike manual creation (§5.2 note).

This is also the remediation for auto-registered chargers: they land on the default/fallback
station (§7.2) and can be moved to the correct site here.

### 10.4 Connector status reset — `POST /api/chargers/:id/connectors/:connectorId/reset-status`

Not a creation path, but the inverse of lazy creation: forces a stale `Charging`-like connector
with no active session back to `Available` (handler at `api.ts:739`; UI *Reset Status* button).

---

## 11. Reading stations and chargers back

| Endpoint | Handler | Repository | Shape |
|----------|---------|------------|-------|
| `GET /api/stations?cpoId=` | `api.ts:343-347` | `stationRepo.listAll(cpoId?)` (`repositories.ts:90-108`) | Stations joined to CPO, `LEFT JOIN chargers` aggregated into `charger_count`, `online_charger_count`, ordered by id, optionally filtered by CPO |
| `GET /api/chargers?cpoId=` | `api.ts:399-403` | `chargerRepo.listAll(cpoId?)` (`repositories.ts:408-416`) | `CHARGER_SELECT_SQL` join (station + CPO + tariff names, lines 392–405) with connectors attached in bulk: one extra query for all connectors, grouped by `charger_id` in memory (`attachConnectorsMany`, lines 375–390) — no N+1 |
| `POST` responses | §4–§5 | `getById()` | Same enriched shapes as the list endpoints, so clients need no follow-up fetch |

`?cpoId=` is parsed by `parseOptionalCpoId()` (`api.ts:46-56`): absent/empty → all tenants;
non-positive-integer → 400. The console's global CPO filter feeds this parameter on every load.

---

## 12. Frontend refresh and live updates after creation

Page: `StationsPage.tsx`. All six lists (stations, chargers, tenants, tariffs, users, active
sessions) load together via `Promise.all` in `loadAll()` (lines 178–207), filtered by the
selected CPO.

- **After manual creation:** success toast → dialog closes → `loadAll(true)` (silent refresh —
  sets `refreshing` instead of the full-page spinner). The new station card / charger row is
  therefore the *server's* enriched version, not an optimistic local guess.
- **Auto-registered chargers appearing live:** the `charger_status` SSE handler (lines 218–249)
  looks the charger up in a ref mirror of state; if **not found**, it calls `loadAll(true)` —
  this is how a simulator connect pops the charger into the table with full details. If found,
  it patches `is_online`/`boot_status`/etc. in place and triggers a silent reload when the
  charger became `Accepted` or flipped online/offline.
- **Lazily created connectors:** the `connector_status` handler (lines 251–308) matches by
  connector id or `(evse_id, connector_number)`; on a miss it appends a newly constructed
  connector row (type inferred from charger class) and re-sorts — mirroring the backend
  `upsertStatus` behaviour without a refetch. Unknown charger → full silent reload.
- **Station cards** show `online/total` counts from the server aggregates; clicking a card
  filters the charger table to that station (toggle), which is also the default station
  pre-selection when registering a charger (§5.1).

---

## 13. Worked examples

### 13.1 Manual station + charger (console → API equivalents)

```bash
# 1) Create a station under CPO 1 (Kolkata defaults apply; coordinates optional)
curl -X POST localhost:8080/api/stations -H 'Content-Type: application/json' -d '{
  "cpo_id": 1, "name": "Howrah Maidan Fast Hub", "address": "Plot 12, IT Park Road",
  "city": "Howrah", "state": "West Bengal", "latitude": 22.5958, "longitude": 88.2636 }'
# → 201 { "id": 3, "cpo_id": 1, "name": "Howrah Maidan Fast Hub", "charger_count": 0, ... }

# 2) Pre-register a DC charger with two CCS2 connectors at that station.
#    cpo_id and tariff_id omitted → CPO inherited from station, default tariff copied in.
curl -X POST localhost:8080/api/chargers -H 'Content-Type: application/json' -d '{
  "charge_point_id": "WB-CP-201", "station_id": 3,
  "ocpp_version": "2.0.1", "charger_type": "DC_FAST",
  "vendor": "Delta Electronics", "model": "DC Wallbox 60kW",
  "connectors_count": 2, "connector_type": "CCS2" }'
# → 201 { "id": 5, "charge_point_id": "WB-CP-201", "is_online": 0, "boot_status": "Pending",
#         "station_name": "Howrah Maidan Fast Hub", "tariff_name": "Standard AC Tariff",
#         "connectors": [ {evse_id:1, connector_number:1, CCS2, Available},
#                         {evse_id:2, connector_number:1, CCS2, Available} ] }
```

The charger now waits (offline/`Pending`) for a simulator to connect to
`ws://localhost:8080/ocpp/WB-CP-201` with subprotocol `ocpp2.0.1`; on connect the gateway's
*existing* branch (§7.1) flips it online without creating a duplicate.

### 13.2 Zero-setup simulator (auto-registration on an empty database)

```bash
# Connect any OCPP 1.6 simulator to:
ws://localhost:8080/ocpp/SIM-TEST-01      # subprotocol: ocpp1.6
```

Result, in order: gateway creates CPO `LIVE-CPO`, station *"Socket-Connected Chargers"*,
tariff *"Default Standard Tariff"* (₹12/kWh, 18% GST), and charger `SIM-TEST-01`
(AC 22 kW, `Type2`, online, `Pending`) — visible immediately in the console via SSE. After its
`BootNotification { chargePointVendor, chargePointModel, … }`, the row shows the real
vendor/model and `Accepted`. Use **Change Station** (§10.3) to move it to a real site, and
the tariff table to pin a specific plan (§10.2).

### 13.3 OCPP 1.6 connector expansion

Registering `ocpp_version: "1.6"`, `connectors_count: 2` generates
`(evse_id 1, connector 1)` and `(evse_id 1, connector 2)`, whereas the same request with
`"2.1"` generates `(evse 1, connector 1)` and `(evse 2, connector 1)` — matching each
protocol's addressing model (§6).

---

## 14. Error catalogue

| Situation | HTTP | Body (`error` field) | Source |
|-----------|------|----------------------|--------|
| Body fails Zod schema (either create) | 400 | `"<field>: <message>"` + `details` | `api.ts:58-72` |
| Station created with unknown `cpo_id` | 404 | `CPO tenant <id> not found` | `api.ts:353-357` |
| Charger created with unknown `station_id` | 404 | `Station <id> not found` | `api.ts:409-413` |
| Charger created with unknown resolved CPO | 404 | `CPO tenant <id> not found` | `api.ts:416-419` |
| Charger created with unknown `tariff_id` | 404 | `Tariff <id> not found` | `api.ts:428-431` |
| Duplicate `charge_point_id` | 409 | `Charger "<id>" already exists` | `api.ts:421-424` (plus UNIQUE constraint → 409) |
| Duplicate connector `(evse, number)` in explicit list | 409 | generic unique message | FK/UNIQUE mapping, `api.ts:76-79` |
| FK failure slipping past pre-checks | 400 | `Referenced parent record does not exist` | `api.ts:80-82` |
| Unexpected server error | 500 | `Failed to create station` / `Failed to register charger` | `api.ts:84-85, 371, 470` |
| Location patch: one coordinate only | 400 | Zod refine message | `api.ts:163-165` |
| Location patch on unknown station | 404 | `Station <id> not found` | `api.ts:386-389` |
| Invalid `?cpoId=` on list endpoints | 400 | `Invalid cpoId query parameter` | `api.ts:46-56` |
| WS connect to wrong path / no supported subprotocol | 404 / 400 (upgrade) | — (plain HTTP response) | `gateway.ts:404-415` |

Frontend mirrors these as toasts using the server's `error` string (`ApiError`, `lib/api.ts:59-75`).

---

## 15. Edge cases, quirks, and limitations found in the code

1. **No delete endpoints.** `stations`/`chargers` have `ON DELETE CASCADE` in SQL, but no
   `DELETE` route exists in `api.ts` and no delete button in the UI. The only lifecycle
   mutations are location (§10.1), tariff (§10.2), and station assignment (§10.3). There is
   also no edit for station name/address, nor for charger type/power/vendor (vendor/model are
   only overwritten by `BootNotification`/`autoRegisterCharger` updates).
2. **Duplicate station names are allowed** — no unique constraint on `stations.name`; stations
   are identified by numeric id everywhere.
3. **Coordinate pairing is inconsistent.** The *create station* Zod schema accepts latitude
   without longitude (each is independently nullable, `api.ts:119-120`); the pair rule exists
   only in the UI helper and the `PATCH …/location` schema. The auto-created fallback station
   uses `(0, 0)` — a real location in the Gulf of Guinea — rather than `NULL`s
   (`repositories.ts:572-573`).
4. **Explicit-`null` vs omitted tariff** (§5.3): the two "no preference" spellings store
   different values (`NULL` vs copied default id) and diverge if defaults change later.
5. **`cpo_id` mismatch possible via raw API** (§5.2 step 3): manual creation trusts a supplied
   `cpo_id` even if it differs from the station's CPO. The console and the move-station flow
   keep them consistent; the API alone does not enforce it.
6. **`getDefaultForCpo` cross-tenant fallback** (`repositories.ts:196-204`): if a CPO has no
   tariff, the *global* preferred tariff (possibly another CPO's) is returned — used both in
   manual creation (§5.3) and auto-registration (§7.2 step 3), where it can pin another
   tenant's tariff onto a brand-new charger.
7. **Auto-registered CPO has empty GSTIN** (`repositories.ts:552-558`): invoices for sessions
   on such chargers carry a blank seller GSTIN until a real CPO is created and the charger is
   moved (§10.3).
8. **Charger class is guessed from protocol version** for auto-registration (§7.2 step 4):
   every 2.x charger becomes `DC_FAST`/60 kW/`CCS2` and every 1.6 charger `AC`/22 kW/`Type2`,
   regardless of the real hardware. Display and OCPI connector mapping inherit this guess.
9. **Auto-registered chargers get exactly one connector** (§7.2 step 5); additional connectors
   appear only when the device reports them (§9). Manual registration is the way to provision
   the full connector set up front (§6).
10. **Manual registration does not check liveness or protocol truth:** the declared
    `ocpp_version` is stored as-is. If the real device later negotiates a different subprotocol,
    `updateConnectionStatus` overwrites `ocpp_version` on connect (`repositories.ts:621-637`),
    so the stored value self-corrects — but connector EVSE numbering provisioned under the
    wrong assumption is not rebuilt.
11. **Frontend fallbacks mask server rules:** the station dialog substitutes a placeholder
    address when blank (§4.1), whereas the API requires a real address (1–300 chars). Direct
    API callers get the strict behaviour.
12. **Race window on duplicate manual creation:** the 409 pre-check (`api.ts:421`) and the
    `UNIQUE` constraint both exist; under concurrency the constraint fires and is mapped to the
    same 409 by `handleSqliteError`, so clients see one consistent error shape either way.
13. **`charge_point_id` length differs by surface:** Zod caps manual creation at 64 chars, but
    auto-registration imposes no length cap (any single URL segment). Very long simulator ids
    therefore exist only via the auto path.

---

## 16. End-to-end test checklist

1. **Manual station:** *Stations & Chargers → Add Station* with only name + CPO (leave address
   blank) → station card appears with `0/0 Online`; verify via
   `curl localhost:8080/api/stations`.
2. **Manual charger:** *Register Charger* → `WB-CP-101`, that station, `1.6J`, `AC` →
   row shows Offline/`Pending`, connectors `#1 Type2`, `#2 Type2` when count = 2; verify
   `(evse_id 1, connector 1..2)` via `curl localhost:8080/api/chargers`.
3. **Duplicate guard:** submit the same charge-point id again → toast/error
   `Charger "WB-CP-101" already exists` (409).
4. **2.x numbering:** register a `2.0.1` DC charger, count 2 → connectors show
   `EVSE 1 #1`, `EVSE 2 #1`.
5. **Auto-register on connect:** connect a simulator to `/ocpp/SIM-01` with any supported
   subprotocol and *no* prior registration → charger appears online/`Pending` without page
   refresh (§12); send `BootNotification` → flips to `Accepted` with vendor/model filled.
6. **Pre-registered connect:** connect to the pre-registered id from step 2 → same row flips
   online; no duplicate row is created.
7. **Move:** *Change Station* on the auto-registered charger to the manually created station
   → row's station/CPO (and tariff, if cross-CPO) update per §10.3.
8. **Empty-database bootstrap:** with a fresh `backend/data/csms.db`, connect a simulator →
   `LIVE-CPO` + *"Socket-Connected Chargers"* + default tariff exist (§7.2); check with
   `curl localhost:8080/api/tenants` and `/api/stations`.

---

## 17. Source file index

| Concern | File | Key lines |
|---------|------|-----------|
| Station/charger tables, constraints, indexes | `backend/src/db/schema.sql` | 13–69, 125–129 |
| DB open (WAL, FK) | `backend/src/db/database.ts` | 16–18, 22–28 |
| No-seed policy | `backend/src/db/seed.ts` | 3–11 |
| Station creation (repo) | `backend/src/db/repositories.ts` | 89–169 (`create`: 132–155) |
| Charger creation (repo) | `backend/src/db/repositories.ts` | 439–524 |
| Auto-registration (repo) | `backend/src/db/repositories.ts` | 526–619 |
| Connector upsert | `backend/src/db/repositories.ts` | 307–344 |
| Default tariff lookup | `backend/src/db/repositories.ts` | 196–204 |
| Create schemas (Zod) | `backend/src/routes/api.ts` | 113–165 |
| `POST /api/stations` | `backend/src/routes/api.ts` | 349–373 |
| `POST /api/chargers` | `backend/src/routes/api.ts` | 405–472 |
| Tariff/station assignment | `backend/src/routes/api.ts` | 474–537 |
| Location patch | `backend/src/routes/api.ts` | 375–393 |
| WS gateway + auto-register on connect | `backend/src/ocpp/gateway.ts` | 389–500 (auto: 451–458) |
| BootNotification (1.6 / 2.x) | `backend/src/ocpp/adapters/ocpp16.ts`, `ocpp201.ts` | 82–114 / 88–124 |
| Lazy creation helpers | `backend/src/ocpp/adapters/base.ts` | 171–209 |
| API client (create calls) | `frontend/src/lib/api.ts` | 98–120, 165–200 |
| Add Station / Register Charger UI | `frontend/src/pages/StationsPage.tsx` | 89–110 (validation), 340–434 (logic), 1069–1385 (dialogs) |
| SSE live updates | `frontend/src/pages/StationsPage.tsx` | 217–338 |
| Shared types | `backend/src/types.ts`, `frontend/src/types.ts` | 29–105 |
