# Event seat reservation API

REST API for creating events and reserving seats. It uses Express, Zod, and Node's built-in `node:sqlite` module. Reservation writes run in a `BEGIN IMMEDIATE` transaction so a seat check and insert cannot interleave with another writer.

## Requirements

- Node.js 22.5 or newer (`node:sqlite` is required)
- npm

## Setup

```bash
npm install
npm run typecheck
npm test
npm run dev
```

The server listens on `http://127.0.0.1:3000` and stores data in `events.sqlite`.

On startup it prints temporary bearer tokens for the local demo users `admin`, `alice`, and `bob`. Those tokens exist only in memory and are not written to request logs.

## Authentication

Send `Authorization: Bearer <token>`.

- Missing or invalid tokens return `401`.
- Creating an event requires the admin role and returns `403` for other signed-in users.
- The authenticated user comes from the token. User ids in a request body are ignored.

## Endpoints

| Method | Path | Access | Result |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | `{ "status": "okay" }` |
| `GET` | `/events` | Public | Events ordered by date, with `available` seats |
| `POST` | `/events` | Admin | Creates an event |
| `POST` | `/events/:eventId/reservations` | Signed in | Reserves seats |
| `GET` | `/me/reservations` | Signed in | The caller's reservations |
| `DELETE` | `/reservations/:reservationId` | Owner | Cancels that reservation |

Create an event with a future UTC timestamp and a capacity from 1 to 1,000,000:

```json
{ "date": "2099-09-01T18:00:00Z", "capacity": 5 }
```

Reserve seats with an `Idempotency-Key` header:

```json
{ "seats": 3 }
```

Repeating the same key with the same event and seat count returns the original reservation. Reusing the key with a different event or seat count returns `409`. A request that asks for more seats than remain also returns `409`.

Cancellation sets the reservation status to `cancelled`. Available seats are calculated from active reservations, so a cancelled booking returns its seats without a separate counter. Cancelling the same reservation again leaves availability unchanged.

Malformed JSON returns `400`. A body larger than 8 KB returns `413`.
