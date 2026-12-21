/**
 * Benchmark #3: editor:change fan-out latency (1 writer, N receivers)
 *
 * The server relays each editor:change to every OTHER socket in the session room
 * (socket.to(sessionId).emit(...)), so the work per edit grows with the number of
 * receivers. This script measures how latency changes as receivers are added.
 *
 * For every edit we record two times from the same emit:
 *   - first: emit -> the first receiver got it
 *   - last:  emit -> the slowest receiver got it (the headline number: the edit has
 *            reached everyone only when the last receiver has it)
 *
 * Receivers are added incrementally (1, then 3, then 7 ...), because every connected
 * guest receives every edit. The list must be ascending.
 *
 * Run (dev server running, session open, browser tab closed):
 *   BENCH_COOKIE='<name>=<value>' BENCH_SESSION_ID=<id> BENCH_HOST_ID=<id> \
 *     npx tsx scripts/bench/edit-fanout.ts
 *
 * Optional: BENCH_URL, BENCH_RECEIVERS (ascending, default 1,3,7),
 *           BENCH_CONTENT_BYTES (default 2000), BENCH_SAMPLES, BENCH_WARMUP
 */
import { io, type Socket } from "socket.io-client";
import { performance } from "node:perf_hooks";
import os from "node:os";

const SERVER_URL = process.env.BENCH_URL ?? "http://localhost:3000";
const SESSION_ID = process.env.BENCH_SESSION_ID;
const HOST_ID = process.env.BENCH_HOST_ID;
const WARMUP = Number(process.env.BENCH_WARMUP ?? 20);
const SAMPLES = Number(process.env.BENCH_SAMPLES ?? 200);
const CONTENT_BYTES = Number(process.env.BENCH_CONTENT_BYTES ?? 2000);
const RECEIVER_COUNTS = (process.env.BENCH_RECEIVERS ?? "1,3,7")
  .split(",")
  .map((s) => Number(s.trim()));
const JOIN_TIMEOUT_MS = 20000;
const SAMPLE_TIMEOUT_MS = 10000;

