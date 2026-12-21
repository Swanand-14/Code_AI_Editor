/**
 * Benchmark #2: editor:change propagation latency vs payload size
 *
 * Same method as Benchmark #1 (edit-propagation.ts), but the file content in the
 * event grows across several sizes. CodeForge sends the FULL file content on every
 * editor:change (not a diff), so payload size is the first thing that could make
 * the relay slower.
 *
 * Only one thing changes between rows of the result table: the content size.
 *
 * Run (dev server running, session open, browser tab closed):
 *   BENCH_COOKIE='<name>=<value>' BENCH_SESSION_ID=<id> BENCH_HOST_ID=<id> \
 *     npx tsx scripts/bench/edit-propagation-payload.ts
 *
 * Optional: BENCH_URL, BENCH_SIZES (comma-separated bytes), BENCH_SAMPLES, BENCH_WARMUP
 */
import { io, type Socket } from "socket.io-client";
import { performance } from "node:perf_hooks";
import os from "node:os";

const SERVER_URL = process.env.BENCH_URL ?? "http://localhost:3000";
const SESSION_ID = process.env.BENCH_SESSION_ID;
const HOST_ID = process.env.BENCH_HOST_ID;
const WARMUP = Number(process.env.BENCH_WARMUP ?? 20);
const SAMPLES = Number(process.env.BENCH_SAMPLES ?? 200);
const SIZES = (process.env.BENCH_SIZES ?? "1000,10000,100000,500000")
  .split(",")
  .map((s) => Number(s.trim()));
const JOIN_TIMEOUT_MS = 20000;
const SAMPLE_TIMEOUT_MS = 10000;

if (!SESSION_ID || !HOST_ID) {
  console.error("Set BENCH_SESSION_ID and BENCH_HOST_ID (see header comment).");
  process.exit(1);
}
if (SIZES.some((n) => !Number.isFinite(n) || n <= 0)) {
  console.error("BENCH_SIZES must be positive numbers, e.g. 1000,10000,100000");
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

// File-like ASCII content of exactly `bytes` bytes (1 char = 1 byte, so size is exact).
function makeContent(bytes: number): string {
  const parts: string[] = [];
  let len = 0;
  for (let i = 0; len < bytes; i++) {
    const line = `const value${i} = ${i * 7919};\n`;
    parts.push(line);
    len += line.length;
  }
  return parts.join("").slice(0, bytes);
}

let seqCounter = 0;

// Emits one edit from `sender`, resolves with ms until `receiver` gets it.
function measureOne(sender: Socket, receiver: Socket, baseContent: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const marker = `// bench-seq:${seqCounter++}`;
    const timer = setTimeout(() => {
      receiver.off("editor:change", onChange);
      reject(new Error(`sample timed out (${marker})`));
    }, SAMPLE_TIMEOUT_MS);

    let t0 = 0;
    const onChange = (p: { content: string }) => {
      if (!p.content.endsWith(marker)) return; // not our sample
      const t1 = performance.now();
      clearTimeout(timer);
      receiver.off("editor:change", onChange);
      resolve(t1 - t0);
    };
    receiver.on("editor:change", onChange);

    // Same fields as EditorChangePayload in useCollabSocket.ts.
    // The payload is built BEFORE t0; JSON serialisation inside emit() is timed,
    // because a real client pays that cost too.
    const payload = {
      sessionId: SESSION_ID,
      userId: HOST_ID,
      userName: "bench-host",
      fileId: "bench-file",
      filePath: "bench/bench.ts",
      content: baseContent + marker,
      changes: null, // TODO: real Monaco change array once CollabEditor has been reviewed
      timestamp: Date.now(),
    };
    t0 = performance.now();
    sender.emit("editor:change", payload);
  });
}

function percentile(sorted: number[], q: number): number {
  const idx = Math.min(sorted.length - 1, Math.ceil((q / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

interface Row {
  bytes: number;
  min: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

async function runSize(host: Socket, guest: Socket, bytes: number): Promise<Row> {
  const base = makeContent(bytes);
  // Sequential on purpose: one edit in flight at a time = pure latency, no queueing.
  for (let i = 0; i < WARMUP; i++) await measureOne(host, guest, base);

  const times: number[] = [];
  for (let i = 0; i < SAMPLES; i++) times.push(await measureOne(host, guest, base));

  const sorted = [...times].sort((a, b) => a - b);
  return {
    bytes,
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
    await new Promise((r) => setTimeout(r, 1500)); // let any polling -> websocket upgrade finish
    const hostTransport = host.io.engine.transport.name;
    const guestTransport = guest.io.engine.transport.name;

    const rows: Row[] = [];
    for (const bytes of SIZES) {
      process.stdout.write(`measuring ${bytes} bytes... `);
      try {
        rows.push(await runSize(host, guest, bytes));
        console.log("done");
      } catch (e) {
        console.log(`FAILED: ${(e as Error).message}`);
        console.log("Stopping the sweep; larger sizes are not attempted.");
        break;
      }
    }

    const f = (n: number) => n.toFixed(2).padStart(8);
    console.log("\n=== editor:change latency vs payload size (MEASURED, this run) ===");
    console.log(`server:     ${SERVER_URL}`);
    console.log(`transport:  host=${hostTransport} guest=${guestTransport} (observed)`);
    console.log(`machine:    ${os.cpus()[0]?.model}, node ${process.version}`);
    console.log(`samples:    ${SAMPLES} per size (+${WARMUP} warmup discarded), one edit in flight`);
    console.log("latency in ms; 'bytes' is the file content size, the event is slightly larger\n");
    console.log(["   bytes", "     min", "    mean", "     p50", "     p95", "     p99", "     max"].join(" "));
    for (const r of rows) {
      console.log(
        [String(r.bytes).padStart(8), f(r.min), f(r.mean), f(r.p50), f(r.p95), f(r.p99), f(r.max)].join(" ")
      );
    }
  } finally {
    host.disconnect();
    guest.disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});