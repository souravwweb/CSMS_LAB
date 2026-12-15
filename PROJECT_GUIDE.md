# CSMS Lab - Complete Project Guide

This guide explains the whole CSMS Lab project. Read it from top to bottom. After you read it, you should understand what the system does, how it is built, and how each feature works.

The guide describes the code as it exists now. Some parts of the older `README.md` describe demo data that the current code does not seed. This guide marks those differences where they matter.

---

## 1. What the system does

CSMS Lab is a Charging Station Management System. A CSMS is a server that manages electric vehicle chargers. The chargers connect to the server over WebSocket. The server reads meter data, controls charging, calculates bills, and shows live status to an operator.

The system supports three versions of OCPP at the same time. OCPP means Open Charge Point Protocol. It is the standard protocol between a charger and a CSMS. The versions are 1.6J, 2.0.1, and 2.1.

The system also supports OCPI 2.2.1. OCPI means Open Charge Point Interface. It is the standard protocol between charging network operators. One operator is called a CPO, or Charge Point Operator. OCPI lets an external partner read stations, tariffs, sessions, and invoices. It also lets the partner start and stop sessions.

The system bills charging in Indian Rupees. INR is the currency code for Indian Rupees. The bill uses Time-of-Day pricing. Time-of-Day means the price changes with the hour of the day. The bill also adds Indian GST. GST means Goods and Services Tax. The system splits GST into CGST and SGST. CGST is the central government part. SGST is the state government part. Each part is half of the total GST.

The system has two applications. The backend is the server. The frontend is the operator console in a browser.

> **Explain this:**
> The server is the program that owns the data.
> The charger is the device that gives power to the car.
> The operator is the person who watches the console.
> The driver is the person who charges the car.
> One server can serve many chargers at the same time.
> Each charger keeps its own WebSocket connection.
> The server stores every message that it sends and receives.
> This storage helps with debugging.

---

## 2. Terms used in this guide

Read this list first. Each term also gets a short explanation when it first appears in a section.

| Term | Meaning |
| :--- | :--- |
| CSMS | Charging Station Management System. The server in this project. |
| CPO | Charge Point Operator. A company that owns chargers. |
| OCPP | Open Charge Point Protocol. Charger-to-server protocol. |
| OCPI | Open Charge Point Interface. Operator-to-operator protocol. |
| EVSE | Electric Vehicle Supply Equipment. The part of a charger that connects to one car. |
| Connector | The physical socket on an EVSE. |
| idTag | The identifier on an RFID card. RFID means Radio Frequency Identification. |
| RFID card | A card that a driver taps to authorize charging. |
| Wallet | The prepaid money balance of a driver. |
| Tariff | The price plan. It holds the base rate, peak rate, peak hours, and GST rate. |
| ToD | Time-of-Day. Pricing that depends on the hour. |
| GST | Goods and Services Tax. An Indian tax on the energy charge. |
| CGST | Central GST. Half of the GST in this system. |
| SGST | State GST. Half of the GST in this system. |
| Session | One charging transaction, from start to stop. |
| MeterValues | An OCPP message that carries meter readings. |
| TransactionEvent | An OCPP 2.x message that carries transaction state and meter readings. |
| BootNotification | The first message that a charger sends when it starts. |
| Heartbeat | A message that shows the charger is alive. |
| SSE | Server-Sent Events. A one-way stream from server to browser. |
| REST | Representational State Transfer. A request-response API over HTTP. |
| WebSocket | A two-way connection over one TCP socket. |
| WAL | Write-Ahead Logging. A SQLite mode that improves write safety. |
| Subprotocol | The named OCPP version chosen during the WebSocket handshake. |

---

## 3. Repository layout

The project is one monorepo. A monorepo is one code repository with several packages. The root `package.json` defines two workspaces. A workspace is a package inside the repository.

```text
CSMS_LAB/
+-- package.json              Root workspace config and dev scripts
+-- backend/                  The server package
|   +-- package.json
|   +-- data/                 Auto-created SQLite database files
|   +-- src/
|       +-- server.ts         HTTP server and startup code
|       +-- types.ts          Shared backend types
|       +-- db/               Database init, schema, repositories
|       +-- events/           Typed event bus
|       +-- services/         Billing service
|       +-- ocpp/             WebSocket gateway, registry, adapters
|       |   +-- adapters/     One adapter per OCPP version
|       +-- routes/           REST API and OCPI API
|       +-- docs/             OpenAPI specification
+-- frontend/                 The browser console package
    +-- package.json
    +-- vite.config.ts        Dev server and proxy rules
    +-- src/
        +-- App.tsx           App shell
        +-- main.tsx          React entry point
        +-- types.ts          Frontend types
        +-- index.css         Tailwind styles
        +-- hooks/            SSE hook
        +-- lib/              API client, stop helper, formatters
        +-- components/       Layout, invoice modal, simulator helper, UI parts
        +-- pages/            The five console pages
```

The root scripts are simple:

| Command | What it does |
| :--- | :--- |
| `npm install` | Installs all workspace dependencies. |
| `npm run dev` | Runs backend and frontend together. |
| `npm run build` | Type-checks the backend and builds the frontend. |
| `npm --workspace=backend run start` | Starts the backend without file watching. |

---

## 4. How to run the project

Follow these steps in order. Do one action per step.

### 4.1 Local run

1. Install Node.js version 20 or newer. Version 22 works.
2. Install npm.
3. Open a terminal in the repository root.
4. Run `npm install`.
5. Run `npm run dev`.
6. Open `http://localhost:5173` in a browser. This is the operator console.
7. Open `http://localhost:8080/api/health` to check the backend.
8. Open `http://localhost:8080/api-docs` to see the API documentation.

### 4.2 Ports and addresses

| Address | Use |
| :--- | :--- |
| `http://localhost:5173` | Operator console. Vite dev server. |
| `http://localhost:8080/api` | REST API and SSE stream. |
| `http://localhost:8080/ocpi` | OCPI 2.2.1 API. |
| `http://localhost:8080/ocpp/<chargePointId>` | OCPP WebSocket endpoint. |
| `http://localhost:8080/api-docs` | Swagger UI. |
| `http://localhost:8080/openapi.json` | Raw OpenAPI document. |

Vite proxies these paths to port 8080: `/api`, `/ocpi`, `/api-docs`, `/openapi.json`, and `/ocpp`. The `/ocpp` proxy is a WebSocket proxy. The browser can call relative paths. The browser does not need cross-origin settings.

### 4.3 Connect a charger simulator

1. Open the console at `http://localhost:5173`.
2. Click **Connect Charger** in the top header.
3. Enter a Charge Point ID, for example `SD1`.
4. Copy the local URL. It has this form: `ws://localhost:8080/ocpp/SD1`.
5. Paste the URL into your simulator.
6. Choose the OCPP subprotocol in the simulator. Use `ocpp1.6`, `ocpp2.0.1`, or `ocpp2.1`.
7. Send `BootNotification` from the simulator.
8. Watch the charger appear in **Stations & Chargers**.

A browser-based simulator often needs a secure URL. Use a tunnel for that case.

1. Run `ngrok http 8080` in a second terminal. Or run `cloudflared tunnel --url http://localhost:8080`.
2. Copy the tunnel host from the terminal output.
3. Paste the host into the **Connect Charger** dialog in the console.
4. Copy the generated `wss://` URL.
5. Paste the URL into the simulator.

> **Explain this:**
> A tunnel makes a local server visible on the internet.
> The simulator runs in a secure web page.
> A secure web page may open only secure WebSocket connections.
> `ws://` means plain WebSocket.
> `wss://` means WebSocket with TLS encryption.
> TLS is the security layer used by HTTPS.

