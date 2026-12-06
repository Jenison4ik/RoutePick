import { chmod, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { embeddedFile, usesBundledXray, xrayBinary } from "./embedded.ts";
import { installedTunnelBinary, tunnelInterface } from "./tunnel.ts";

async function setupTunnel(): Promise<void> {
  if (process.platform !== "linux") throw new Error("--with-tunnel is available on Linux.");
  const uid = process.getuid?.();
  if (!uid) throw new Error("Run installation as your regular user. RoutePick calls sudo for tunnel setup.");
  const sudo = Bun.which("sudo");
  if (!sudo) throw new Error("sudo is required for --with-tunnel.");
  const helper = embeddedFile("install-tunnel.sh");
  if (!helper) throw new Error("This build does not include the Linux tunnel setup script.");

  const directory = await mkdtemp(join(tmpdir(), "routepick-install-"));
  try {
    const script = join(directory, "install-tunnel.sh");
    await writeFile(script, await helper.text(), { mode: 0o600 });
    const binary = await xrayBinary("xray");
    console.log("Setting up Linux tunnel permissions. sudo may ask for your password once.");
    const child = Bun.spawn([sudo, "--", "/bin/sh", script, binary, installedTunnelBinary(uid), tunnelInterface(uid)], {
      stdin: "inherit", stdout: "inherit", stderr: "inherit",
    });
    if (await child.exited !== 0) throw new Error("Linux tunnel setup failed. See the system error above for the cause.");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function installRoutePick(binDir: string | undefined, withTunnel: boolean): Promise<void> {
  if (!usesBundledXray("xray")) throw new Error("Install from a release archive or run bun run install:local from source.");
  if (process.getuid?.() === 0) throw new Error("Run installation as your regular user.");
  if (withTunnel) await setupTunnel();

  const bin = resolve(binDir || process.env.ROUTEPICK_BIN_DIR || join(homedir(), ".local", "bin"));
  await mkdir(bin, { recursive: true });
  const staging = await mkdtemp(join(bin, ".routepick-"));
  const installed = join(bin, "routepick");
  try {
    const copy = join(staging, "routepick");
    await copyFile(process.execPath, copy);
    await chmod(copy, 0o755);
    await rename(copy, installed);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }

  console.log(`Installed ${installed}`);
  if (!(process.env.PATH || "").split(delimiter).includes(bin)) {
    console.log(`Add ${bin} to PATH or run ${installed} directly.`);
  }
  if (!Bun.which("curl")) console.log("Install curl before running the HTTPS checks.");
}
