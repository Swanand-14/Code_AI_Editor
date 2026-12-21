/**
 * Benchmark #1: editor:change propagation latency (server relay baseline)
 *
 * Two Socket.IO clients join the same CodeForge session, exactly like the app does
 * (collab:join). The "host" emits a real `editor:change` event; the "guest" receives
 * the relayed `editor:change`. We time emit -> receive with performance.now().
 *
 * Both clients live in this one Node process, so they share one clock.
 * No clock-sync problem, and no production code is touched.
 *
 * Run (dev server must be running):
 *   BENCH_SESSION_ID=<sessionId> BENCH_HOST_ID=<hostId> npx tsx scripts/bench/edit-propagation.ts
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
const TIMEOUT_MS = 20000;

if (!SESSION_ID || !HOST_ID) {
  console.error("Set BENCH_SESSION_ID and BENCH_HOST_ID (see header comment).");
  process.exit(1);
}

// Same join flow as useCollabSocket: connect, emit collab:join, wait for collab:joined.
function connectAndJoin(userId: string, userName: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(SERVER_URL, {
  path: "/api/socket",
  addTrailingSlash: false,
  extraHeaders: process.env.BENCH_COOKIE
    ? { Cookie: process.env.BENCH_COOKIE }
    : undefined,
});
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error(`${userName}: join timed out`));
    }, TIMEOUT_MS);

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

const baseContent = "const value = 12345;\n".repeat(Math.ceil(CONTENT_BYTES / 21));

// Emits one edit from `sender`, resolves with ms until `receiver` gets it.
function measureOne(sender: Socket, receiver: Socket, seq: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const marker = `// bench-seq:${seq}`;
    const timer = setTimeout(() => {
      receiver.off("editor:change", onChange);
      reject(new Error(`sample ${seq} timed out`));
    }, TIMEOUT_MS);

    let t0 = 0;
    const onChange = (p: { content: string }) => {
      if (!p.content.endsWith(marker)) return; // not our sample
      const t1 = performance.now();
      clearTimeout(timer);
      receiver.off("editor:change", onChange);
      resolve(t1 - t0);
    };
    receiver.on("editor:change", onChange);

    // Same fields as EditorChangePayload in useCollabSocket.ts
    const payload = {
      sessionId: SESSION_ID,
      userId: HOST_ID,
      userName: "bench-host",
      fileId: "bench-file",
      filePath: "bench/bench.ts",
      content: baseContent + marker,
      changes: null, // TODO: replace with a real Monaco change array once we've seen CollabEditor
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

async function main() {
  const host = await connectAndJoin(HOST_ID!, "bench-host"); // host must join first
  const guest = await connectAndJoin("000000000000000000000001", "bench-guest");

  await new Promise((r) => setTimeout(r, 1500)); // let the upgrade finish
console.log("transport:", host.io.engine.transport.name, guest.io.engine.transport.name);

  try {
    // Sequential on purpose: one edit in flight at a time = pure latency, no queueing.
    for (let i = 0; i < WARMUP; i++) await measureOne(host, guest, -(i + 1));

    const times: number[] = [];
    for (let i = 0; i < SAMPLES; i++) times.push(await measureOne(host, guest, i));

    const sorted = [...times].sort((a, b) => a - b);
    const mean = times.reduce((a, b) => a + b, 0) / times.length;
    const f = (n: number) => `${n.toFixed(2)} ms`;

    console.log("\n=== editor:change propagation latency (MEASURED, this run) ===");
    console.log(`server:        ${SERVER_URL}  (websocket transport)`);
    console.log(`machine:       ${os.cpus()[0]?.model}, node ${process.version}`);
    console.log(`samples:       ${SAMPLES} (+${WARMUP} warmup discarded)`);
    console.log(`payload:       ~${CONTENT_BYTES} bytes of file content`);
    console.log(`min / mean:    ${f(sorted[0])} / ${f(mean)}`);
    console.log(`p50 / p95:     ${f(percentile(sorted, 50))} / ${f(percentile(sorted, 95))}`);
    console.log(`p99 / max:     ${f(percentile(sorted, 99))} / ${f(sorted[sorted.length - 1])}`);
  } finally {
    host.disconnect();
    guest.disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});