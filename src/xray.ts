import { createServer } from "node:net";
import { delimiter } from "node:path";
import type { Node } from "./subscriptions";

const loopback = "127.0.0.1";
const routeTag = "routepick-node";
const tunnelTag = "routepick-tun";
const dnsTag = "routepick-dns";
const startTimeoutMs = 10_000;
const stopTimeoutMs = 5_000;

export interface XrayOptions {
  mode: "proxy" | "tunnel";
  binary: string;
  port?: number;
  signal?: AbortSignal;
  /** The physical network interface used by Xray's outbound connection. */
  interface?: string;
  /** Enable when running a Linux TUN on a machine with systemd-resolved. */
  manageSystemDns?: boolean;
  tunnelName?: string;
  dnsCommandDirectory?: string;
}

export interface XraySession {
  port: number;
  exited: Promise<number>;
  stop(): Promise<void>;
}

export function buildXrayConfig(node: Node, port: number, options: XrayOptions) {
  const outbound: Record<string, unknown> = { ...node.outbound, tag: routeTag };
  if (options.interface && options.interface !== "auto") {
    const streamSettings = (node.outbound.streamSettings ?? {}) as Record<string, unknown>;
    const sockopt = (streamSettings.sockopt ?? {}) as Record<string, unknown>;
    Object.assign(outbound, {
      streamSettings: { ...streamSettings, sockopt: { ...sockopt, interface: options.interface } },
    });
  }

  const inbounds: Record<string, unknown>[] = [
    {
      tag: "routepick-proxy",
      protocol: "socks",
      listen: loopback,
      port,
      settings: { auth: "noauth", udp: false },
    },
  ];
  const outbounds = [outbound];
  const routing = { domainStrategy: "AsIs", rules: [] as Record<string, unknown>[] };
  const log = { access: "none", loglevel: "warning" };
  if (options.mode === "proxy") return { log, inbounds, outbounds, routing };

  inbounds.push({
    tag: tunnelTag,
    protocol: "tun",
    settings: {
      ...(options.tunnelName ? { name: options.tunnelName } : {}),
      gateway: ["198.18.0.1/30", "fdfe:dcba:9876::1/126"],
      // More specific routes win over the physical defaults without deleting them.
      autoSystemRoutingTable: ["0.0.0.0/1", "128.0.0.0/1", "::/1", "8000::/1"],
      autoOutboundsInterface: options.interface ?? "auto",
      autoSystemDnsToGateway: options.manageSystemDns === true && process.platform === "linux",
    },
  });
  outbounds.push({ protocol: "dns", tag: dnsTag });
  routing.rules.push({
    type: "field",
    inboundTag: [tunnelTag],
    port: 53,
    outboundTag: dnsTag,
  });
  return {
    log,
    inbounds,
    outbounds,
    routing,
    dns: { servers: ["https://1.1.1.1/dns-query"] },
  };
}

async function allocatePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, loopback, () => {
      const address = server.address();
      server.close((error) => {
        if (error || address === null || typeof address === "string") {
          reject(new Error("Could not allocate a loopback port"));
          return;
        }
        resolve(address.port);
      });
    });
  });
}

async function readStartupLog(
  output: ReadableStream<Uint8Array>,
  ready: () => void,
  failed: (message: string) => void,
): Promise<void> {
  const reader = output.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
      pending = lines.pop()?.slice(-4096) ?? "";
      for (const line of lines) {
        if (/\[Warning\] core: Xray \S+ started\s*$/.test(line)) ready();
        if (/address already in use/i.test(line)) failed("Xray could not bind the loopback port");
        if (/unable to set the system DNS/i.test(line)) {
          failed("Xray could not configure tunnel DNS. On Linux, run bun run install:local to refresh the DNS permissions.");
        }
        if (/operation not permitted|permission denied/i.test(line)) {
          failed("Xray was denied permission to start");
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function startXray(node: Node, options: XrayOptions): Promise<XraySession> {
  options.signal?.throwIfAborted();
  if (options.mode === "tunnel" && process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("TUN mode is supported only on Linux and macOS");
  }
  const port = options.port ?? await allocatePort();
  const config = buildXrayConfig(node, port, options);
  options.signal?.throwIfAborted();
  let child: Bun.ReadableSubprocess;
  try {
    child = Bun.spawn([options.binary, "run", "-config", "stdin:", "-format", "json"], {
      stdin: new Blob([JSON.stringify(config)]),
      stdout: "pipe",
      stderr: "pipe",
      ...(options.manageSystemDns && options.dnsCommandDirectory ? {
        env: { ...process.env, PATH: `${options.dnsCommandDirectory}${delimiter}${process.env.PATH ?? ""}` },
      } : {}),
    });
  } catch {
    throw new Error("Cannot launch Xray. Check that the configured binary is installed and executable");
  }

  const ready = Promise.withResolvers<void>();
  const logs = Promise.allSettled([
    readStartupLog(child.stdout, ready.resolve, (message) => ready.reject(new Error(message))),
    readStartupLog(child.stderr, ready.resolve, (message) => ready.reject(new Error(message))),
  ]);
  let stopping: Promise<void> | undefined;
  function stop(): Promise<void> {
    stopping ??= (async () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const stopped = await Promise.race([
          child.exited.then(() => true),
          new Promise<false>((resolve) => {
            timeout = setTimeout(() => resolve(false), stopTimeoutMs);
          }),
        ]);
        if (!stopped) {
          child.kill("SIGKILL");
          await child.exited;
        }
      } finally {
        clearTimeout(timeout);
      }
    })();
    return stopping;
  }

  const onAbort = () => {
    ready.reject(new Error("Xray startup cancelled"));
    void stop().catch(() => {});
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  const exited = child.exited.finally(() => {
    options.signal?.removeEventListener("abort", onAbort);
  });

  const timeout = setTimeout(() => ready.reject(new Error("Xray startup timed out")), startTimeoutMs);
  try {
    await Promise.race([
      ready.promise,
      exited.then(async (code) => {
        await logs;
        throw new Error(`Xray exited during startup (code ${code})`);
      }),
    ]);
    options.signal?.throwIfAborted();
    return { port, exited, stop };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
