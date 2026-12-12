import type { ClientRequest, RequestOptions } from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { Duplex } from "node:stream";
import { configureCursorSdk } from "@cursor/sdk";
import { HttpsProxyAgent } from "https-proxy-agent";
import type { Logger } from "./logger.js";

type RequestAgent = {
  addRequest(request: ClientRequest, options: RequestOptions): void;
};

class CursorOnlyProxyAgent extends https.Agent {
  public constructor(
    private readonly proxyAgent: RequestAgent,
    private readonly directAgent: RequestAgent,
  ) {
    super();
  }

  public addRequest(request: ClientRequest, options: RequestOptions): void {
    const viaProxy = isCursorHost(options.hostname ?? options.host);
    (viaProxy ? this.proxyAgent : this.directAgent).addRequest(request, options);
  }
}

export function installCursorProxy(proxyUrl: string, logger: Logger): void {
  configureCursorSdk({ local: { useHttp1ForAgent: true } });
  const proxy = new URL(proxyUrl);
  installCursorTlsProxy(proxy, logger);
  if (https.globalAgent instanceof CursorOnlyProxyAgent) return;
  https.globalAgent = new CursorOnlyProxyAgent(
    new HttpsProxyAgent(proxyUrl) as unknown as RequestAgent,
    https.globalAgent as unknown as RequestAgent,
  );
}

function installCursorTlsProxy(proxy: URL, logger: Logger): void {
  const originalTlsConnect = tls.connect;
  tls.connect = ((...args: Parameters<typeof tls.connect>) => {
    const normalized = normalizeTlsArgs(args);
    const host = normalized.options.servername ?? normalized.options.host;
    if (!isCursorHost(host) || normalized.options.socket) return originalTlsConnect.apply(tls, args);
    return connectTlsThroughProxy(proxy, normalized.options, normalized.listener, originalTlsConnect, logger);
  }) as typeof tls.connect;
}

function connectTlsThroughProxy(
  proxy: URL,
  options: tls.ConnectionOptions,
  listener: (() => void) | undefined,
  originalTlsConnect: typeof tls.connect,
  logger: Logger,
): tls.TLSSocket {
  const host = String(options.servername ?? options.host);
  const port = Number(options.port || 443);
  const pending: Buffer[] = [];
  let tunnel: net.Socket | undefined;
  const transport = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      if (tunnel) tunnel.write(chunk, callback);
      else {
        pending.push(Buffer.from(chunk));
        callback();
      }
    },
  });
  const tlsSocket = originalTlsConnect({
    ...options,
    socket: transport,
    host,
    port,
    servername: host,
  });
  if (listener) tlsSocket.once("secureConnect", listener);
  const secure = proxy.protocol === "https:";
  const proxyHost = proxy.hostname.replace(/^\[(.*)\]$/, "$1");
  const proxyPort = Number(proxy.port || (secure ? 443 : 80));
  const proxySocket = secure
    ? originalTlsConnect({ host: proxyHost, port: proxyPort, servername: net.isIP(proxyHost) ? undefined : proxyHost })
    : net.connect(proxyPort, proxyHost);
  proxySocket.once(secure ? "secureConnect" : "connect", () => proxySocket.write(connectRequest(proxy, host, port)));
  tlsSocket.once("close", () => proxySocket.destroy());
  let header = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    header = Buffer.concat([header, chunk]);
    const end = header.indexOf("\r\n\r\n");
    if (end < 0) return;
    proxySocket.off("data", onData);
    const status = header.subarray(0, end).toString("latin1").split("\r\n")[0] ?? "";
    if (!/^HTTP\/1\.[01] 200\b/.test(status)) {
      const error = new Error(`Proxy CONNECT failed: ${status}`);
      logger.warn("Cursor proxy CONNECT failed", { host, port, status });
      proxySocket.destroy(error);
      tlsSocket.destroy(error);
      return;
    }
    tunnel = proxySocket;
    const rest = header.subarray(end + 4);
    if (rest.length > 0) transport.push(rest);
    for (const buffered of pending.splice(0)) proxySocket.write(buffered);
    proxySocket.on("data", (data) => transport.push(data));
    proxySocket.on("end", () => transport.push(null));
  };
  proxySocket.on("data", onData);
  proxySocket.on("error", (error) => tlsSocket.destroy(error));
  return tlsSocket;
}

function connectRequest(proxy: URL, host: string, port: number): string {
  const lines = [`CONNECT ${host}:${port} HTTP/1.1`, `Host: ${host}:${port}`];
  if (proxy.username) {
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    lines.push(`Proxy-Authorization: Basic ${Buffer.from(credentials).toString("base64")}`);
  }
  lines.push("", "");
  return lines.join("\r\n");
}

function normalizeTlsArgs(args: unknown[]): { options: tls.ConnectionOptions; listener?: () => void } {
  const listener = args.find((argument): argument is () => void => typeof argument === "function");
  if (typeof args[0] === "object" && args[0] !== null) return { options: args[0] as tls.ConnectionOptions, listener };
  const port = typeof args[0] === "number" ? args[0] : undefined;
  if (typeof args[1] === "string") {
    const options = typeof args[2] === "object" && args[2] !== null ? args[2] as tls.ConnectionOptions : {};
    return { options: { ...options, host: args[1], port: port ?? options.port }, listener };
  }
  const options = typeof args[1] === "object" && args[1] !== null ? args[1] as tls.ConnectionOptions : {};
  return { options: { ...options, port: port ?? options.port }, listener };
}

function isCursorHost(host: string | null | undefined): boolean {
  const hostname = String(host ?? "").replace(/:\d+$/, "").toLowerCase();
  return hostname === "cursor.com" || hostname.endsWith(".cursor.com")
    || hostname === "cursor.sh" || hostname.endsWith(".cursor.sh");
}
