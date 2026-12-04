import { rmSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const embeddedFile = (name: string) => Bun.embeddedFiles.find((file) => "name" in file && file.name === name);
const core = embeddedFile("routepick-xray.bin");
const license = embeddedFile("routepick-xray-license.txt");

let extraction: Promise<string> | undefined;

export function requireXray(configured: string): void {
  if (configured === "xray" && core) return;
  if (!Bun.which(configured)) {
    throw new Error("Xray-core executable not found. Use a bundled build or set xray in the configuration.");
  }
}

export async function xrayBinary(configured: string): Promise<string> {
  const asset = configured === "xray" ? core : undefined;
  if (!asset) {
    requireXray(configured);
    return configured;
  }

  extraction ??= (async () => {
    const directory = await mkdtemp(join(tmpdir(), "routepick-xray-"));
    // Bunli can exit directly on a command error.
    process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "xray");
    await writeFile(path, new Uint8Array(await asset.arrayBuffer()), { mode: 0o700, flag: "wx" });
    return path;
  })();
  return extraction;
}

export async function printEmbeddedLicense(): Promise<void> {
  console.log(license ? await license.text() : "This build uses an external Xray-core executable.");
}
