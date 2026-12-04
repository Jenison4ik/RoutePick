import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import pkg from "../package.json";

export interface SubscriptionHwid {
  enabled: boolean;
  id: string;
}

export interface SubscriptionSource {
  name: string;
  url: string;
  hwid?: SubscriptionHwid;
}

export class SubscriptionImportError extends Error {
  constructor(
    message: string,
    readonly reason: "download" | "http-rejected" | "hwid-required" | "device-limit" = "download",
  ) {
    super(message);
  }
}

export interface RouteFilter {
  countries: string[];
  locations: { subscription: string; name: string }[];
}

export interface Node {
  id: string;
  name: string;
  subscription: string;
  country: string | null;
  outbound: Record<string, unknown>;
}

interface Subscription {
  nodes: Node[];
  unsupported: number;
}

const subscriptionLimit = 4 * 1024 * 1024;
const regionalIndicatorStart = 0x1f1e6;

function safeName(value: string) {
  return stripVTControlCharacters(value)
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .slice(0, 200)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trim();
}

function countryFromName(name: string) {
  const flags = new Set(name.match(/[\u{1f1e6}-\u{1f1ff}]{2}/gu));
  const [flag] = flags;
  if (!flag || flags.size !== 1) return null;
  return Array.from(flag, (character) =>
    String.fromCharCode(65 + character.codePointAt(0)! - regionalIndicatorStart),
  ).join("");
}

function decodeSubscription(body: string) {
  const text = body.replace(/^\uFEFF/u, "").trim();
  const encoded = text.replace(/\s/gu, "");
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/u.test(encoded)) return text;

  const bytes = Buffer.from(encoded, "base64");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
  } catch {
    throw new Error("Subscription contains invalid Base64 text");
  }
}

function transportSettings(params: URLSearchParams) {
  switch (params.get("type") || "tcp") {
    case "tcp":
    case "raw": {
      const headerType = params.get("headerType");
      if (headerType && headerType !== "none") {
        throw new Error("Unsupported RAW header");
      }
      return { network: "raw" };
    }
    case "xhttp":
    case "splithttp": {
      const extraValue = params.get("extra");
      const extra = extraValue ? JSON.parse(extraValue) as unknown : undefined;
      if (extraValue && (!extra || typeof extra !== "object" || Array.isArray(extra))) {
        throw new Error("Invalid XHTTP settings");
      }
      return {
        network: "xhttp",
        xhttpSettings: {
          host: params.get("host") || undefined,
          path: params.get("path") || undefined,
          mode: params.get("mode") || undefined,
          extra,
        },
      };
    }
    case "grpc":
      return {
        network: "grpc",
        grpcSettings: {
          serviceName: params.get("serviceName") ?? "",
          authority: params.get("authority") || undefined,
          multiMode: params.get("mode") === "multi",
        },
      };
    case "ws":
      return {
        network: "ws",
        wsSettings: {
          host: params.get("host") || undefined,
          path: params.get("path") || "/",
        },
      };
    default:
      throw new Error("Unsupported transport");
  }
}

function securitySettings(params: URLSearchParams, protocol: string) {
  const security = params.get("security") || (protocol === "trojan" ? "tls" : "none");
  const serverName = params.get("sni") || undefined;
  const fingerprint = params.get("fp") || undefined;

  switch (security) {
    case "none":
      return { security };
    case "tls":
      return {
        security,
        tlsSettings: {
          serverName,
          fingerprint,
          alpn: params.get("alpn")?.split(",").filter(Boolean),
        },
      };
    case "reality": {
      const password = params.get("pbk");
      if (!password) throw new Error("Missing REALITY public key");
      return {
        security,
        realitySettings: {
          serverName,
          fingerprint: fingerprint || "chrome",
          password,
          shortId: params.get("sid") ?? "",
          spiderX: params.get("spx") || undefined,
          mldsa65Verify: params.get("pqv") || undefined,
        },
      };
    }
    default:
      throw new Error("Unsupported transport security");
  }
}

