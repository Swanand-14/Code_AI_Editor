import { io } from "socket.io-client";

const URL = "http://localhost:3000";
const { COOKIE, SESSION_ID } = process.env;

function attempt(label, cookie, afterConnect) {
  return new Promise((resolve) => {
    const socket = io(URL, {
      path: "/api/socket",
      reconnection: false,
      extraHeaders: cookie ? { Cookie: cookie } : {},
    });
    const done = () => { socket.close(); resolve(); };
    socket.on("connect_error", (e) => { console.log(label, "-> REJECTED:", e.message); done(); });
    socket.on("connect", () => {
      console.log(label, "-> CONNECTED");
      socket.onAny((event, data) => {
        console.log("   received", event, data?.participants?.map((p) => [p.userId, p.userName]) ?? "");
      });
      afterConnect?.(socket);
      setTimeout(done, 3000);
    });
  });
}

await attempt("1. no cookie");
await attempt("2. fake cookie", "__Secure-next-auth.session-token=garbage");
if (COOKIE) {
  await attempt("3. real cookie, not joined", COOKIE, (s) => {
    s.emit("collab:request-participants", { sessionId: SESSION_ID });
    s.emit("webcontainer:request-sync", { sessionId: SESSION_ID });
  });
  await attempt("4. spoofed identity", COOKIE, (s) =>
    s.emit("collab:join", { sessionId: SESSION_ID, userId: "spoofed", userName: "Evil" }));
}