if (!SESSION_ID || !HOST_ID) {
  console.error("Set BENCH_SESSION_ID and BENCH_HOST_ID (see header comment).");
  process.exit(1);
}
const ascending = RECEIVER_COUNTS.every((n, i) => n >= 1 && (i === 0 || n > RECEIVER_COUNTS[i - 1]));
if (RECEIVER_COUNTS.some((n) => !Number.isInteger(n)) || !ascending) {
  console.error("BENCH_RECEIVERS must be ascending positive integers, e.g. 1,3,7");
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

// Each guest needs a DISTINCT valid 24-char hex ObjectId (the DB column is an ObjectId;
// the server tracks participants by userId). These do not match real users, so the
// server's lookups simply find nothing.
const guestId = (n: number) => n.toString(16).padStart(24, "0");

const baseContent = "const value = 12345;\n".repeat(Math.ceil(CONTENT_BYTES / 21));
let seqCounter = 0;

// One persistent listener per guest. While an edit is "pending", each arrival is
// timestamped the moment the handler runs (before any other work).
interface Pending {
  marker: string;
  need: number;
  arrivals: number[];
  onComplete: () => void;
}
let pending: Pending | null = null;

function attachReceiver(socket: Socket) {
  socket.on("editor:change", (p: { content: string }) => {
    const t = performance.now();
    if (!pending || !p.content.endsWith(pending.marker)) return;
    pending.arrivals.push(t);
    if (pending.arrivals.length === pending.need) pending.onComplete();
  });
}

// Emits one edit from the host; resolves when all `need` receivers have it.
function measureOne(host: Socket, need: number): Promise<{ first: number; last: number }> {
  return new Promise((resolve, reject) => {
    const marker = `// bench-seq:${seqCounter++}`;
    const arrivals: number[] = [];
    let t0 = 0;

    const timer = setTimeout(() => {
      pending = null;
      reject(new Error(`sample timed out: ${arrivals.length}/${need} receivers got ${marker}`));
    }, SAMPLE_TIMEOUT_MS);

    pending = {
      marker,
      need,
      arrivals,
      onComplete: () => {
        clearTimeout(timer);
        pending = null;
        resolve({ first: arrivals[0] - t0, last: arrivals[need - 1] - t0 });
      },
    };

    // Same fields the app sends: EditorChangePayload in useCollabSocket.ts, with
    // changes: [] as in CollabEditor.handleEditorChange.
    const payload = {
      sessionId: SESSION_ID,
      userId: HOST_ID,
      userName: "bench-host",
      fileId: "bench-file",
      filePath: "bench/bench.ts",
      content: baseContent + marker,
      changes: [],
      timestamp: Date.now(),
    };
    t0 = performance.now();
    host.emit("editor:change", payload);
  });
}

function percentile(sorted: number[], q: number): number {
  const idx = Math.min(sorted.length - 1, Math.ceil((q / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

interface Row {
  receivers: number;
  min: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  firstP50: number;
}

async function runCount(host: Socket, receivers: number): Promise<Row> {
  // Sequential on purpose: one edit in flight at a time, no queueing between edits.
  for (let i = 0; i < WARMUP; i++) await measureOne(host, receivers);

  const lasts: number[] = [];
  const firsts: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const r = await measureOne(host, receivers);
    lasts.push(r.last);
    firsts.push(r.first);
  }
  const sl = [...lasts].sort((a, b) => a - b);
  const sf = [...firsts].sort((a, b) => a - b);
  return {
    receivers,
    min: sl[0],
    mean: lasts.reduce((a, b) => a + b, 0) / lasts.length,
    p50: percentile(sl, 50),
    p95: percentile(sl, 95),
    p99: percentile(sl, 99),
    max: sl[sl.length - 1],
    firstP50: percentile(sf, 50),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const sockets: Socket[] = [];
  try {
    const host = await connectAndJoin(HOST_ID!, "bench-host"); // host must join first
    sockets.push(host);

    const guests: Socket[] = [];
    const rows: Row[] = [];

    for (const n of RECEIVER_COUNTS) {
      // Add guests until we have n. Joins are sequential (several DB queries each).
      while (guests.length < n) {
        const idx = guests.length + 1;
        process.stdout.write(`joining guest ${idx}... `);
        const g = await connectAndJoin(guestId(idx), `bench-guest-${idx}`);
        attachReceiver(g);
        guests.push(g);
        sockets.push(g);
        console.log("ok");
      }
      await sleep(1500); // let join broadcasts and any polling -> websocket upgrade settle

      process.stdout.write(`measuring ${n} receiver(s)... `);
      try {
        rows.push(await runCount(host, n));
        console.log("done");
      } catch (e) {
        console.log(`FAILED: ${(e as Error).message}`);
        console.log("Stopping the sweep; larger counts are not attempted.");
        break;
      }
    }

    const transports = new Set(sockets.map((s) => s.io.engine.transport.name));
    const f = (n: number) => n.toFixed(2).padStart(8);
    console.log("\n=== editor:change fan-out latency (MEASURED, this run) ===");
    console.log(`server:     ${SERVER_URL}`);
    console.log(`transport:  ${[...transports].join(",")} on all ${sockets.length} sockets (observed)`);
    console.log(`machine:    ${os.cpus()[0]?.model}, node ${process.version}`);
    console.log(`samples:    ${SAMPLES} per receiver count (+${WARMUP} warmup), one edit in flight`);
    console.log(`payload:    ~${CONTENT_BYTES} bytes of file content, changes: []`);
    console.log("latency in ms, emit -> LAST receiver (slowest of N); 'first p50' = emit -> first receiver\n");
    console.log(
      ["receivers", "     min", "    mean", "     p50", "     p95", "     p99", "     max", "first p50"].join(" ")
    );
    for (const r of rows) {
      console.log(
        [String(r.receivers).padStart(9), f(r.min), f(r.mean), f(r.p50), f(r.p95), f(r.p99), f(r.max), f(r.firstP50).padStart(9)].join(" ")
      );
    }
  } finally {
    for (const s of sockets) s.disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});