/**
 * Benchmark #4: cursor event latency (cursor:move -> collab:remote-cursor)
 *
 * A client emits the real `cursor:move` event; the server relays it to the other
 * clients in the session as `collab:remote-cursor`. We time emit -> receive.
 *
 * The one variable swept here is PACING: how long the writer waits between events.
 *   0 ms   = back-to-back (CPU and sockets stay "hot", best case)
 *   100 ms = the app's real cursor debounce (CollabEditor emits at most every 100 ms)
 * Still one event in flight at a time, so this is pure latency, not queueing.
 *
 * Run (dev server running, session open, browser tab closed):
 *   BENCH_COOKIE='<name>=<value>' BENCH_SESSION_ID=<id> BENCH_HOST_ID=<id> \
 *     npx tsx scripts/bench/cursor-propagation.ts
 *
 * Optional: BENCH_URL, BENCH_INTERVALS_MS (default 0,100), BENCH_SAMPLES, BENCH_WARMUP
 */
import { io, type Socket } from "socket.io-client";
import { performance } from "node:perf_hooks";
import os from "node:os";

const SERVER_URL = process.env.BENCH_URL ?? "http://localhost:3000";
const SESSION_ID = process.env.BENCH_SESSION_ID;
const HOST_ID = process.env.BENCH_HOST_ID;
const WARMUP = Number(process.env.BENCH_WARMUP ?? 20);
const SAMPLES = Number(process.env.BENCH_SAMPLES ?? 200);
const INTERVALS_MS = (process.env.BENCH_INTERVALS_MS ?? "0,100")
  .split(",")
  .map((s) => Number(s.trim()));
const JOIN_TIMEOUT_MS = 20000;
const SAMPLE_TIMEOUT_MS = 10000;

if (!SESSION_ID || !HOST_ID) {
  console.error("Set BENCH_SESSION_ID and BENCH_HOST_ID (see header comment).");
  process.exit(1);
}
if (INTERVALS_MS.some((n) => !Number.isFinite(n) || n < 0)) {
  console.error("BENCH_INTERVALS_MS must be non-negative numbers, e.g. 0,100");
  process.exit(1);
}

// Same join flow as useCollabSocket: connect, emit collab:join, wait for collab:joined.
function connectAndJoin(userId: string, userName: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(SERVER_URL, {
      path: "/api/socket",
      addTrailingSlash: false,
      // The app's middleware redirects unauthenticated requests to /api/socket.
      extraHeaders: process.env.BENCH_COOKIE
        ? { Cookie: process.env.BENCH_COOKIE }
        : undefined,
    });
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error(`${userName}: join timed out`));
    }, JOIN_TIMEOUT_MS);

    socket.on("connect", () =>
      socket.emit("collab:join", { sessionId: SESSION_ID, userId, userName })
    );
    socket.once("collab:joined", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.on("collab:error", (d: { message: string }) => {
      clearTimeout(timer);
      socket.disconnect();
      reject(new Error(`${userName}: server rejected join: ${d.message}`));
    });
    socket.on("connect_error", (e) => {
      clearTimeout(timer);
      reject(new Error(`${userName}: connect_error: ${e.message}`));
    });
  });
}

let seqCounter = 0;

// Same fields the app sends: CollabEditor builds {fileId, filePath, position, selection},
// and useCollabSocket.emitCursorMove adds {sessionId, userId, userName}. `selection` is
// undefined (omitted) when nothing is selected, which is the common case.
// lineNumber carries a unique sequence number so we can match each event on arrival.
function buildPayload(seq: number) {
  return {
    sessionId: SESSION_ID,
    userId: HOST_ID,
    userName: "bench-host",
    fileId: "bench-file",
    filePath: "bench/bench.ts",
    position: { lineNumber: seq, column: 1 },
  };
}

// Emits one cursor:move from `sender`, resolves with ms until `receiver` gets
// the relayed collab:remote-cursor.
function measureOne(sender: Socket, receiver: Socket): Promise<number> {
  return new Promise((resolve, reject) => {
    const seq = ++seqCounter;
    const timer = setTimeout(() => {
      receiver.off("collab:remote-cursor", onCursor);
      reject(new Error(`sample ${seq} timed out`));
    }, SAMPLE_TIMEOUT_MS);

    let t0 = 0;
    const onCursor = (p: { position?: { lineNumber: number } }) => {
      const t1 = performance.now();
      if (p.position?.lineNumber !== seq) return; // not our sample
      clearTimeout(timer);
      receiver.off("collab:remote-cursor", onCursor);
      resolve(t1 - t0);
    };
    receiver.on("collab:remote-cursor", onCursor);

    const payload = buildPayload(seq);
    t0 = performance.now();
    sender.emit("cursor:move", payload);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function percentile(sorted: number[], q: number): number {
  const idx = Math.min(sorted.length - 1, Math.ceil((q / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

interface Row {
  intervalMs: number;
  min: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

async function runInterval(host: Socket, guest: Socket, intervalMs: number): Promise<Row> {
  for (let i = 0; i < WARMUP; i++) {
    await measureOne(host, guest);
    if (intervalMs > 0) await sleep(intervalMs);
  }

  const times: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    times.push(await measureOne(host, guest));
    if (intervalMs > 0) await sleep(intervalMs); // wait between events, like the app's debounce
  }

  const sorted = [...times].sort((a, b) => a - b);
  return {
    intervalMs,
    min: sorted[0],
    mean: times.reduce((a, b) => a + b, 0) / times.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1],
  };
}

async function main() {
  const host = await connectAndJoin(HOST_ID!, "bench-host"); // host must join first
  // Must be a valid 24-char hex ObjectId (the DB column is an ObjectId).
  const guest = await connectAndJoin("000000000000000000000001", "bench-guest");

  try {
    await sleep(1500); // let join broadcasts and any polling -> websocket upgrade settle
    const hostTransport = host.io.engine.transport.name;
    const guestTransport = guest.io.engine.transport.name;

    const rows: Row[] = [];
    for (const intervalMs of INTERVALS_MS) {
      process.stdout.write(`measuring with ${intervalMs} ms between events... `);
      try {
        rows.push(await runInterval(host, guest, intervalMs));
        console.log("done");
      } catch (e) {
        console.log(`FAILED: ${(e as Error).message}`);
        console.log("Stopping the sweep.");
        break;
      }
    }

    const f = (n: number) => n.toFixed(2).padStart(8);
    console.log("\n=== cursor:move -> collab:remote-cursor latency (MEASURED, this run) ===");
    console.log(`server:     ${SERVER_URL}`);
    console.log(`transport:  host=${hostTransport} guest=${guestTransport} (observed)`);
    console.log(`machine:    ${os.cpus()[0]?.model}, node ${process.version}`);
    console.log(`samples:    ${SAMPLES} per pacing (+${WARMUP} warmup discarded), one event in flight`);
    console.log(`event:      ~${JSON.stringify(buildPayload(seqCounter)).length} bytes as sent (JSON), no selection`);
    console.log("latency in ms; 'pacing' = wait between events\n");
    console.log(["  pacing", "     min", "    mean", "     p50", "     p95", "     p99", "     max"].join(" "));
    for (const r of rows) {
      const label = r.intervalMs === 0 ? "b2b" : `${r.intervalMs}ms`;
      console.log([label.padStart(8), f(r.min), f(r.mean), f(r.p50), f(r.p95), f(r.p99), f(r.max)].join(" "));
    }
    console.log("\n(b2b = back-to-back, no wait between events)");
  } finally {
    host.disconnect();
    guest.disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});