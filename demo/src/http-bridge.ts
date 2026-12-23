// Serves a fetch-style handler `(Request) => Promise<Response>` -- what every
// `@stellar/mpp` server method and `@lookout/plugin`'s wrapHandler produce --
// over node:http, since mppx/server's own toNodeListener only wraps a single
// unwrapped method, not a handler already composed with our plugin.
import { createServer, type Server } from "node:http";

export type FetchHandler = (request: Request) => Promise<Response>;

export function serve(handler: FetchHandler, port: number): Server {
  const server = createServer(async (req, res) => {
    const url = `http://127.0.0.1:${port}${req.url ?? "/"}`;
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      headers.set(key, Array.isArray(value) ? value.join(", ") : value);
    }

    let body: Buffer | undefined;
    if (req.method !== "GET" && req.method !== "HEAD") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      body = Buffer.concat(chunks);
    }

    const request = new Request(url, { method: req.method, headers, body });
    const response = await handler(request);

    const resHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      resHeaders[key] = value;
    });
    res.writeHead(response.status, resHeaders);
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  server.listen(port);
  return server;
}