---

## 5. Backend architecture

The backend starts in `backend/src/server.ts`. Read that file first. It is short and shows the whole wiring.

### 5.1 Startup sequence

The server runs these actions in order.

1. Call `initDatabase()`. This opens SQLite and applies the schema.
2. Call `seedDatabaseIfEmpty()`. The current implementation seeds no records. It only returns `false`.
3. Call `chargerRepo.markAllOffline()`. Every charger becomes offline at startup. This is correct because no WebSocket exists yet.
4. Create the Express app.
5. Add CORS support and JSON body parsing. The body limit is 1 MB.
6. Mount `/openapi.json` and `/api-docs`. The path `/docs` redirects to `/api-docs`.
7. Mount the REST router at `/api`.
8. Mount the OCPI router at `/ocpi`.
9. Add a catch-all 404 handler for unknown `/api` paths.
10. Add an error handler. Bad JSON gives HTTP 400. Other errors give HTTP 500.
11. Create the HTTP server from Express.
12. Call `setupOcppGateway(server)`. This adds the WebSocket upgrade handler.
13. Read the port from `process.env.PORT`. The default is 8080.
14. Start listening. Print startup messages.
15. Register graceful shutdown for `SIGINT` and `SIGTERM`. Shutdown closes the WebSocket server, then the HTTP server, then exits.

> **Explain this:**
> Express is the web framework that handles HTTP requests.
> A router is a group of URL handlers.
> Middleware is code that runs before a handler.
> CORS lets a browser call this server from another origin.
> An upgrade is the step that changes HTTP into WebSocket.
> Graceful shutdown means the server closes cleanly.
> Clean close prevents loss of in-flight work.

### 5.2 Database

The database is one SQLite file at `backend/data/csms.db`. SQLite is a small database engine that stores data in one file. No external database daemon is needed. No ORM is used. An ORM is a library that maps objects to database rows.

`backend/src/db/database.ts` sets two SQLite options:

- `journal_mode = WAL`. WAL improves write safety and read speed.
- `foreign_keys = ON`. This enforces parent-child links between tables.

The schema lives in `backend/src/db/schema.sql`. The code reads the file and runs it once. `initDatabase()` also adds three columns if an older database lacks them. These columns are `voltage_v`, `current_a`, and `last_meter_at` on `charging_sessions`. This is a simple additive migration. A migration is a change to the database structure.

#### Tables

| Table | Purpose |
| :--- | :--- |
| `cpo_tenants` | CPO companies. Holds name, code, GSTIN, contact email, and active flag. |
| `stations` | Physical charging sites. Links to a CPO. Holds address and coordinates. |
| `tariffs` | Price plans. Links to a CPO. Holds rates, peak hours, GST, and default flag. |
| `chargers` | Charge points. Links to a station, a CPO, and an optional tariff. |
| `connectors` | Sockets on a charger. Links to a charger. Holds EVSE id, connector number, type, and status. |
| `ev_users` | Drivers. Holds idTag, name, contact details, wallet balance, and blocked flag. |
| `charging_sessions` | Charging transactions. Holds meter values, cost, tax, status, and invoice number. |
| `ocpp_logs` | Every OCPP frame sent and received. Holds direction, type, action, and payload. |

#### Important links

- A station belongs to one CPO. The link is `stations.cpo_id`.
- A charger belongs to one station and one CPO. The links are `chargers.station_id` and `chargers.cpo_id`.
- A connector belongs to one charger. Connector identity is the triple of charger, EVSE id, and connector number.
- A session belongs to a charger, a connector, and a CPO. It may also link to one user and one tariff.
- Deleting a station deletes its chargers and connectors. This is `ON DELETE CASCADE`.
- Deleting a CPO is blocked while children exist. This is `ON DELETE RESTRICT`.
- Deleting a tariff keeps chargers and sessions. The tariff link becomes NULL. This is `ON DELETE SET NULL`.

Indexes exist on CPO ids, station id, charge point id, session status, session ids, and log fields. Indexes make lookups and filters faster.

#### Repositories

`backend/src/db/repositories.ts` holds all SQL. Repositories are objects with query methods. Each repository prepares SQL once and reuses the statement. A prepared statement is SQL that SQLite compiles once and runs many times. All queries use parameters. Parameters prevent SQL injection. SQL injection is an attack that inserts code into a query.

Repositories are grouped by table: `cpoRepo`, `stationRepo`, `tariffRepo`, `connectorRepo`, `chargerRepo`, `userRepo`, `sessionRepo`, and `ocppLogRepo`.

Important methods:

- `chargerRepo.autoRegisterCharger()` creates a charger when an unknown charge point connects. It creates a default CPO, station, and tariff when none exist.
- `connectorRepo.upsertStatus()` updates a connector, or inserts it when missing. Upsert means update or insert.
- `sessionRepo.create()` starts an active session.
- `sessionRepo.updateMeterAndBilling()` stores a meter tick and the new cost.
- `sessionRepo.markCompleted()` ends a session and stores the invoice number.
- `sessionRepo.getOverviewStats()` builds the dashboard numbers.
- `ocppLogRepo.insert()` stores one OCPP frame.

Transactions group several writes into one atomic action. Atomic means all writes succeed or all fail. `createWithConnectors()`, `autoRegisterCharger()`, `topUpWallet()`, `processMeterUpdate()`, and `finalizeSessionTransaction()` use transactions.

> **Explain this:**
> The database is the memory of the server.
> A table is a list of rows with fixed columns.
> A row is one record.
> A primary key identifies one row.
> A foreign key points to a row in another table.
> A transaction is a group of writes that act as one.
> A repository keeps SQL in one place.
> The rest of the code calls the repository and never writes raw SQL.

### 5.3 OCPP gateway

`backend/src/ocpp/gateway.ts` owns the WebSocket endpoint. A WebSocket is a two-way connection that stays open. The endpoint path is `/ocpp/<chargePointId>`. The charge point id must be the only path segment. An invalid path gets HTTP 404.

#### Subprotocol negotiation

During the handshake, the client sends the `Sec-WebSocket-Protocol` header. This header lists the OCPP versions that the charger supports. The server checks a fixed priority list:

1. `ocpp2.1`
2. `ocpp2.0.1`
3. `ocpp1.6`

The server picks the first supported name from that list. If the header is missing, the server sends HTTP 400. If no name matches, the server also sends HTTP 400. `handleProtocols()` performs the same check in `ws`. The chosen name becomes `ws.protocol`. The code maps it to an internal version: `2.1`, `2.0.1`, or `1.6`.

#### Connection handling

When a connection opens, the gateway does this work:

1. Map the negotiated subprotocol to a version.
2. Clear three per-charger flags: `triggerUnsupported`, `sampleIntervalConfigured`, and `meterPollInFlight`.
3. Register the socket in `connectionRegistry`.
4. Look up the charger in the database.
5. If the charger exists, mark it online and emit a `charger_status` event.
6. If the charger is new, auto-register it with `boot_status = Pending` and emit the same event.
7. Attach handlers for `pong`, `message`, `close`, and `error`.

When a `pong` arrives, the gateway marks the connection alive and updates `last_heartbeat_at`. A pong is the answer to a WebSocket ping.

When the socket closes, the gateway unregisters the socket, marks the charger offline, and emits `charger_status`.

A 30-second timer pings every open socket. A socket that missed the previous ping is terminated. Termination closes a dead socket. This is the liveness check.

#### OCPP-J frames

OCPP over WebSocket uses JSON arrays called frames. The first item is the message type. The gateway handles these types:

| Type | Name | Meaning |
| :--- | :--- | :--- |
| 2 | CALL | A request. Has message id, action, and payload. |
| 3 | CALLRESULT | A success reply. Has message id and payload. |
| 4 | CALLERROR | A failure reply. Has message id, error code, description, and details. |
| 5 | CALLRESULTERROR | An OCPP 2.1 failure result. Logged and printed. |
| 6 | SEND | An OCPP 2.1 unconfirmed message. No reply is sent. |

The gateway parses each frame. Invalid JSON gets a `FormationViolation` error frame. An unknown type gets a `FormatViolation` error frame. A CALL with no action gets a `FormationViolation` error frame.

For a CALL, the gateway logs the IN frame, asks the adapter for a response, and sends a CALLRESULT. If the adapter throws, the gateway sends a CALLERROR. For a CALLRESULT or CALLERROR, the gateway logs the IN frame and resolves the pending call by message id.

For a SEND frame, the gateway logs the frame and calls `adapter.handleSend()`. The gateway sends no response. This matches OCPP 2.1. On a non-2.1 connection, the gateway ignores the SEND frame and prints a warning.

#### Automatic meter polling

A 4-second timer checks all active sessions. For each session whose charger is connected, the timer reads `last_meter_at`. When the last reading is older than 4.5 seconds, the gateway sends `TriggerMessage` with `requestedMessage = MeterValues`. One poll per charger can be in flight. If the charger answers `Rejected` or `NotImplemented`, the gateway stops trying. This is the fallback that keeps live data flowing when a charger does not send periodic meter values.

After `BootNotification`, the gateway sends a configuration request after 500 ms. For OCPP 1.6 it sends `ChangeConfiguration` with key `MeterValueSampleInterval` and value `5`. For OCPP 2.x it sends `SetVariables` with `SampledDataCtrlr` and `TxUpdatedInterval` set to `5`. After a session starts, the gateway asks for one immediate meter read after 1.5 seconds.

> **Explain this:**
> The gateway is the front door for chargers.
> A handshake is the short exchange that opens the connection.
> A subprotocol name tells the server which OCPP version the charger speaks.
> A frame is one complete message in JSON array form.
> A pending call is a request that waits for a reply.
> The server matches the reply to the request by message id.
> A timer is code that runs on a fixed schedule.
> Polling means that the server asks for data.
> The fallback runs only when the charger does not send data on its own.

### 5.4 Connection registry

`backend/src/ocpp/registry.ts` holds `ConnectionRegistry`. This is an in-memory map from charge point id to connection. A connection stores the socket, the OCPP version, the connect time, pending calls, and an alive flag.

Key methods:

- `register()` adds a socket. If a socket already exists for that id, the old socket is closed and its pending calls are rejected.
- `unregister()` removes a socket only if it is still the current socket. This avoids a stale close event removing a new connection.
- `isConnected()` returns true when the socket is open.
- `sendFrame()` logs a frame and sends it.
- `sendCall()` creates a message id, stores a pending call, sends a CALL, and starts a 15-second timeout.
- `resolveCall()` and `rejectCall()` match replies to pending calls.
- `getPendingAction()` finds the action name for a reply. This gives a useful action label in logs.
- `clearPendingCalls()` rejects all waiting calls on reconnect or disconnect.

`logOcppFrame()` inserts a log row and emits an `ocpp_log` event. Logging runs inside a try-catch block. A logging failure does not stop OCPP traffic.

> **Explain this:**
> The registry is the live list of connected chargers.
> It lives in memory, not in the database.
> A reconnect replaces the old socket with the new one.
> Pending calls cannot survive a reconnect.
> The 15-second timeout prevents a request from waiting forever.

### 5.5 OCPP adapters

An adapter translates one OCPP version into internal actions. `backend/src/ocpp/adapters/base.ts` defines the common helpers and the adapter registry. `registerAdapter()` adds an adapter. `getAdapter()` returns the adapter for a version. The gateway imports all three adapter files so that registration happens at startup.

Each adapter implements `handleCall()`. OCPP 2.1 also implements `handleSend()`. An adapter can implement `sendRemoteStart()`, `sendRemoteStop()`, `sendCostUpdated()`, and `sendSetDefaultTariff()`.

#### Common helpers in `base.ts`

- `normalizeEnergyToKwh()` converts energy to kWh. The default unit is Wh. `kWh` stays as is. `MWh` is multiplied by 1000. A multiplier is applied as a power of 10.
- `normalizePowerToKw()` converts power to kW. The default unit is W. `MW` is multiplied by 1000.
- `normalizeSoc()` clamps state of charge to 0 through 100 and rounds to two decimals. SoC means State of Charge. It is the battery level as a percent.
- `extractMeterReadings()` reads an array of sampled values. It finds energy, power, SoC, voltage, and current.
- `emitChargerStatus()`, `emitConnectorStatus()`, and `emitSessionEvent()` publish events.
- `resolveChargerTariff()` picks the charger tariff or the CPO default tariff.
- `ensureChargerExists()` and `ensureConnectorExists()` create rows when a message arrives from an unknown charger or connector.
- `sendRemoteStart()` and `sendRemoteStop()` choose the adapter by connection version.
- `sendCostUpdated()` pushes cost to OCPP 2.x chargers.
- `sendSetDefaultTariff()` pushes a tariff to OCPP 2.1 chargers.
- `sendTriggerMeterValues()` sends `TriggerMessage(MeterValues)`. The payload shape differs between 1.6 and 2.x.
- `sendMeterSampleInterval()` sends the configuration request. The message differs between 1.6 and 2.x.
- `resolveActiveSessionForStop()` finds the active session by session id, external transaction id, or charger and connector.
- `reconcileStaleConnectors()` resets connectors that show a charging state with no active session.
- `forceFinalizeActiveSession()` closes a session in CSMS when the charger cannot complete a normal stop.
- `triggerSafetyAutoStopIfLowWallet()` stops a session when the cost exceeds the wallet balance.

#### OCPP 1.6 adapter

File: `backend/src/ocpp/adapters/ocpp16.ts`.

Handled CALL actions:

| Action | What it does |
| :--- | :--- |
| `BootNotification` | Auto-registers the charger with vendor and model data. Returns `Accepted`, current time, and a 60-second interval. |
| `Heartbeat` | Updates the heartbeat time. Returns the current time. |
| `StatusNotification` | Updates one connector, or all connectors when `connectorId` is 0. |
| `Authorize` | Returns `Blocked` when the idTag is blocked. Otherwise returns `Accepted`. An unknown idTag is accepted. |
| `StartTransaction` | Blocks a blocked idTag. Sets the connector to Charging. Creates a session. Returns a numeric transaction id. |
| `MeterValues` | Extracts sampled values and applies meter updates. |
| `StopTransaction` | Finalizes the session and resets the connector to Available. |
| `DataTransfer` | Returns `Accepted`. |

Remote commands:

- `sendRemoteStart()` sends `RemoteStartTransaction` with `connectorId` and `idTag`.
- `sendRemoteStop()` sends `RemoteStopTransaction` with a numeric transaction id when possible.

`generateNumericTransactionId()` creates a six-digit id. It checks the database to avoid collisions.

> **Explain this:**
> OCPP 1.6 uses numeric transaction ids.
> `meterStart` and `meterStop` are in Wh.
> The adapter divides them by 1000 to get kWh.
> Internal code always works in kWh.

#### OCPP 2.0.1 adapter

File: `backend/src/ocpp/adapters/ocpp201.ts`.

Handled CALL actions:

| Action | What it does |
| :--- | :--- |
| `BootNotification` | Auto-registers the charger with data from `chargingStation`. Returns `Accepted`. |
| `Heartbeat` | Updates the heartbeat time. |
| `StatusNotification` | Updates a connector by `evseId` and `connectorId`. |
| `Authorize` | Returns `Blocked` or `Accepted` from `idToken.idToken`. |
| `TransactionEvent` | Handles `Started`, `Updated`, and `Ended`. |
| `NotifyReport`, `NotifyEvent`, `MeterValues` | Returns an empty success reply. |

`TransactionEvent` details:

1. `Started` requires `transactionInfo.transactionId`. A missing id gives `PropertyConstraintViolation`.
2. A blocked token gets `idTokenInfo.status = Blocked`. No session is created.
3. A new `Started` event creates a session. The first meter value becomes `meter_start_kwh`.
4. `Updated` applies meter values, updates connector status, pushes `CostUpdated`, and checks the wallet.
5. `Ended` applies the final meter value, finalizes the session, and resets the connector.

`mapChargingStateToConnectorStatus()` maps `Charging`, `EVConnected`, `SuspendedEV`, `SuspendedEVSE`, and `Idle` to internal connector states. `EVConnected` maps to `Preparing`. `Idle` maps to `Available`.

Remote commands:

- `sendRemoteStart()` sends `RequestStartTransaction` with an ISO14443 token and a random `remoteStartId`.
- `sendRemoteStop()` sends `RequestStopTransaction` with the transaction id as a string.
- `sendCostUpdated()` sends `CostUpdated` with `totalCost` and `transactionId`.

> **Explain this:**
> OCPP 2.x uses string transaction ids.
> One transaction can cover several EVSEs.
> The event type tells the stage of the transaction.
> `Started` opens it. `Updated` carries live data. `Ended` closes it.

#### OCPP 2.1 adapter

File: `backend/src/ocpp/adapters/ocpp21.ts`.

This adapter inherits from the 2.0.1 adapter. It changes only two things.

1. `handleSend()` handles unconfirmed SEND frames. Every SEND frame updates the heartbeat. `NotifyPeriodicEventStream` is logged with its stream id and pending count. Other SEND actions are logged by name. No reply is sent.
2. `sendSetDefaultTariff()` sends `SetDefaultTariff`. The payload carries the base price. It adds a second price with start and end time when the peak rate differs. It also carries a GST tax rate.

`formatHour()` turns an hour number into `HH:00:00`. The hour is clamped to 0 through 23.

> **Explain this:**
> Inheritance means that the 2.1 adapter reuses all 2.0.1 code.
> A SEND frame is fire-and-forget. The sender does not wait for a reply.
> `SetDefaultTariff` tells the charger which price plan to use.

### 5.6 Billing service

File: `backend/src/services/billingService.ts`.

#### Time and rates

`getIstHour()` returns the current hour in India. It uses the time zone `Asia/Kolkata`. This matters because tariffs use local hours.

`isPeakHour()` checks the peak window. If start and end are equal, peak pricing is off. If start is less than end, the hour must be inside the window. If start is greater than end, the window crosses midnight.

`getApplicableRate()` returns the peak rate or the base rate. It also returns a flag that says which rate was used.

`resolveSessionTariff()` chooses the tariff in this order:

1. The tariff stored on the session.
2. The tariff stored on the charger.
3. The default tariff of the CPO.
4. A hard-coded fallback of 12 INR per kWh and 18 percent GST.

#### Meter update

`processMeterUpdate()` runs in one database transaction.

1. Load the raw session. Stop when the session is not active.
2. Resolve the tariff.
3. Set `effectiveMeterKwh` to the larger of the last meter value and the new value. This ignores a meter that goes backwards.
4. Compute `deltaKwh` as the difference from the last meter value.
5. Choose the rate from the timestamp of the sample.
6. Add `deltaKwh * rate` to the energy cost.
7. Recompute GST from the full energy cost.
8. Recompute the total as energy cost plus GST.
9. Save the meter value, power, SoC, voltage, current, time, rate flag, and cost.

Rounding uses two decimals for money and four decimals for energy.

#### Session finalization

`finalizeSessionTransaction()` also runs in one transaction.

1. Load the raw session. Return nothing when it is missing.
2. If the session is already completed, return it with `alreadyFinalized = true`. No money is deducted twice.
3. Resolve the tariff and the end time.
4. When a final meter value is higher, add one last energy delta and cost.
5. Recompute GST and total.
6. Create an invoice number. The format is `INV-WB-<year>-<sessionId padded to 4 digits>`.
7. Mark the session completed. Store power as zero. Store the stop reason and invoice number.
8. Deduct the total from the user wallet. This happens only when the session has a user and the total is positive.
9. Return the session, the enriched session details, the user, and the invoice number.

#### Wallet safety

`checkLowWalletBalance()` compares the wallet balance with the current session cost. It returns `isLow` as true when the balance is lower. The OCPP layer calls this after each meter update. It then sends a remote stop. A set of session ids prevents duplicate stop attempts.

#### Invoice model

`buildGstInvoice()` builds the invoice that the UI shows. It joins the session, CPO, station, user, and tariff. It splits GST into two equal halves. The last SGST amount uses the remainder so that the parts add up to the total. The invoice includes the CPO GSTIN, station address, driver name, idTag, tariff name, ToD mode, energy, charges, CGST, SGST, total, and time range.

> **Explain this:**
> Billing uses delta energy, not the full meter value.
> Delta energy is the new reading minus the old reading.
> The rate is chosen at the time of each meter sample.
> GST is computed from the full energy charge each time.
> The wallet is charged once, when the session ends.
> An invoice is the written bill for one session.

### 5.7 Event bus and SSE

`backend/src/events/eventBus.ts` defines a typed event bus. The bus wraps Node.js `EventEmitter`. It allows 100 listeners at once.

The six event names are:

- `charger_status`
- `connector_status`
- `session_started`
- `session_updated`
- `session_ended`
- `ocpp_log`

`emitEvent()` publishes one event. `onEvent()` subscribes to one event and returns an unsubscribe function. `subscribeAll()` subscribes to all six events.

`GET /api/events` is the SSE endpoint. SSE means Server-Sent Events. It streams events from server to browser over one HTTP connection. The handler sets the right headers, flushes headers, and disables buffering. A 25-second heartbeat keeps the connection open. Each event is written as `event: <name>` followed by `data: <json>`.

The endpoint accepts an optional `cpoId` query parameter. When present, events with a different CPO id are filtered out. `ocpp_log` events have no CPO id, so they pass the server filter. The frontend applies its own CPO filter for logs.

The browser closes the connection to stop the stream. The handler then clears the timer and unsubscribes.

> **Explain this:**
> A stream sends data over time without repeated requests.
> SSE works in one direction only. The server sends. The browser listens.
> A heartbeat is a small comment line that keeps the stream alive.
> A typed bus helps the compiler find wrong event names.

### 5.8 REST API

File: `backend/src/routes/api.ts`. All paths start with `/api`.

Request bodies are checked with Zod schemas. Zod is a validation library. Validation rejects bad data before it reaches the database. A bad body gives HTTP 400 with field details. A duplicate unique value gives HTTP 409. A missing parent row gives HTTP 400. An unexpected error gives HTTP 500.

Most read endpoints accept `?cpoId=<id>`. This filters data for one CPO tenant.

#### Endpoints

