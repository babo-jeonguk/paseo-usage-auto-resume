import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { PLUGIN } from "../../e2e/support/session.mjs";

const METHOD = "auto-resume.resume-now";

export function resumeAnswers() {
  const answers = [];
  return {
    answers,
    connection() {
      const asked = new Map();
      return (direction, data) => {
        let message;
        try {
          ({ message } = JSON.parse(String(data)));
        } catch {
          return;
        }
        if (
          direction === "sent" &&
          message?.type === "plugin.rpc.invoke.request" &&
          message.pluginId === PLUGIN &&
          message.method === METHOD
        )
          asked.set(message.requestId, message.input);
        const { requestId, output } = message?.payload ?? {};
        if (direction === "received" && asked.has(requestId)) {
          answers.push({ id: asked.get(requestId).id, result: output?.result ?? "no result" });
          asked.delete(requestId);
        }
      };
    },
  };
}

// A phone's toast is gone before the screen can be read, so what Resume now answered is read on the way to the daemon.
export async function observeResumeNow({ cliDir, target }) {
  const { WebSocket, WebSocketServer } = createRequire(join(cliDir, "package.json"))("ws");
  const { answers, connection } = resumeAnswers();
  const websocket = new WebSocketServer({ noServer: true }),
    upstreams = new Set();
  const server = createServer((request, response) => {
    const forward = httpRequest(
      `http://${target}`,
      { method: request.method, path: request.url, headers: { ...request.headers, host: target } },
      (reply) => {
        response.writeHead(reply.statusCode, reply.headers);
        reply.pipe(response);
      },
    );
    forward.on("error", () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    });
    response.on("close", () => forward.destroy());
    request.pipe(forward);
  });
  server.on("upgrade", (request, socket, head) => {
    const upstream = new WebSocket(`ws://${target}${request.url}`, { handshakeTimeout: 10_000 });
    upstreams.add(upstream);
    upstream.once("close", () => upstreams.delete(upstream));
    upstream.on("error", () => socket.destroy());
    socket.once("close", () => upstream.terminate());
    upstream.once("open", () => {
      if (socket.destroyed) return;
      websocket.handleUpgrade(request, socket, head, (downstream) => {
        const frame = connection();
        downstream.on("error", () => upstream.terminate());
        upstream.once("close", () => downstream.terminate());
        for (const [from, to, direction] of [
          [downstream, upstream, "sent"],
          [upstream, downstream, "received"],
        ]) {
          from.on("message", (data, binary) => {
            if (!binary) frame(direction, data);
            if (to.readyState === WebSocket.OPEN) to.send(data, { binary });
          });
        }
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    answers,
    port: server.address().port,
    close() {
      for (const upstream of upstreams) upstream.terminate();
      server.closeAllConnections();
      server.close();
    },
  };
}
