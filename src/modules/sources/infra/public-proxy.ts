import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { hostOf, isPublicAddress } from "../domain/public-address";

export interface PublicProxyOptions {
  /** Which addresses can be reached (default: only public ones). Tests use their own. */
  isAllowed?: (address: string, port: number) => boolean;
}

export interface PublicProxy {
  url: string;
  close(): Promise<void>;
}

const CONNECT_TIMEOUT_MS = 10_000;

/**
 * A local HTTP proxy that only connects to public addresses. The crawler visits sites it doesn't
 * control: a redirect, a sitemap or a page's JavaScript could point it to services on the private
 * network (databases, cloud metadata). Checking URLs is not enough, because a public name can
 * resolve to a private address: here the name is resolved once, the address is checked, and the
 * connection goes to that same address.
 */
export async function startPublicProxy(options: PublicProxyOptions = {}): Promise<PublicProxy> {
  const isAllowed = options.isAllowed ?? isPublicAddress;

  async function allowedAddress(host: string, port: number): Promise<string> {
    // IPv4 first: many machines have no IPv6 route.
    const found = await lookup(host, { all: true, order: "ipv4first" });
    const address = found.map((a) => a.address).find((a) => isAllowed(a, port));
    if (!address) throw new Error(`indirizzo non pubblico: ${host}`);
    return address;
  }

  // http:// URLs: the request arrives with the full URL and is forwarded.
  const server = createServer(async (request, response) => {
    // 502 and not 403: a robots.txt that can't be reached must stop the crawl, not allow it.
    const refuse = () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502, { "content-type": "text/plain" }).end();
    };
    try {
      const url = new URL(request.url ?? "");
      if (url.protocol !== "http:") return refuse();
      const port = Number(url.port || 80);
      const { "proxy-connection": _, "proxy-authorization": __, ...headers } = request.headers;
      const upstream = httpRequest(
        {
          host: await allowedAddress(hostOf(url), port),
          port,
          method: request.method,
          path: `${url.pathname}${url.search}`,
          headers: { ...headers, host: url.host },
        },
        (answer) => {
          response.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.on("error", refuse);
          answer.pipe(response);
        },
      );
      upstream.on("error", refuse);
      response.on("close", () => upstream.destroy());
      request.pipe(upstream);
    } catch {
      refuse();
    }
  });

  // https:// URLs: a tunnel, whose content the proxy doesn't see.
  const tunnels = new Set<Duplex>();
  server.on("connect", async (request, client: Duplex, head: Buffer) => {
    let upstream: Socket | undefined;
    const end = () => {
      tunnels.delete(client);
      client.destroy();
      upstream?.destroy();
    };
    tunnels.add(client);
    client.on("error", end).on("close", end);
    try {
      const target = new URL(`http://${request.url}`);
      // `URL` drops port 80, the default for http.
      const port = Number(target.port || 80);
      const address = await allowedAddress(hostOf(target), port);
      if (client.destroyed) return;
      const socket = connect(port, address);
      upstream = socket;
      const timer = setTimeout(end, CONNECT_TIMEOUT_MS);
      socket.on("error", end).on("close", () => {
        clearTimeout(timer);
        end();
      });
      socket.on("connect", () => {
        clearTimeout(timer);
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) socket.write(head);
        socket.pipe(client);
        client.pipe(socket);
      });
    } catch {
      client.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n");
    }
  });

  // Only from this computer.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      for (const client of tunnels) client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** The `fetch` options to go through the proxy; `NO_PROXY` must not open a way around it. */
export const viaProxy = (proxyUrl: string | undefined) =>
  proxyUrl ? { proxy: { url: proxyUrl, respectNoProxy: false } } : {};