| Method | Path | Purpose |
| :--- | :--- | :--- |
| GET | `/health` | Returns `ok`, a timestamp, and the connected charger count. |
| GET | `/events` | Opens the SSE stream. |
| GET | `/overview` | Returns KPIs, station breakdown, connector distribution, and active sessions. |
| GET | `/tenants` | Lists CPO tenants. |
| POST | `/tenants` | Creates a CPO tenant. The code is uppercased and must be unique. |
| GET | `/stations` | Lists stations with charger counts. |
| POST | `/stations` | Creates a station under a CPO. |
| PATCH | `/stations/:id/location` | Sets or clears latitude and longitude. Both values must be present together. |
| GET | `/chargers` | Lists chargers with their connectors. |
| POST | `/chargers` | Pre-registers a charger and provisions connectors. |
| PATCH | `/chargers/:id/tariff` | Assigns or clears a charger tariff. |
| PATCH | `/chargers/:id/station` | Moves a charger to another station. |
| POST | `/chargers/:id/remote-start` | Sends a remote start command. |
| POST | `/chargers/:id/remote-stop` | Sends a remote stop command, with force options. |
| POST | `/chargers/:id/connectors/:connectorId/reset-status` | Resets a connector to Available. |
| POST | `/chargers/:id/trigger-meter` | Sends `TriggerMessage(MeterValues)`. |
| POST | `/chargers/:id/sample-interval` | Sets the meter sample interval. Seconds must be 1 through 3600. |
| GET | `/sessions` | Lists sessions. Filters: status, cpoId, chargerId, limit. |
| GET | `/sessions/:id/invoice` | Builds the GST invoice for a session. |
| GET | `/tariffs` | Lists tariffs. |
| POST | `/tariffs` | Creates a tariff. |
| PUT | `/tariffs/:id` | Updates a tariff. |
| POST | `/tariffs/:id/push-21` | Pushes `SetDefaultTariff` to connected OCPP 2.1 chargers. |
| GET | `/users` | Lists EV users. |
| POST | `/users` | Creates an EV user. The idTag must be unique. |
| POST | `/users/:id/topup` | Adds money to a wallet. |
| PATCH | `/users/:id/status` | Blocks or unblocks a user. |
| GET | `/ocpp-logs` | Lists OCPP frames. Filters: chargePointId, ocppVersion, direction, action, hideHeartbeat, cpoId, limit. |

`GET /sessions` accepts status `ACTIVE`, `COMPLETED`, or `FAILED`. Limit is capped. `GET /ocpp-logs` caps limit at 1000. `hideHeartbeat=true` removes Heartbeat rows.

#### Remote stop behavior

Remote stop is the most careful endpoint. Follow this logic.

1. Validate the charge point id and body.
2. Find the charger and check the live connection.
3. Resolve the active session by id, external id, or connector.
4. If the charger is offline and a session exists, allow a forced finalization only when `force` is true. Otherwise return HTTP 409 with `canForceStop = true`.
5. If no session exists, reconcile stale connectors and report `AlreadyStopped`.
6. If the charger is online, send the OCPP stop command.
7. If the charger returns `Rejected`, report `canForceStop = true` unless `force` is true.
8. If the call throws, re-check the session. A concurrent stop may have completed. Otherwise allow a forced finalization when requested.

The frontend helper `executeGracefulRemoteStop()` turns these results into messages and UI actions.

#### Tariff push

`POST /tariffs/:id/push-21` targets connected OCPP 2.1 chargers. It includes chargers assigned to the tariff. It also includes chargers with no explicit tariff when the tariff is default. It sends `SetDefaultTariff` one charger at a time. The reply lists `pushed` and per-charger results.

> **Explain this:**
> A force stop closes the session in CSMS without charger confirmation.
> CSMS also resets the connector to Available.
> Use force stop only when the charger cannot answer.
> A stale connector is a connector that shows Charging with no active session.
> Reconcile means to bring stored state back in line with real state.

### 5.9 OCPI 2.2.1 API

File: `backend/src/routes/ocpi.ts`. All paths start with `/ocpi`.

OCPI replies use a wrapper. A success reply has `data`, `status_code = 1000`, `status_message = Success`, and a timestamp. An error reply has a status code, message, and timestamp. The code uses 2001 for an invalid payload and 2003 for an unknown object. Pagination headers `X-Total-Count` and `X-Limit` are set for list replies.

The base URL comes from the request host and forwarded protocol. This makes tunneled deployments work.

#### Roles

- SENDER means this CSMS publishes data to a partner.
- RECEIVER means this CSMS accepts data or commands from a partner.

#### Discovery

| Method | Path | Purpose |
| :--- | :--- | :--- |
| GET | `/versions` | Lists version 2.2.1 and its base URL. |
| GET | `/2.2.1` | Lists the six module endpoints and their roles. |

Module endpoints:

| Module | Role | Path |
| :--- | :--- | :--- |
| locations | SENDER | `/ocpi/2.2.1/locations` |
| tariffs | SENDER | `/ocpi/2.2.1/tariffs` |
| sessions | SENDER | `/ocpi/2.2.1/sessions` |
| cdrs | SENDER | `/ocpi/2.2.1/cdrs` |
| tokens | RECEIVER | `/ocpi/2.2.1/tokens` |
| commands | RECEIVER | `/ocpi/2.2.1/commands` |

#### Sender modules

- `GET /locations` maps stations to OCPI Location objects. Each location has EVSEs. Each EVSE has connectors.
- `GET /locations/:locationId` returns one location. Unknown location gives status 2003.
- `GET /locations/:locationId/:evseUid` returns one EVSE. The EVSE must belong to the location.
- `GET /tariffs` maps tariff plans to OCPI Tariff objects. A different peak rate adds a second element with a time restriction.
- `GET /sessions` maps charging sessions to OCPI Session objects. Cost has `excl_vat` and `incl_vat`.
- `GET /cdrs` maps completed sessions to Charge Detail Records. A CDR is the final bill record sent to a partner.

Mapping rules:

- Country code is always `IN`.
- Party id comes from the first three characters of the CPO code.
- Connector types map to OCPI standards. `CCS2` maps to `IEC_62196_T2_COMBO`. `CHAdeMO` maps to `CHADEMO`. `Type2` maps to `IEC_62196_T2`. `BharatDC001` maps to `GBT_DC`.
- Connector status maps to OCPI status. Offline becomes `UNKNOWN`. Charging-like states become `CHARGING`. Faulted becomes `OUTOFORDER`.
- EVSE id has the form `IN*<party>*E<chargerId>`.

#### Receiver modules

- `GET /tokens` lists EV users as OCPI Tokens.
- `PUT /tokens/:countryCode/:partyId/:tokenUid` creates or updates a token. `valid` controls the blocked flag. A new token gets a 1000 INR wallet.
- `POST /tokens/:tokenUid/authorize` returns `ALLOWED` or `BLOCKED`.
- `POST /commands/START_SESSION` validates a token and location. It finds the charger by `evse_uid` or by online charger at `location_id`. It calls `sendRemoteStart()`. It returns `ACCEPTED`, `REJECTED`, or `UNKNOWN_LOCATION`.
- `POST /commands/STOP_SESSION` finds the session by numeric id or external id. It calls `sendRemoteStop()`. It returns `ACCEPTED`, `REJECTED`, or `UNKNOWN_SESSION`.

The command endpoints accept an optional `response_url`. The current code does not call that URL. This is a known gap. A full OCPI receiver usually posts an asynchronous result to the response URL.

> **Explain this:**
> OCPI lets one charging network use another network's chargers.
> The sender publishes read-only data.
> The receiver accepts tokens and commands.
> A token is the partner's version of an RFID card.
> A command result is returned in the HTTP reply here.
> The response URL would allow a later reply. That part is not implemented.

### 5.10 API documentation

`backend/src/docs/openapi.ts` holds an OpenAPI specification. OpenAPI is a standard format for API documents. The server exposes it as raw JSON at `/openapi.json`. Swagger UI renders it at `/api-docs`. Swagger UI is a web page for trying API calls. The sidebar in the console links to this page.

