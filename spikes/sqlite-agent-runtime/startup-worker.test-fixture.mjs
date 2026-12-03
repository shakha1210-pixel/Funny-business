import { parentPort } from "node:worker_threads";

if (!parentPort) throw new Error("Startup test fixture requires a Worker Thread");

parentPort.on("message", ({ id, method }) => {
  if (method === "close") {
    parentPort.postMessage({ id, ok: true, result: { closed: true } });
    parentPort.close();
    return;
  }
  if (method === "getRun") {
    parentPort.postMessage({ id, ok: true, result: null });
    return;
  }
  parentPort.postMessage({
    id,
    ok: false,
    error: { name: "Error", message: "Unsupported fixture method: " + method },
  });
});

// Deliberately delay readiness so the client has time to admit queued calls.
setTimeout(() => parentPort.postMessage({ type: "ready" }), 250);
