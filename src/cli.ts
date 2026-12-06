#!/usr/bin/env bun
import { createCLI, defineCommand, option } from "@bunli/core";
import { z } from "zod";
import { configPath, readConfig, requireReady } from "./config.ts";
import { printEmbeddedLicense } from "./embedded.ts";
import { installRoutePick } from "./install.ts";
import { checkUplink, runRoute, showStatus } from "./runner.ts";
import { createScanner, printScan } from "./scan.ts";
import { setup } from "./setup.ts";
import pkg from "../package.json";

const configFlag = option(z.string().optional(), { description: "Path to RoutePick JSON configuration" });
const cli = await createCLI({ name: "routepick", version: pkg.version });
const shutdown = new AbortController();
const interrupt = () => shutdown.abort();
const interactive = process.stdin.isTTY && process.stdout.isTTY;

cli.command(defineCommand({
  name: "licenses",
  description: "Show the bundled Xray-core license and source",
  handler: printEmbeddedLicense,
}));

cli.command(defineCommand({
  name: "install",
  description: "Install this RoutePick binary for the current user",
  options: {
    "bin-dir": option(z.string().optional(), { description: "Installation directory (default: ~/.local/bin)" }),
    "with-tunnel": option(z.boolean().default(false), { argumentKind: "flag", description: "Set up Linux tunnel permissions with sudo" }),
  },
  async handler({ flags }) {
    await installRoutePick(flags["bin-dir"], flags["with-tunnel"]);
  },
}));

cli.command(defineCommand({
  name: "configure",
  description: "Open the terminal setup and route checks",
  options: { config: configFlag },
  async handler({ flags, signal }) {
    if (!interactive) throw new Error("Configure requires an interactive terminal.");
    await setup(configPath(flags.config), AbortSignal.any([signal, shutdown.signal]));
  },
}));

cli.command(defineCommand({
  name: "check",
  description: "Check filtered nodes once and rank successful routes",
  options: { config: configFlag },
  async handler({ flags, signal }) {
    const path = configPath(flags.config);
    const config = await readConfig(path);
    requireReady(config);
    const report = await createScanner().scan(config, AbortSignal.any([signal, shutdown.signal]), await checkUplink(config, path));
    printScan(report);
    if (!report.selected) process.exitCode = 2;
  },
}));

cli.command(defineCommand({
  name: "run",
  description: "Periodically check and activate the fastest passing route",
  options: {
    config: configFlag,
    mode: option(z.enum(["proxy", "tunnel"]).optional(), { description: "Connection mode" }),
  },
  async handler({ flags, signal }) {
    const path = configPath(flags.config);
    const config = await readConfig(path);
    await runRoute(config, path, flags.mode ?? config.mode, AbortSignal.any([signal, shutdown.signal]));
  },
}));

cli.command(defineCommand({
  name: "status",
  description: "Show the runner status for a configuration",
  options: { config: configFlag },
  async handler({ flags }) {
    await showStatus(configPath(flags.config));
  },
}));

process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  const args = Bun.argv.slice(2);
  await cli.run(args.length ? args : [interactive ? "configure" : "--help"]);
} catch (error) {
  if (!shutdown.signal.aborted) {
    console.error(error instanceof Error ? error.message : "RoutePick failed.");
    process.exitCode = 1;
  }
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