---

## 6. Frontend architecture

The frontend is a React 19 application. React is a library for building user interfaces. Vite is the build tool and dev server. TypeScript adds types to JavaScript. Tailwind CSS provides the styles. shadcn/ui and Radix provide ready interface parts. Recharts draws the charts. Sonner shows toast messages. A toast is a small message that appears for a short time.

### 6.1 App shell

`frontend/src/App.tsx` is the root component.

1. `App` wraps everything in `SseProvider`.
2. `CsmsShell` holds the active tab, the tenants, the selected CPO id, and the theme.
3. The theme is saved in `localStorage` under `csms_theme`. The code reads it on load. A saved `dark` value enables dark mode.
4. `loadTenants()` fetches CPO tenants on mount.
5. Global SSE listeners show toast messages for `charger_status`, `session_started`, and `session_ended`.
6. The selected CPO filter suppresses toasts for other CPOs.
7. `Layout` renders the sidebar, header, and page content.
8. Five tabs switch the page. The tabs are `overview`, `stations`, `sessions`, `tariffs-users`, and `ocpp-inspector`.
9. A `Toaster` renders all toast messages.

`frontend/src/components/Layout.tsx` defines the shell. It has a desktop sidebar and a mobile overlay. The sidebar lists the five pages. It shows SSE status and tenant count. It links to Swagger docs. The header holds the CPO filter, the SSE badge, the **Connect Charger** dialog, and the theme toggle.

### 6.2 SSE hook

`frontend/src/hooks/useSse.ts` defines `SseProvider`, `useSseStatus()`, and `useSseEvent()`.

`SseProvider` opens one `EventSource` to `/api/events`. An EventSource is the browser API for SSE. It listens for all six event names. Each event updates `lastEventAt` and calls all subscribers for that event name.

On error, the provider closes the stream and reconnects with a growing delay. The delay starts at 1500 ms. It grows by 1.5 times up to 10000 ms. On open, the delay resets. This is exponential backoff. Backoff prevents a rapid retry loop.

`useSseStatus()` returns connection state. The sidebar uses it to show Live, Reconnecting, or Offline.

`useSseEvent(events, handler)` subscribes a component. It keeps the latest handler in a ref. This avoids resubscribing on every render.

> **Explain this:**
> One browser stream serves all pages.
> Each page subscribes only to the events it needs.
> Reconnect keeps the console live after a short network loss.
> Backoff means each retry waits longer than the last one.

### 6.3 API client

`frontend/src/lib/api.ts` wraps `fetch`. It parses the JSON body. On an error status, it throws `ApiError`. `ApiError` carries the HTTP status and extra stop fields such as `canForceStop` and `sessionId`.

The `api` object has one method per REST endpoint. It builds query strings with `buildQuery()`. It skips empty, null, and undefined values. `api.remoteStop()` uses `encodeURIComponent()` for the charge point id. This protects ids with special characters.

`frontend/src/lib/remoteStop.ts` holds `executeGracefulRemoteStop()`. This helper handles the stop result. It shows a toast for `ForceStopped`, `AlreadyStopped`, `Rejected`, and plain success. It calls callbacks for reconcile, force stop, and refresh. All stop buttons on all pages use this helper. This keeps behavior the same across the console.

### 6.4 Overview page

File: `frontend/src/pages/OverviewPage.tsx`.

This is the landing page. It shows the network at a glance.

Features:

1. Four KPI cards. KPI means Key Performance Indicator. The cards show online chargers, active sessions, total energy, and total revenue including GST.
2. A progress bar shows the share of online chargers.
3. A bar chart shows energy and revenue by station.
4. A pie chart shows connector status distribution. Each status has its own color.
5. A live active session grid. Each card shows the driver, elapsed time, energy, power, live cost, and battery SoC.
6. A one-second timer updates elapsed time without a new request.
7. SSE listeners update cards as events arrive. A `charger_status` event marks a session online or offline. A `session_started` event adds a card. A `session_updated` event replaces card data. A `session_ended` event removes the card.
8. A Stop or Force Stop button on each session card. Offline chargers use Force Stop.

The page refreshes data silently on most events. Silent refresh means no loading spinner. The operator sees fresh numbers without a flash.

### 6.5 Stations and Chargers page

File: `frontend/src/pages/StationsPage.tsx`. This is the largest page.

It loads six lists at once: stations, chargers, tenants, tariffs, users, and active sessions.

#### Station section

Features:

1. Station cards show name, address, CPO code, coordinates, and online count.
2. Click a card to filter chargers by that station. Click again to clear the filter.
3. **Add Station** opens a form. The form takes CPO tenant, name, address, city, state, latitude, and longitude.
4. Latitude must be from -90 to 90. Longitude must be from -180 to 180. Both coordinates must be given together.
5. **Use Current Location** asks the browser for geolocation. The browser prompts the user for permission.
6. **Edit Lat/Long** opens a dialog to set or clear coordinates. The same validation applies.

#### Charger section

Features:

1. A table lists charge points. Columns show charge point, CPO and station, protocol, tariff, and connectors.
2. Search filters by charge point id, station, CPO, or vendor.
3. A version filter selects 1.6J, 2.0.1, 2.1, or all.
4. **Register Charger** opens a form. The form takes id, station, OCPP version, type, power, connector count, connector type, tariff, vendor, and model. Choosing AC sets 22 kW and Type2. Choosing DC Fast sets 60 kW and CCS2.
5. **Change Station** moves a charger. If the target CPO differs, the backend picks that CPO's default tariff.
6. Each connector row shows its number, EVSE id for 2.x, type, and status badge.
7. Remote Start is enabled when the charger is online and no session is active. The dialog offers a user list with wallet balances and a custom idTag field.
8. Remote Stop appears during an active session. Force Stop appears when the charger is offline or rejected a stop.
9. Reset Status appears when a connector shows a charging state with no active session.

SSE listeners update charger and connector state in place. When an unknown charger appears, the page reloads all lists. This supports auto-register from a simulator.

> **Explain this:**
> Auto-registration means the server creates a charger record on first contact.
> The operator does not need to pre-register a simulator charger.
> The page still refreshes so that the new charger gets full details.

### 6.6 Sessions and Billing page

File: `frontend/src/pages/SessionsPage.tsx`.

Two tabs divide the page.

#### Active Sessions tab

1. One card per active session.
2. Live metrics show the driver, elapsed time, energy, power, voltage, current, live total, energy cost, and GST amount.
3. SoC appears as a progress bar when the charger reports it. AC chargers usually show `N/A (AC)`.
4. A meter sync badge shows the last meter time. `Awaiting first MeterValues` appears before the first tick.
5. A rate badge shows base rate or peak ToD.
6. **Fetch Meter** sends `TriggerMessage(MeterValues)` now.
7. **Remote Stop** or **Force Stop** ends the session.
8. SSE listeners add, update, and remove cards.

#### Completed History tab

1. A table of completed sessions.
2. Search matches invoice, charger, station, user, idTag, and transaction id.
3. Protocol filter selects an OCPP version.
4. ToD filter selects peak or base sessions.
5. Each row shows invoice, charger, user, duration, energy, applied rate, and total paid.
6. **View GST Invoice** opens the invoice modal.

### 6.7 GST Invoice modal

File: `frontend/src/components/GstInvoiceModal.tsx`.