function parseNode(source: string, line: string, index: number): Node {
  const uri = new URL(line);
  const protocol = uri.protocol.slice(0, -1);
  if (protocol !== "vless" && protocol !== "trojan") throw new Error("Unsupported protocol");
  if (!uri.hostname || !uri.username || uri.password) throw new Error("Invalid node address");

  const port = Number(uri.port || 443);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Invalid node port");

  const credential = decodeURIComponent(uri.username);
  const address = uri.hostname.replace(/^\[(.*)\]$/u, "$1");
  const name = safeName(decodeURIComponent(uri.hash.slice(1))) || `${protocol.toUpperCase()} ${index + 1}`;
  const transport = transportSettings(uri.searchParams);
  const security = securitySettings(uri.searchParams, protocol);
  if (security.security === "reality" && transport.network === "ws") {
    throw new Error("REALITY is not supported with WebSocket");
  }

  const settings = protocol === "vless"
    ? {
      vnext: [{
        address,
        port,
        users: [{
          id: credential,
          encryption: uri.searchParams.get("encryption") || "none",
          flow: uri.searchParams.get("flow") || undefined,
        }],
      }],
    }
    : { servers: [{ address, port, password: credential }] };

  const outbound = { protocol, settings, streamSettings: { ...transport, ...security } };
  const id = createHash("sha256").update(JSON.stringify([source, name, outbound])).digest("hex");
  return { id, name, subscription: source, country: countryFromName(name), outbound };
}

export function parseSubscription(source: SubscriptionSource, body: string): Subscription {
  const sourceName = safeName(source.name);
  const nodes = new Map<string, Node>();
  let unsupported = 0;
  const lines = decodeSubscription(body).split(/\r?\n/u);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    try {
      const node = parseNode(sourceName, line, index);
      nodes.set(node.id, node);
    } catch {
      unsupported += 1;
    }
  }
  return { nodes: [...nodes.values()], unsupported };
}

function subscriptionUrl(value: string, base?: URL) {
  const url = new URL(value, base);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Subscription URL must use HTTPS without embedded credentials");
  }
  return url;
}

async function downloadSubscription(address: string, signal?: AbortSignal, hwid?: SubscriptionHwid) {
  const timeout = AbortSignal.timeout(15_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

  try {
    let url = subscriptionUrl(address);
    const origin = url.origin;
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      const headers = new Headers({ "User-Agent": `RoutePick/${pkg.version}` });
      if (hwid?.enabled && url.origin === origin) {
        headers.set("X-HWID", hwid.id);
        headers.set("X-Device-OS", process.platform === "darwin" ? "macOS" : "Linux");
      }
      const response = await fetch(url, { signal: requestSignal, redirect: "manual", headers });
      const location = response.headers.get("location");
      if (location && [301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        url = subscriptionUrl(location, url);
        continue;
      }

      const flag = (name: string) => response.headers.get(name)?.trim().toLowerCase() === "true";
      if (flag("x-hwid-max-devices-reached") || flag("x-hwid-limit")) {
        await response.body?.cancel();
        throw new SubscriptionImportError("The subscription device limit has been reached.", "device-limit");
      }
      if (flag("x-hwid-not-supported")) {
        await response.body?.cancel();
        const message = !hwid?.enabled
          ? "This subscription requires HWID. Enable HWID for this subscription."
          : url.origin !== origin
            ? "The subscription redirected to another domain. Add the final HTTPS link to use HWID there."
            : "The provider did not accept the device identifier.";
        throw new SubscriptionImportError(message, "hwid-required");
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) {
          throw new SubscriptionImportError(`The provider rejected the subscription (HTTP ${response.status}).`, "http-rejected");
        }
        throw new Error("Invalid subscription response");
      }
      if (!response.body) {
        throw new Error("Invalid subscription response");
      }

      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > subscriptionLimit) throw new Error("Subscription exceeds size limit");
        chunks.push(chunk);
      }
      return { title: response.headers.get("profile-title"), body: Buffer.concat(chunks).toString("utf8") };
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (error instanceof SubscriptionImportError) throw error;
    throw new SubscriptionImportError("Could not load the subscription over HTTPS.");
  }
  throw new SubscriptionImportError("The subscription redirected too many times.");
}

