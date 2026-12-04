import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { requireXray } from "./embedded.ts";

export const httpsUrl = z.string().trim().superRefine((value, context) => {
  const url = /^https:\/\//i.test(value) ? URL.parse(value) : null;
  if (!url) {
    context.addIssue({ code: "custom", message: "Enter a complete HTTPS link." });
  } else if (url.username || url.password) {
    context.addIssue({ code: "custom", message: "Use a link without a username or password." });
  }
});
export const name = z.string().trim().min(1).max(200).regex(/^[^\p{Cc}\p{Cf}]+$/u);
export const serviceSchema = z.object({
  name,
  url: httpsUrl,
  status: z.number().int().min(200).max(599).default(200),
  timeoutMs: z.number().int().min(100).max(60_000).default(5000),
  bodyIncludes: z.string().min(1).optional(),
});

const locationSchema = z.object({ subscription: name, name });
export const configSchema = z.object({
  subscriptions: z.array(z.object({
    name,
    url: httpsUrl,
    hwid: z.object({ enabled: z.boolean(), id: z.string().regex(/^[a-zA-Z0-9=-]{10,64}$/) }).optional(),
  })).default([]),
  services: z.array(serviceSchema).default([]),
  filter: z.object({
    countries: z.array(z.string().regex(/^[A-Z]{2}$/)).default([]),
    locations: z.array(locationSchema).default([]),
  }).prefault({}),
  mode: z.enum(["proxy", "tunnel"]).default("proxy"),
  proxyPort: z.number().int().min(1024).max(65535).default(1080),
  scanIntervalSeconds: z.number().int().min(10).max(86_400).default(120),
  concurrency: z.number().int().min(1).max(16).default(4),
  xray: z.string().min(1).default("xray"),
  uplinkInterface: z.string().regex(/^[a-zA-Z0-9_.-]+$/).optional(),
}).superRefine((config, context) => {
  for (const key of ["subscriptions", "services"] as const) {
    if (new Set(config[key].map((item) => item.name)).size !== config[key].length) {
      context.addIssue({ code: "custom", path: [key], message: "Names must be unique" });
    }
  }
});

export type Config = z.output<typeof configSchema>;
export type Mode = Config["mode"];

export function configPath(custom?: string): string {
  return resolve(custom || process.env.ROUTEPICK_CONFIG ||
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "routepick", "config.json"));
}

export async function readConfig(path: string, optional = false): Promise<Config> {
  const file = Bun.file(path);
  if (!await file.exists()) {
    if (optional) return configSchema.parse({});
    throw new Error("Configuration file missing. Run routepick in a terminal to create it.");
  }

  let raw: unknown;
  try {
    raw = await file.json();
  } catch {
    throw new Error("Could not read the configuration as JSON.");
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join(".") || "config");
    throw new Error(`Invalid configuration fields: ${[...new Set(fields)].join(", ")}.`);
  }
  return parsed.data;
}

export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export function requireReady(config: Config): void {
  if (!config.subscriptions.length || !config.services.length) {
    throw new Error("Configure at least one subscription and one HTTPS service.");
  }
  requireXray(config.xray);
  if (!Bun.which("curl")) throw new Error("curl is required for HTTPS checks.");
}