1. The modal fetches `GET /api/sessions/:id/invoice` when it opens.
2. It shows the CPO name, code, GSTIN, and email.
3. It shows the tax invoice number, issue time, and transaction id.
4. It shows the charging station and billed driver.
5. It shows an itemized table. The table lists energy charges, taxable value, CGST, SGST, and total paid.
6. It shows the applied ToD rate and the energy amount.
7. **Export CSV** downloads a comma-separated file. Cells with commas or quotes are escaped.
8. **Export JSON** downloads the raw invoice object.
9. **Print / Save PDF** calls the browser print dialog. Print styles hide the buttons.
10. A Retry button appears when loading fails.

### 6.8 Tariffs and EV Users page

File: `frontend/src/pages/TariffsUsersPage.tsx`.

Two tabs divide the page.

#### Tariffs tab

1. A table lists tariffs with CPO, base rate, peak rate, peak hours, GST, and default badge.
2. **New Tariff Plan** opens the create form. **Edit** opens the same form with values filled in.
3. The form takes CPO, name, base rate, peak rate, GST, peak start hour, peak end hour, and a default flag.
4. The CPO field is disabled during edit.
5. The default flag tells the backend to apply this tariff to auto-registered chargers.
6. **Push Tariff (OCPP 2.1)** sends `SetDefaultTariff`. A badge shows the number of connected 2.1 chargers on that tariff.
7. A second table assigns tariffs to chargers. Each row has a select box. `NONE` means use the CPO default.
8. SSE listeners for charger status and session end reload the data.

#### EV Users tab

1. A table lists drivers with name, idTag, contact, wallet balance, and auth status.
2. Search matches name, idTag, email, and phone.
3. A balance below 100 INR is shown in a warning color.
4. A switch blocks or unblocks a driver. A blocked driver gets `Blocked` from Authorize.
5. **Add EV User** opens a form with idTag, name, email, phone, and initial wallet.
6. **Top Up** opens a dialog with presets of 200, 500, 1000, and 2000 INR. A custom amount is also allowed.

> **Explain this:**
> A blocked driver cannot start a new session.
> An existing session is not stopped when a driver is blocked.
> Wallet money is added before charging and deducted after charging.

### 6.9 OCPP Inspector page

File: `frontend/src/pages/OcppInspectorPage.tsx`.

This page is a wire-level debug console.

Features:

1. The **Live Streaming** button pauses or resumes new frames in the view. Pause affects only the view. The backend still stores logs.
2. **Clear View** empties the local table. It does not delete database rows.
3. **Reload** fetches up to 250 recent frames.
4. Category buttons filter frames. Categories are All, Meter and Tx, Boot and Status, Remote Cmds, and Errors.
5. A filter toolbar selects charge point, OCPP version, direction, and action text. A switch hides Heartbeat frames.
6. A diagnostics bar selects an online charger. **Fetch MeterValues** sends a trigger. **5s Interval** sets the sample interval to five seconds.
7. The console table shows time, direction, charger, version, frame type, action, and a parsed summary.
8. Clicking a row opens a slide-over panel.
9. The panel shows parsed measurands as a table. Raw values are shown next to normalized values.
10. The panel has tabs for Payload JSON, OCPP-J Wire Frame, and the matched counterpart frame.
11. Copy buttons copy the payload or the full wire frame.
12. A matched request and response are joined by message id. The panel shows the round-trip time in milliseconds. RTT means round-trip time.

The page rebuilds a wire frame from the log row. It uses the message type to choose the array shape. This lets the operator copy a frame that looks like real OCPP traffic.

### 6.10 Simulator dialog

File: `frontend/src/components/SimulatorBadge.tsx`.

The dialog helps an operator connect a simulator.

1. Enter a Charge Point ID. The default is `SD1`.
2. Copy the local URL `ws://localhost:8080/ocpp/<id>`.
3. Enter a tunnel host. The default text is a Cloudflare placeholder.
4. Copy the cloudflared command.
5. Copy the base `wss://` URL when the simulator appends the id itself.
6. Copy the full `wss://` URL when the simulator uses one field.
7. Three tabs explain the subprotocol and supported actions for 1.6J, 2.0.1, and 2.1.

### 6.11 Shared UI parts

`frontend/src/components/ui/` holds small interface parts. These are button, card, dialog, input, label, badge, select, table, tabs, sheet, switch, progress, and separator. They are local components based on shadcn/ui. Each part has one job. Pages compose them into screens.

`frontend/src/lib/utils.ts` holds formatters:

- `cn()` combines Tailwind class names.
- `formatINR()` formats money with Indian grouping and two decimals.
- `formatKwh()` formats energy with three decimals.
- `formatDateTime()` formats a full date and time.
- `formatTimeOnly()` formats only the time.
- `formatDuration()` formats elapsed time as `MM:SS` or `HH:MM:SS`.

---

## 7. End-to-end flows

Read these flows in order. Each step is one action. These flows show how the parts work together.

### 7.1 Charger boot and auto-registration

1. The simulator opens a WebSocket to `/ocpp/SD1` with subprotocol `ocpp2.0.1`.
2. The gateway validates the path and subprotocol.
3. The gateway registers the socket in the registry.
4. The database has no `SD1` charger, so the gateway auto-registers it.
5. Auto-registration creates a default CPO, station, and tariff when needed.
6. The gateway emits `charger_status`.
7. The SSE stream delivers the event to the console.
8. The console adds or refreshes the charger row.
9. The simulator sends `BootNotification`.
10. The 2.0.1 adapter reads `chargingStation` data and calls `autoRegisterCharger()` again.
11. The charger now has vendor, model, and boot status `Accepted`.
12. The adapter returns `Accepted`, current time, and interval 60.
13. The gateway sends the CALLRESULT.
14. After 500 ms, the gateway sends `SetVariables` to set a five-second sample interval.
15. The OCPP Inspector shows both directions of every frame.

### 7.2 Remote start and live billing

1. The operator opens **Stations & Chargers**.
2. The operator clicks **Remote Start** on an available connector.
3. The operator picks an EV user and clicks **Send Remote Start**.
4. The frontend calls `POST /api/chargers/SD1/remote-start` with `idTag`, `connectorNumber`, and `evseId`.
5. The API checks that the charger is connected.
6. `sendRemoteStart()` picks the adapter for the live version.
7. For 1.6, the adapter sends `RemoteStartTransaction`. For 2.x, it sends `RequestStartTransaction`.
8. The simulator accepts the command.
9. The simulator sends `StartTransaction` or `TransactionEvent` with `Started`.
10. The adapter creates an active session and sets the connector to Charging.
11. The adapter emits `session_started` and `connector_status`.
12. The console adds a live session card.
13. The gateway asks for one meter value after 1.5 seconds.
14. The simulator sends `MeterValues` or `TransactionEvent` with `Updated`.
15. `processMeterUpdate()` computes the energy delta, cost, GST, and total.
16. The adapter emits `session_updated`.
17. For 2.x, the adapter pushes `CostUpdated` to the charger.
18. The console updates kWh, kW, SoC, and cost without a page reload.
19. The 4-second poll asks for more data when readings become stale.

### 7.3 Wallet safety stop

1. A meter update raises the session total above the driver's wallet balance.
2. `triggerSafetyAutoStopIfLowWallet()` reads the session and the user.
3. `checkLowWalletBalance()` returns `isLow = true`.
4. The function adds the session id to the in-flight guard.
5. The function sends a remote stop for that session.
6. The charger answers and sends a stop event.
7. The session is finalized and the wallet is charged.
8. `clearAutoStopGuard()` removes the session id.
9. If the stop fails, the guard is removed in the catch block. A later tick can try again.

### 7.4 Remote stop, invoice, and wallet deduction