export async function loadSubscription(source: SubscriptionSource, signal?: AbortSignal): Promise<Subscription> {
  const { body } = await downloadSubscription(source.url, signal, source.hwid);
  return parseSubscription(source, body);
}

export function inferSubscriptionName(address: string, title: string | null, taken: readonly string[]): string {
  const url = subscriptionUrl(address);
  let candidate = title?.trim() || "";
  if (/^base64:/i.test(candidate)) {
    try {
      candidate = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(candidate.slice(7), "base64"));
    } catch {
      candidate = "";
    }
  }
  candidate = safeName(candidate);
  // Some providers use the subscription URL or its token as the profile title.
  const urlParts = [...url.pathname.split("/"), ...url.searchParams.values(), url.hash.slice(1)]
    .map((part) => {
      try { return decodeURIComponent(part); } catch { return part; }
    })
    .filter((part) => part.length >= 5);
  const safeTitle = !/[:/\\@?#%=&]/u.test(candidate) && !urlParts.some((part) => candidate.includes(part));
  const base = safeTitle && candidate ? candidate : safeName(url.hostname);
  let label = base;
  for (let suffix = 2; taken.includes(label); suffix++) {
    const serial = ` · ${suffix}`;
    label = `${safeName(base.slice(0, 200 - serial.length))}${serial}`;
  }
  return label;
}

export async function importSubscription(url: string, taken: readonly string[], signal: AbortSignal, hwid?: SubscriptionHwid) {
  const { title, body } = await downloadSubscription(url, signal, hwid);
  const source: SubscriptionSource = { name: inferSubscriptionName(url, title, taken), url, ...(hwid ? { hwid } : {}) };
  const { nodes, unsupported } = parseSubscription(source, body);
  if (!nodes.length) throw new SubscriptionImportError("No supported nodes found. Try a different subscription link.");
  return { source, count: nodes.length, unsupported };
}

export function filterNodes(nodes: Node[], filter: RouteFilter): Node[] {
  if (filter.countries.length === 0 && filter.locations.length === 0) return nodes;

  const countries = new Set(filter.countries.map((country) => country.toUpperCase()));
  const locations = new Set(filter.locations.map(locationKey));
  return nodes.filter((node) =>
    (node.country !== null && countries.has(node.country)) ||
    locations.has(locationKey(node)),
  );
}

export function locationKey({ subscription, name }: RouteFilter["locations"][number]): string {
  return JSON.stringify([subscription, name]);
}

export function filterChoices(nodes: readonly Node[], filter: RouteFilter) {
  const availableCountries = new Set(nodes.flatMap((node) => node.country ? [node.country] : []));
  const countries = [...new Set([...availableCountries, ...filter.countries])].sort().map((country) => ({
    label: availableCountries.has(country) ? country : `${country} · Not in current inventory`,
    value: country,
  }));

  const availableLocations = new Set(nodes.map(locationKey));
  const locations = new Map<string, RouteFilter["locations"][number]>();
  for (const { subscription, name } of [...nodes, ...filter.locations]) {
    const location = { subscription, name };
    locations.set(locationKey(location), location);
  }
  const locationOptions = [...locations]
    .sort(([, a], [, b]) => a.name.localeCompare(b.name) || a.subscription.localeCompare(b.subscription))
    .map(([value, location]) => ({
      value,
      label: `${location.name} · ${location.subscription}${availableLocations.has(value) ? "" : " · Not in current inventory"}`,
    }));

  return { countries, locations, locationOptions };
}
