# CodeForge Benchmarks

This document records how CodeForge's collaboration performance is measured and
what the measurements were. Every number below was produced by running the script
in this repo. Nothing is estimated or extrapolated.

## Benchmark 1: `editor:change` propagation latency

**Script:** `scripts/bench/edit-propagation.ts`

### What is measured

The time from one client emitting a real `editor:change` Socket.IO event to a second
client in the same session receiving the relayed `editor:change` event.

```
client A emit  ->  Socket.IO server (relay to room)  ->  client B receive
   t0                                                         t1
latency = t1 - t0
```

The server handler for this event is a direct in-memory broadcast
(`socket.to(sessionId).emit("editor:change", ...)`). It makes no database call
before broadcasting.

### Method

1. Two `socket.io-client` clients connect to a running dev server and join the same
   session with the real `collab:join` event, host first.
2. The host emits `editor:change` using the same payload fields as the app
   (`sessionId, userId, userName, fileId, filePath, content, changes, timestamp`).
3. The guest's listener stops the timer when it receives that specific edit
   (matched by a marker in the content).
4. Edits are sent one at a time (one in flight), so the result is pure latency,
   not queueing.
5. 20 warmup edits are discarded, then 200 samples are recorded.
6. Both clients run in one Node process and share one clock
   (`performance.now()`), so there is no clock-skew error.

### What it does NOT measure

- Real network latency (everything is on localhost).
- Monaco applying the remote edit or React re-rendering.
- Client-side handling in `handleRemoteEditorChange`.
- Behaviour with more than 2 clients, concurrent edits, or sustained load.
- Cursor events or other event types.
- Payload sizes other than ~2 KB. The `changes` field is sent as `null` in
  Benchmarks 1 and 2; the app itself sends `[]` (`CollabEditor.handleEditorChange`),
  a difference of a couple of bytes. Benchmark 3 sends `[]`.

### Conditions

| Item | Value |
|---|---|
| Machine | Apple M2 (MacBook Air) |
| Node | v22.16.0 |
| Server | local `npm run dev` (custom server, Socket.IO path `/api/socket`) |
| Transport | WebSocket (printed by the script in runs 2 and 3; not captured for run 1) |
| Clients | 2 (host + guest), same process |
| Payload | ~2000 bytes of file content |
| Samples | 200 per run, +20 warmup discarded |
| Browser tab for the session | closed for all runs |
| Run order | run 1 was the first run after restarting the dev server; runs 2 and 3 followed back to back |
| Date | 2026-12-18 |

### Results (measured)

| Run | min | mean | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|
| 1 | 0.21 ms | 0.56 ms | 0.29 ms | 0.75 ms | 4.78 ms | 34.40 ms |
| 2 | 0.17 ms | 0.26 ms | 0.23 ms | 0.38 ms | 0.51 ms | 2.71 ms |
| 3 | 0.16 ms | 0.25 ms | 0.22 ms | 0.36 ms | 0.61 ms | 2.14 ms |

(An earlier single run with the same setup gave p50 0.23 ms, p95 0.37 ms, max 1.04 ms.
It is not counted in the table because the run conditions were not logged.)

### Observations

- Across the three logged runs, p50 was 0.22 to 0.29 ms and p95 was 0.36 to 0.75 ms.
- Run 1 had a noticeably worse tail (p99 4.78 ms, max 34.40 ms) than runs 2 and 3.
  It was also the first run after a server restart. That is consistent with a
  cold-start effect, but this has **not** been verified. All runs are reported as measured.
- With 200 samples, p99 rests on only 2 data points, so p50 and p95 are the more
  reliable figures.

### How to interpret this

On a local machine, the server's relay step for an `editor:change` event is
sub-millisecond at the median. That means the relay is unlikely to be the
bottleneck in collaboration latency. It does not say anything about latency
over a real network, or about what users see on screen.

### Reproduce

1. Start the app: `npm run dev`.
2. Create a collab session as the host in the app, then close the browser tab.
3. Find the session's `sessionId` and the host's user id (`hostId`), for example with
   `npx prisma studio` (table `CollabSession`).