1. The operator clicks **Remote Stop** on the active session.
2. `executeGracefulRemoteStop()` calls `POST /api/chargers/SD1/remote-stop`.
3. The API resolves the active session.
4. The API sends `RemoteStopTransaction` or `RequestStopTransaction`.
5. The simulator accepts and sends `StopTransaction` or `TransactionEvent` with `Ended`.
6. The adapter calls `finalizeSessionTransaction()`.
7. The function adds a final energy delta when the stop meter is higher.
8. The function computes final GST and total.
9. The function creates the invoice number.
10. The function marks the session completed.
11. The function deducts the total from the wallet in the same transaction.
12. The adapter resets the connector to Available.
13. The adapter emits `session_ended` and `connector_status`.
14. The console moves the session to Completed History.
15. The operator clicks **View GST Invoice** to see the itemized bill.
16. The operator checks the lower wallet balance in **Tariffs & EV Users**.

If the charger is offline, the operator uses **Force Stop**. The API then calls `forceFinalizeActiveSession()`. Steps 7 through 16 still happen. No OCPP command is sent.

### 7.5 OCPP 2.1 tariff push

1. The operator opens **Tariffs & EV Users**.
2. The operator creates or edits a tariff with base rate, peak rate, peak hours, and GST.
3. The operator assigns the tariff to an online 2.1 charger.
4. The operator clicks **Push Tariff (OCPP 2.1)**.
5. The frontend calls `POST /api/tariffs/:id/push-21`.
6. The API finds connected 2.1 chargers assigned to the tariff.
7. The 2.1 adapter builds `SetDefaultTariff` with one or two prices.
8. The adapter sends the CALL and waits for the reply.
9. The API returns pushed count and per-charger results.
10. The console shows a success toast with the counts.
11. The Inspector shows the OUT frame and the IN CALLRESULT.

### 7.6 OCPI start session

1. An eMSP partner calls `POST /ocpi/2.2.1/commands/START_SESSION`. An eMSP is an e-Mobility Service Provider. It sells charging to drivers.
2. The request carries a token uid and a location id.
3. The OCPI router validates the body. A bad body gets status 2001.
4. The router checks the token. A blocked token gets `REJECTED`.
5. The router finds the charger by EVSE uid or by an online charger at the location.
6. An unknown charger gets `UNKNOWN_LOCATION`.
7. The router calls `sendRemoteStart()`.
8. The OCPP command goes out over the charger's WebSocket.
9. The router returns `ACCEPTED` or `REJECTED` in the OCPI wrapper.

---

## 8. Configuration

| Setting | Where | Default | Effect |
| :--- | :--- | :--- | :--- |
| `PORT` | Environment variable | `8080` | Backend HTTP and WebSocket port. |
| Vite proxy targets | `frontend/vite.config.ts` | `localhost:8080` | Where the console sends API and WebSocket traffic. |
| Frontend port | `frontend/vite.config.ts` | `5173` | Dev server port. The host flag is enabled. |
| WebSocket ping interval | `backend/src/ocpp/gateway.ts` | 30000 ms | Liveness check interval. |
| Meter poll interval | `backend/src/ocpp/gateway.ts` | 4000 ms | Stale session poll interval. |
| Stale meter threshold | `backend/src/ocpp/gateway.ts` | 4500 ms | Age that triggers a meter poll. |
| CALL timeout | `backend/src/ocpp/registry.ts` | 15000 ms | Time to wait for an OCPP reply. |
| SSE heartbeat | `backend/src/routes/api.ts` | 25000 ms | Keeps the event stream open. |
| SSE reconnect base | `frontend/src/hooks/useSse.ts` | 1500 ms | First retry delay. |
| SSE reconnect cap | `frontend/src/hooks/useSse.ts` | 10000 ms | Maximum retry delay. |
| Body size limit | `backend/src/server.ts` | 1 MB | Maximum JSON request body. |
| Database path | `backend/src/db/database.ts` | `backend/data/csms.db` | SQLite file location. |

---

## 9. Operational notes and limits

Read this section before you deploy the system.

1. **No authentication.** The REST API, OCPI API, and WebSocket endpoint have no login or token check. Anyone who can reach the server can read and change data. Add authentication before any production use.
2. **No demo seed.** `seedDatabaseIfEmpty()` inserts no records. A fresh database is empty. Add a CPO, station, tariff, and user through the console, or connect a charger to trigger auto-registration.
3. **Auto-registration creates defaults.** The first connecting charger creates a CPO named `Connected OCPP Network`, a station named `Socket-Connected Chargers`, and a default tariff of 12 INR per kWh with 18 percent GST. Review these records before real billing.
4. **In-memory connection state.** The registry is process-local. A restart loses all live connections. Chargers are marked offline at startup. Chargers must reconnect.
5. **Single process design.** The SSE bus and the registry are in memory. Running several backend processes would split state. Use one process, or add a shared broker before scaling out.
6. **OCPI response URL is not used.** START_SESSION and STOP_SESSION return the result in the HTTP reply. They do not post to `response_url`. Add that for strict OCPI receiver behavior.
7. **OCPI has no mutual TLS or tokens.** The current OCPI router does not check partner credentials.
8. **Unknown idTags are accepted.** OCPP 1.6 `Authorize` accepts an unknown tag. Only a tag with `is_blocked = 1` gets `Blocked`.
9. **Force stop is a CSMS-side close.** It finalizes the bill and resets the connector. It cannot tell the physical charger to stop. Use it only after the charger fails to answer.
10. **Invoice numbers use session ids.** The format is deterministic. It is not a tax-compliant sequence with seals or digital signatures.
11. **Time zone matters.** Peak pricing uses `Asia/Kolkata`. Server time stamps are UTC ISO strings. The UI formats them in the Indian locale.
12. **Logs can grow.** Every OCPP frame is stored in `ocpp_logs`. Add a retention job for long-running systems.
13. **CORS is open.** Express CORS allows all origins. Restrict this in production.
14. **Tunnel URLs change.** Quick tunnels give a new host on each start. Update the host in the Simulator dialog each time.

---

## 10. Where to look when you change something

| Task | File to open first |
| :--- | :--- |
| Add an OCPP action | The matching adapter in `backend/src/ocpp/adapters/`. |
| Change frame routing | `backend/src/ocpp/gateway.ts`. |
| Change pending call behavior | `backend/src/ocpp/registry.ts`. |
| Change billing math | `backend/src/services/billingService.ts`. |
| Add a database field | `backend/src/db/schema.sql`, `types.ts`, and the repository. |
| Add a REST endpoint | `backend/src/routes/api.ts`. |
| Add an OCPI endpoint | `backend/src/routes/ocpi.ts`. |
| Publish a new live event | `backend/src/events/eventBus.ts`, `backend/src/types.ts`, and `frontend/src/types.ts`. |
| Change a console page | The matching file in `frontend/src/pages/`. |
| Change shared stop behavior | `frontend/src/lib/remoteStop.ts`. |
| Change API docs | `backend/src/docs/openapi.ts`. |
| Change proxy or ports | `frontend/vite.config.ts` and `backend/src/server.ts`. |

---

## 11. Quick mental model

Hold this model in mind while you work.

1. The **database** stores the truth about chargers, sessions, money, and logs.
2. The **registry** stores which chargers are live right now.
3. The **gateway** turns WebSocket frames into adapter calls.
4. The **adapters** turn OCPP actions into database writes and events.
5. The **billing service** turns meter deltas into money.
6. The **event bus** turns changes into live UI updates.
7. The **REST API** serves reads, forms, and commands to the console.
8. The **OCPI API** serves partners outside the company.
9. The **console** shows the state and sends operator commands.

Every feature in this project fits into one of these nine parts. When you read a new file, ask which part it belongs to. Then ask what data it reads and what data it writes. This habit makes the code easy to understand.
