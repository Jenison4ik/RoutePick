import { accessSync, constants, existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { createEndpointResolver } from "./bootstrap.ts";
import { requireReady, writePrivateJson } from "./config.ts";
import type { Config, Mode } from "./config.ts";
import { managedTunnelXray, usesBundledXray, xrayBinary } from "./embedded.ts";
import { createScanner, printScanSummary } from "./scan.ts";
import { tunnelInterface } from "./tunnel.ts";
import { startXray } from "./xray.ts";
import type { XraySession } from "./xray.ts";

type Status = {
  pid: number;
  mode: Mode;
  proxyPort?: number;
  uplinkInterface?: string;
  checkedAt: string | null;
  active: { name: string; subscription: string } | null;
  services: { name: string; passed: boolean; medianMs: number | null }[];
  state: "scanning" | "active" | "unavailable";
};

async function defaultInterface(): Promise<string> {
  const cmd = process.platform === "darwin" ? ["/sbin/route", "-n", "get", "default"] :
    ["ip", "-o", "route", "show", "default"];
  if (!Bun.which(cmd[0]!)) throw new Error("Specify uplinkInterface for tunnel mode.");
  const output = Bun.spawnSync(cmd, { stderr: "ignore" }).stdout.toString();
  const matches = process.platform === "darwin" ? [...output.matchAll(/interface:\s+([\w.-]+)/g)] :
    [...output.matchAll(/\bdev\s+([\w.-]+)/g)];
  const interfaces = [...new Set(matches.map((match) => match[1]!))];
  if (interfaces.length !== 1 || /^(utun|tun|tap|wg|tailscale|ppp)/i.test(interfaces[0]!)) {
    throw new Error("Could not identify a physical uplink. Specify uplinkInterface for tunnel mode.");
  }
  return interfaces[0]!;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

async function readStatus(path: string): Promise<Status | undefined> {
  const file = Bun.file(`${path}.run/status.json`);
  try {
    const status: Status = await file.json();
    if (!Number.isSafeInteger(status.pid) || status.pid < 1) return;
    process.kill(status.pid, 0);
    return status;
  } catch {
    return;
  }
}

export async function showStatus(path: string): Promise<void> {
  const status = await readStatus(path);
  console.log(status ? JSON.stringify(status, null, 2) : "RoutePick is not running for this configuration.");
}

export async function checkUplink(config: Config, path: string): Promise<string | undefined> {
  const running = await readStatus(path);
  return running?.mode === "tunnel" ? running.uplinkInterface : config.uplinkInterface;
}

export async function runRoute(config: Config, path: string, mode: Mode, signal: AbortSignal): Promise<void> {
  requireReady(config);
  if (mode === "tunnel" && !["darwin", "linux"].includes(process.platform)) {
    throw new Error("Tunnel mode supports Linux and macOS.");
  }
  const managed = mode === "tunnel" ? managedTunnelXray(config.xray) : undefined;
  if (mode === "tunnel" && process.platform === "linux") {
    if (!existsSync("/dev/net/tun")) {
      throw new Error("Tunnel mode requires /dev/net/tun. Enable TUN on the host or use routepick run --mode proxy.");
    }
    if (usesBundledXray(config.xray) && process.getuid?.() !== 0 && !managed) {
      throw new Error("Linux tunnel permissions are missing. Run bun run install:local from the RoutePick project to set them up.");
    }
    if (managed) {
      try {
        accessSync("/dev/net/tun", constants.R_OK | constants.W_OK);
      } catch {
        throw new Error("This account cannot open /dev/net/tun. Check the host's TUN device permissions.");
      }
    }
  }
  const uplink = mode === "tunnel" ? config.uplinkInterface || await defaultInterface() : config.uplinkInterface;
  const dnsCommandDirectory = managed ? dirname(managed) : undefined;
  const resolvedRunning = mode === "tunnel" && process.platform === "linux" &&
    existsSync("/run/systemd/resolve/io.systemd.Resolve");
  const resolvectl = dnsCommandDirectory ? Bun.which(`${dnsCommandDirectory}/resolvectl`) : Bun.which("resolvectl");
  if (managed && resolvedRunning && !resolvectl) {
    throw new Error("Linux tunnel DNS permissions are missing. Run bun run install:local to set them up.");
  }
  const manageSystemDns = resolvedRunning && Boolean(resolvectl);
  const lock = `${path}.run`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("This configuration already has a runner or a stale .run directory.");
    }
    throw new Error("Could not create runtime directory.");
  }

  let session: XraySession | undefined;
  let activeId: string | undefined;
  const status: Status = {
    pid: process.pid, mode, checkedAt: null, active: null, services: [], state: "scanning",
    ...(mode === "proxy" ? { proxyPort: config.proxyPort } : {}),
    ...(uplink ? { uplinkInterface: uplink } : {}),
  };
  const publish = () => writePrivateJson(`${lock}/status.json`, status);
  let lastLogAt = 0;
  const log = (message: string, write = console.log) => {
    lastLogAt = Date.now();
    write(`[${new Date(lastLogAt).toISOString()}] ${message}`);
  };
  const scanner = createScanner(mode === "tunnel" ? createEndpointResolver() : undefined, log);

  try {
    await publish();
    while (!signal.aborted) {
      const startedAt = Date.now();
      log(`Starting ${mode} route scan…`);
      const heartbeat = setInterval(() => {
        if (!signal.aborted && Date.now() - lastLogAt >= 15_000) {
          log(`Scan still running (${Math.floor((Date.now() - startedAt) / 1000)} s elapsed).`);
        }
      }, 15_000);
      const report = await scanner.scan(config, signal, uplink).finally(() => clearInterval(heartbeat));
      printScanSummary(report, log);
      status.checkedAt = new Date().toISOString();
      const selected = report.selected;

      if (selected?.id !== activeId || !session) {
        if (!selected && session) log("Stopping the active route because no node passed the checks.");
        await session?.stop();
        session = undefined;
        activeId = undefined;
        status.active = null;
        if (selected) {
          try {
            log(`Activating ${selected.name} · ${selected.subscription}…`);
            session = await startXray(selected, {
              mode, binary: managed ?? await xrayBinary(config.xray), signal, interface: uplink, manageSystemDns,
              ...(managed ? { tunnelName: tunnelInterface(process.getuid!()), dnsCommandDirectory } : {}),
              ...(mode === "proxy" ? { port: config.proxyPort } : {}),
            });
            activeId = selected.id;
            status.active = { name: selected.name, subscription: selected.subscription };
            log(mode === "proxy" ? `Active proxy: 127.0.0.1:${session.port}` : "Active system tunnel.");
          } catch (error) {
            signal.throwIfAborted();
            log(error instanceof Error ? error.message : "Could not activate the selected route.", console.error);
          }
        }
      }

      status.state = session ? "active" : "unavailable";
      status.services = session && report.best
        ? report.best.services.map(({ name, passed, medianMs }) => ({ name, passed, medianMs }))
        : [];
      await publish();
      const interval = new AbortController();
      const waitSignal = AbortSignal.any([signal, interval.signal]);
      if (!signal.aborted) log(`Next scan in ${config.scanIntervalSeconds} s.`);
      const delay = pause(config.scanIntervalSeconds * 1000, waitSignal).then(() => "interval" as const);
      const event = session ? await Promise.race([delay, session.exited.then(() => "exit" as const)]) : await delay;
      interval.abort();
      if (event === "exit" && !signal.aborted) {
        log(`Xray stopped. Retrying in ${config.scanIntervalSeconds} s.`, console.error);
        await session?.stop();
        session = undefined;
        activeId = undefined;
        status.active = null;
        status.services = [];
        status.state = "unavailable";
        await publish();
        await pause(config.scanIntervalSeconds * 1000, signal);
      }
    }
  } finally {
    try {
      await session?.stop();
    } finally {
      await rm(lock, { recursive: true, force: true });
    }
  }
}