4. The app's auth middleware redirects unauthenticated requests to `/api/socket`, so
   the script must send your session cookie. Export it without putting it in shell
   history, and never commit it:
   ```
   read -rs BENCH_COOKIE && export BENCH_COOKIE
   # paste: <cookie-name>=<value>   (copy the Cookie header from DevTools)
   ```
5. Run:
   ```
   BENCH_SESSION_ID=<sessionId> BENCH_HOST_ID=<hostId> npx tsx scripts/bench/edit-propagation.ts
   ```

Optional environment variables: `BENCH_URL`, `BENCH_SAMPLES`, `BENCH_WARMUP`,
`BENCH_CONTENT_BYTES`.

Side effects: the script joins the real session, so it updates the host's
`lastSeenAt` and adds entries to the server's in-memory participant and activity
state. Restart the dev server afterwards to clear them. It does not modify workspace data.

## Benchmark 2: `editor:change` latency vs. payload size

**Script:** `scripts/bench/edit-propagation-payload.ts`

### What is measured

Same measurement as Benchmark 1 (client A emit to client B receive). The only thing
that changes between rows is the size of the file content in the event. CodeForge
sends the full file content on every `editor:change`, not a diff, so payload size is
the first variable that could make the relay slower.

Sizes: 1,000 / 10,000 / 100,000 / 500,000 bytes of ASCII content (1 char = 1 byte).
The event is slightly larger than the content (other fields plus JSON overhead).
Sizes are run in ascending order in one process. JSON serialisation inside `emit()`
is included in the timed section, because a real client pays that cost too.

### Conditions

| Item | Value |
|---|---|
| Machine | Apple M2 (MacBook Air) |
| Node | v22.16.0 |
| Transport | WebSocket (observed by the script: host and guest, all 3 runs) |
| Clients | 2 (host + guest), same process |
| Samples | 200 per size per run, +20 warmup discarded |
| Runs | 3, back to back |


### Results (measured; all times in ms)

| Content size | Run | min | mean | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|---|
| 1,000 B | 1 | 0.18 | 0.29 | 0.26 | 0.44 | 0.54 | 0.93 |
| 1,000 B | 2 | 0.16 | 0.26 | 0.24 | 0.38 | 0.61 | 1.20 |
| 1,000 B | 3 | 0.16 | 0.24 | 0.21 | 0.36 | 0.72 | 0.99 |
| 10,000 B | 1 | 0.48 | 0.55 | 0.54 | 0.61 | 0.72 | 0.81 |
| 10,000 B | 2 | 0.51 | 0.68 | 0.54 | 0.88 | 5.02 | 6.03 |
| 10,000 B | 3 | 0.45 | 0.51 | 0.50 | 0.57 | 0.66 | 0.90 |
| 100,000 B | 1 | 1.87 | 2.96 | 2.16 | 4.44 | 7.31 | 14.59 |
| 100,000 B | 2 | 1.84 | 2.88 | 2.23 | 3.97 | 5.54 | 15.33 |
| 100,000 B | 3 | 1.82 | 2.70 | 2.02 | 3.85 | 4.25 | 4.49 |
| 500,000 B | 1 | 9.10 | 10.30 | 9.70 | 11.28 | 37.75 | 45.47 |
| 500,000 B | 2 | 8.84 | 9.58 | 9.38 | 10.56 | 12.11 | 28.28 |
| 500,000 B | 3 | 8.85 | 9.81 | 9.37 | 12.22 | 15.39 | 32.39 |

### Observations

- **Latency grows with payload size.** Median (p50) range across the three runs:
  0.21 to 0.26 ms at 1 KB, 0.50 to 0.54 ms at 10 KB, 2.02 to 2.23 ms at 100 KB, and
  9.37 to 9.70 ms at 500 KB.
