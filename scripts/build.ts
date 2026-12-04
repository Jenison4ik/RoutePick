import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const version = "26.11.9";
const release = `https://github.com/XTLS/Xray-core/releases/tag/v${version}`;
const assets = {
  "darwin-arm64": ["Xray-macos-arm64-v8a.zip", "233f0c66681cd0726f81a6b2b6ed6a5710869e312047b522e46ed53035bebd26"],
  "darwin-x64": ["Xray-macos-64.zip", "488963e676e06f5e48547f9dd38116aaca8de4234959b4272ae8f284e658dfd0"],
  "linux-arm64": ["Xray-linux-arm64-v8a.zip", "64ed6858982a7f5eb85d88b811089063bd4f17561f4c8f44e0f1dc8e6f6430be"],
  "linux-x64": ["Xray-linux-64.zip", "b651f7e1d9966ee2c1b1ee1bf8b52c72771824d3065dce96bbc8bcc19ed95f82"],
} as const;

const target = `${process.platform}-${process.arch}`;
if (!(target in assets)) throw new Error(`Unsupported build platform: ${target}`);
const [archive, checksum] = assets[target as keyof typeof assets];
const unzip = Bun.which("unzip");
if (!unzip) throw new Error("unzip is required to build RoutePick.");

const project = resolve(import.meta.dir, "..");
const output = join(project, "dist");
await mkdir(output, { recursive: true });
const staging = await mkdtemp(join(output, ".build-"));

try {
  const zip = join(staging, archive);
  const url = `https://github.com/XTLS/Xray-core/releases/download/v${version}/${archive}`;
  console.log(`Downloading Xray-core ${version} for ${target}…`);
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Xray download failed (HTTP ${response.status}).`);
  const bytes = await response.arrayBuffer();
  const actual = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  if (actual !== checksum) throw new Error("Xray archive failed SHA-256 verification.");
  await writeFile(zip, new Uint8Array(bytes), { mode: 0o600 });

  const extract = async (entry: string, destination: string) => {
    const child = Bun.spawn([unzip, "-p", zip, entry], { stdout: Bun.file(destination), stderr: "inherit" });
    if (await child.exited !== 0) throw new Error(`Could not extract ${entry} from the Xray archive.`);
  };
  await extract("xray", join(staging, "routepick-xray.bin"));
  const license = join(staging, "routepick-xray-license.txt");
  await extract("LICENSE", license);
  const upstreamLicense = await Bun.file(license).text();
  await Bun.write(license, `Xray-core ${version}\nRelease and corresponding source: ${release}\n\n${upstreamLicense}`);

  const entry = join(staging, "entry.ts");
  await Bun.write(entry, `
    import "./routepick-xray.bin" with { type: "file" };
    import "./routepick-xray-license.txt" with { type: "file" };
    import ${JSON.stringify(join(project, "src", "cli.ts"))};
  `);
  const executable = join(staging, "routepick");
  const result = await Bun.build({
    entrypoints: [entry],
    compile: { outfile: executable, autoloadDotenv: false },
    naming: { asset: "[name].[ext]" },
  });
  if (!result.success) throw new AggregateError(result.logs, "RoutePick compilation failed.");

  const built = join(output, "routepick");
  await rename(executable, built);
  console.log(`Built ${built}`);
  if (Bun.argv.includes("--install")) {
    const paths = (process.env.PATH || "").split(delimiter);
    const bunBin = join(process.env.BUN_INSTALL || join(homedir(), ".bun"), "bin");
    const bin = resolve(process.env.ROUTEPICK_BIN_DIR || (paths.includes(bunBin) ? bunBin : join(homedir(), ".local", "bin")));
    await mkdir(bin, { recursive: true });
    const installDir = await mkdtemp(join(bin, ".routepick-"));
    try {
      const copy = join(installDir, "routepick");
      await Bun.write(copy, Bun.file(built));
      await chmod(copy, 0o755);
      const installed = join(bin, "routepick");
      await rename(copy, installed);
      console.log(`Installed ${installed}`);
      if (!paths.includes(bin)) console.log(`Add ${bin} to PATH or run ${installed} directly.`);
    } finally {
      await rm(installDir, { recursive: true, force: true });
    }
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}