- **The growth is not proportional at small sizes.** From 1 KB to 10 KB (10x the
  size) the median rose about 2.1 to 2.4x. From 10 KB to 100 KB (10x) it rose about
  4x. From 100 KB to 500 KB (5x) it rose about 4.2 to 4.6x. This is consistent with a
  fixed cost per event plus a cost that scales with size; the data does not show which
  part of the pipeline (serialisation, parsing, framing, the server) accounts for it.
- **Medians were stable across runs**: within about 10% of each other at 10 KB and
  above. The 1 KB row varied most (0.21 to 0.26 ms).
- **Tails are noisier at larger sizes.** At 500 KB, p99 ranged from 12.11 to 37.75 ms
  and max from 28.28 to 45.47 ms. With 200 samples, p99 rests on only 2 data points,
  so p50 and p95 are the more reliable columns. The cause of the outliers was not
  investigated.

### Limitations

Everything listed for Benchmark 1 applies (localhost, 2 clients in one process,
one edit in flight, no Monaco or React time). In addition:

- Content is repetitive ASCII; compression is not enabled in the Socket.IO setup
  shown to us, but this was not verified.
- Sizes above 500 KB were not tested, including behaviour at Socket.IO's
  `maxHttpBufferSize` limit.
- These are relay times on localhost. Over a real network, larger payloads also cost
  transfer time, which is not measured here.
- How often the app actually sends `editor:change` while typing (debounce) and how
  large real project files are have not been measured, so these results do not by
  themselves say how users experience large files.

### Reproduce

Same setup as Benchmark 1, then:

```
BENCH_SESSION_ID=<sessionId> BENCH_HOST_ID=<hostId> npx tsx scripts/bench/edit-propagation-payload.ts
```

Optional: `BENCH_SIZES` (comma-separated byte counts), `BENCH_SAMPLES`, `BENCH_WARMUP`.

## Benchmark 3: `editor:change` fan-out (1 writer, N receivers)

**Script:** `scripts/bench/edit-fanout.ts`

### What is measured

One writer (the host) emits `editor:change`; N guests in the same session receive it.
The server relays each edit to every other socket in the room, so the work per edit
grows with N. For every edit the script records, from the same emit:

- **last**: emit until the slowest of the N receivers got it (the headline number)
- **first**: emit until the fastest receiver got it

Receivers are added incrementally (1, then 3, then 7 guests) and stay connected,
because every connected guest receives every edit. Each guest has a distinct valid
user id. The payload is ~2 KB of content with `changes: []`, as in the app.
One edit is in flight at a time; 20 warmup edits are discarded per receiver count.

### Conditions

| Item | Value |
|---|---|
| Machine | Apple M2 (MacBook Air) |
| Node | v22.16.0 |
| Transport | WebSocket on all 8 sockets (observed by the script, all 3 runs) |
| Clients | 1 host + up to 7 guests, all in one Node process |
| Samples | 200 per receiver count per run, +20 warmup discarded |
| Runs | 3, back to back |


### Results (measured; all times in ms)

"last" columns are emit to the slowest receiver. "first p50" is the median emit to the
fastest receiver.

| Receivers | Run | min | mean | p50 | p95 | p99 | max | first p50 |
|---|---|---|---|---|---|---|---|---|
| 1 | 1 | 0.14 | 0.24 | 0.21 | 0.37 | 0.83 | 1.45 | 0.21 |
| 1 | 2 | 0.13 | 0.21 | 0.18 | 0.34 | 0.46 | 2.16 | 0.18 |
| 1 | 3 | 0.17 | 0.43 | 0.22 | 0.88 | 6.36 | 9.44 | 0.22 |
| 3 | 1 | 0.18 | 0.31 | 0.28 | 0.55 | 0.66 | 0.97 | 0.21 |
| 3 | 2 | 0.19 | 0.29 | 0.25 | 0.50 | 0.80 | 1.88 | 0.19 |
| 3 | 3 | 0.18 | 0.25 | 0.23 | 0.37 | 0.44 | 0.68 | 0.17 |
| 7 | 1 | 0.24 | 0.32 | 0.30 | 0.47 | 0.61 | 0.86 | 0.17 |
| 7 | 2 | 0.24 | 0.53 | 0.32 | 0.88 | 5.95 | 10.81 | 0.19 |
| 7 | 3 | 0.24 | 0.33 | 0.30 | 0.52 | 0.77 | 0.98 | 0.17 |

### Observations

- **The median time to the last receiver rose slightly with more receivers**: 0.18 to
  0.22 ms with 1 receiver, 0.23 to 0.28 ms with 3, and 0.30 to 0.32 ms with 7. The
  order 1 < 3 < 7 held in all three runs, but the differences are small, around 0.1 ms.
- **The median time to the first receiver stayed at 0.17 to 0.22 ms** for every
  receiver count. The growth in "last" therefore comes from the gap between the first
  and last receiver, which was about 0.13 ms at 7 receivers in all three runs.
- **Tail outliers appeared in different places in different runs**: run 2 at 7 receivers
  (p99 5.95 ms, max 10.81 ms) and run 3 at 1 receiver (p99 6.36 ms, max 9.44 ms). In this
  data they were not tied to the receiver count. The cause was not investigated. With
  200 samples, p99 rests on only 2 data points.

### Limitations

Everything listed for Benchmark 1 applies, plus:

- All clients run in one Node process, so part of the first-to-last gap may be the
  script handling 7 incoming messages one after another, not the server. Treat the
  fan-out growth as an upper bound on the server's cost.
- Only 2 KB payloads were tested with multiple receivers. Whether fan-out cost grows
  faster with larger payloads (Benchmark 2) was not measured.
- 7 receivers is the largest count tested. It reflects 1 host + 7 guests, not a
  verified limit of the application.
- Only one writer. Several users editing at once was not tested.

### Reproduce

Same setup as Benchmark 1, then:

```
BENCH_SESSION_ID=<sessionId> BENCH_HOST_ID=<hostId> npx tsx scripts/bench/edit-fanout.ts
```

Optional: `BENCH_RECEIVERS` (ascending, default `1,3,7`), `BENCH_CONTENT_BYTES`,
`BENCH_SAMPLES`, `BENCH_WARMUP`.

## Benchmark 4: cursor event latency (`cursor:move` to `collab:remote-cursor`)

**Script:** `scripts/bench/cursor-propagation.ts`

### What is measured

The time from a client emitting the real `cursor:move` event to another client in the
same session receiving the relayed `collab:remote-cursor` event. The server handler
re-emits the event under the new name and adds a server-side timestamp. The event
sent is ~179 bytes of JSON (`sessionId, userId, userName, fileId, filePath, position`,
no `selection`), matching what `CollabEditor` and `emitCursorMove` send when nothing
is selected. Each event is matched on arrival by a unique `position.lineNumber`.

The one variable is **pacing**, the wait between events:

- `b2b`: back-to-back, no wait (comparable to Benchmarks 1 to 3)
- `100ms`: a 100 ms wait between events, matching the 100 ms cursor debounce in
  `CollabEditor`, so the app sends at most one cursor event per 100 ms per user

One event is in flight at a time. 20 warmup events are discarded per pacing.

### Conditions

| Item | Value |
|---|---|
| Machine | Apple M2 (MacBook Air) |
| Node | v22.16.0 |
| Transport | WebSocket (host and guest, observed, all 3 runs) |
| Clients | 2 (host + guest), same process |
| Samples | 200 per pacing per run, +20 warmup discarded |
| Runs | 3, back to back |
| Browser tab for the session | TODO: confirm closed |
| Power source / Low Power Mode | TODO: confirm |
| Date | TODO: confirm |

### Results (measured; all times in ms)

| Pacing | Run | min | mean | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|---|
| b2b | 1 | 0.15 | 0.36 | 0.28 | 0.60 | 0.80 | 9.95 |
| b2b | 2 | 0.14 | 0.22 | 0.21 | 0.33 | 0.52 | 0.64 |
| b2b | 3 | 0.17 | 0.26 | 0.21 | 0.54 | 1.00 | 1.74 |
| 100 ms | 1 | 0.52 | 1.58 | 1.76 | 2.10 | 2.41 | 2.73 |
| 100 ms | 2 | 0.58 | 1.62 | 1.82 | 2.28 | 2.57 | 5.84 |
| 100 ms | 3 | 0.61 | 1.60 | 1.69 | 1.95 | 2.06 | 2.23 |

### Observations

- **Back-to-back, the cursor path is as fast as the edit path**: p50 0.21 to 0.28 ms,
  p95 0.33 to 0.60 ms. This is similar to the 2 KB `editor:change` results in
  Benchmark 1 (p50 0.22 to 0.29 ms) even though the event is much smaller (~179 bytes).
- **With a 100 ms wait between events, latency was clearly higher**: p50 1.69 to
  1.82 ms and p95 1.95 to 2.28 ms, roughly 6 to 9 times the back-to-back median.
  The minimum also rose (0.52 to 0.61 ms versus 0.14 to 0.17 ms), so the whole
  distribution moved, not just the tail. This was consistent across all three runs.
- **The cause was not investigated.** Possible explanations, none tested, include
  CPU idle or power-state effects, timer and scheduler wake-ups, and connections or
  code paths going cold between events.
- **What it implies for Benchmarks 1 to 3:** they all sent events back to back, so they
  describe the busy case. Intermittent real use may be slower. This was only measured
  for cursor events; the same effect on `editor:change` was not tested.
- **For scale:** the `CollabEditor` debounce delays each cursor emit by 100 ms,
  much more than the ~2 ms measured relay time at that pacing.

### Pacing sweep (single run)

Same script with `BENCH_INTERVALS_MS=0,10,50,100,250,500`, 200 samples per row (+20
warmup), **one run only**. The TODO conditions above apply.

| Pacing | min | mean | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|
| b2b | 0.17 | 0.28 | 0.23 | 0.45 | 0.55 | 2.60 |
| 10 ms | 0.29 | 1.07 | 1.14 | 1.58 | 2.96 | 9.03 |
| 50 ms | 0.34 | 1.31 | 1.44 | 1.75 | 1.99 | 6.85 |
| 100 ms | 0.50 | 1.54 | 1.60 | 1.88 | 2.07 | 2.15 |
| 250 ms | 0.59 | 1.81 | 1.86 | 2.26 | 2.33 | 2.50 |
| 500 ms | 0.62 | 1.95 | 2.13 | 2.33 | 3.05 | 4.46 |

- **The increase appears at the smallest wait tested.** A 10 ms gap raised the median
  from 0.23 ms to 1.14 ms (about 5 times).
- **Longer waits add comparatively little.** The median rose from 1.14 ms at 10 ms to
  2.13 ms at 500 ms, and the minimum rose from 0.29 ms to 0.62 ms.
- **The 100 ms row is similar to the three earlier runs** (p50 1.60 ms here versus 1.69
  to 1.82 ms).
- Tails in this single run include outliers (max 9.03 ms at 10 ms, 6.85 ms at 50 ms), and
  p99 rests on 2 data points per row. Repeat runs would be needed before relying on
  the exact shape of the curve.
- The cause was not investigated.

### Limitations

Everything listed for Benchmark 1 applies, plus:

- This does not include `useRemoteCursors` or the Monaco decorations that draw the
  cursor, which were not reviewed.
- One receiver only, and no `selection` field.
- The server logs several lines per cursor event, so results depend on how quickly the
  terminal running the dev server prints output.

### Reproduce

Same setup as Benchmark 1, then:

```
BENCH_SESSION_ID=<sessionId> BENCH_HOST_ID=<hostId> npx tsx scripts/bench/cursor-propagation.ts
```

Optional: `BENCH_INTERVALS_MS` (default `0,100`), `BENCH_SAMPLES`, `BENCH_WARMUP`.

## Planned

- Check whether `editor:change` shows the same effect when events are paced (the cursor
  sweep showed the increase already at a 10 ms gap)
- Fan-out combined with larger payloads (for example 7 receivers at 100 KB)
- Many concurrent writers
- Receivers in separate processes, to remove the single-process caveat