import type { Node } from "./subscriptions";
import { startXray, type XraySession } from "./xray";

export interface Service {
  name: string;
  url: string;
  status: number;
  timeoutMs: number;
  bodyIncludes?: string;
}

type ProbeStage = "proxy" | "tls" | "timeout" | "response" | "request";

type Attempt =
  | { ok: true; status: number; ttfbMs: number }
  | { ok: false; stage: ProbeStage; error: string; status?: number; code?: number };

export interface ServiceResult {
  name: string;
  passed: boolean;
  medianMs: number | null;
  attempts: Attempt[];
}

export interface NodeResult {
  node: Pick<Node, "id" | "name" | "subscription" | "country">;
  services: ServiceResult[];
  scoreMs: number | null;
  error?: string;
}

interface CheckOptions {
  binary: string;
  concurrency: number;
  interface?: string;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  onResult?: (result: NodeResult) => void;
}

const maximumBodyBytes = 1024 * 1024;
const maximumOutputBytes = maximumBodyBytes + 64;

function curlFailure(code: number): Attempt {
  switch (code) {
    case 5:
    case 7:
    case 97:
      return { ok: false, stage: "proxy", error: "Could not connect through the node", code };
    case 28:
      return { ok: false, stage: "timeout", error: "HTTPS request timed out", code };
    case 35:
    case 51:
    case 58:
    case 59:
    case 60:
    case 77:
    case 83:
    case 90:
    case 91:
      return { ok: false, stage: "tls", error: "TLS negotiation or certificate verification failed", code };
    case 63:
      return { ok: false, stage: "response", error: "Response body exceeded 1 MiB", code };
    case 8:
    case 16:
    case 18:
    case 52:
    case 56:
    case 92:
      return { ok: false, stage: "response", error: "HTTP response could not be completed", code };
    default:
      return { ok: false, stage: "request", error: "HTTPS request failed", code };
  }
}

async function checkAttempt(
  curl: string,
  port: number,
  service: Service,
  signal?: AbortSignal,
): Promise<Attempt> {
  signal?.throwIfAborted();
  const child = Bun.spawn([
    curl,
    "--disable",
    "--silent",
    "--globoff",
    "--proto", "=https",
    "--proxy", `socks5h://127.0.0.1:${port}`,
    "--noproxy", "",
    "--max-time", (service.timeoutMs / 1000).toFixed(3),
    "--max-filesize", String(maximumBodyBytes),
    "--write-out", "\n%{http_code}\t%{time_starttransfer}",
    "--url", service.url,
  ], {
    env: {},
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const abort = () => child.kill();
  signal?.addEventListener("abort", abort, { once: true });

  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of child.stdout) {
      size += chunk.length;
      if (size > maximumOutputBytes) {
        child.kill();
        await child.exited;
        signal?.throwIfAborted();
        return { ok: false, stage: "response", error: "Response body exceeded 1 MiB" };
      }
      chunks.push(chunk);
    }

    const code = await child.exited;
    signal?.throwIfAborted();
    if (code !== 0) return curlFailure(code);

    const output = Buffer.concat(chunks, size);
    const separator = output.lastIndexOf(10);
    const metrics = /^(\d{3})\t(\d+(?:\.\d+)?)$/.exec(
      output.subarray(separator + 1).toString("ascii"),
    );
    if (separator < 0 || !metrics) {
      return { ok: false, stage: "request", error: "curl did not report HTTP status and timing" };
    }
    if (separator > maximumBodyBytes) {
      return { ok: false, stage: "response", error: "Response body exceeded 1 MiB" };
    }

    const status = Number(metrics[1]);
    if (status !== service.status) {
      return { ok: false, stage: "response", error: `Expected HTTP ${service.status}, got ${status}`, status };
    }
    if (service.bodyIncludes && !output.subarray(0, separator).includes(service.bodyIncludes)) {
      return { ok: false, stage: "response", error: "Response body did not match the configured text", status };
    }
    return { ok: true, status, ttfbMs: Number(metrics[2]) * 1000 };
  } finally {
    signal?.removeEventListener("abort", abort);
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}

async function checkService(
  curl: string,
  port: number,
  service: Service,
  signal?: AbortSignal,
  onAttempt?: (attempt: Attempt, number: number) => void,
): Promise<ServiceResult> {
  const attempts: Attempt[] = [];
  for (let number = 1; number <= 3; number++) {
    const attempt = await checkAttempt(curl, port, service, signal);
    attempts.push(attempt);
    onAttempt?.(attempt, number);
  }

  const times = attempts.flatMap((attempt) => attempt.ok ? [attempt.ttfbMs] : []);
  times.sort((left, right) => left - right);
  const medianMs = times.length === 2 ? (times[0]! + times[1]!) / 2 : times[1] ?? null;
  return { name: service.name, passed: medianMs !== null, medianMs, attempts };
}

async function checkNode(
  curl: string,
  candidate: Node,
  services: readonly Service[],
  options: CheckOptions,
): Promise<NodeResult> {
  const { id, name, subscription, country } = candidate;
  const node = { id, name, subscription, country };
  const label = `${name} · ${subscription}`;
  const results: ServiceResult[] = [];
  let session: XraySession | undefined;
  try {
    options.onProgress?.(`${label} · Starting Xray…`);
    session = await startXray(candidate, {
      mode: "proxy",
      binary: options.binary,
      interface: options.interface,
      signal: options.signal,
    });
    for (const service of services) {
      const target = `${label} · ${service.name}`;
      options.onProgress?.(`${target} · Checking 3 HTTPS requests (${service.timeoutMs} ms timeout each)…`);
      results.push(await checkService(curl, session.port, service, options.signal, options.onProgress && ((attempt, number) => {
        const outcome = attempt.ok ? `HTTP ${attempt.status} · ${Math.round(attempt.ttfbMs)} ms to first byte` : attempt.error;
        options.onProgress?.(`${target} · Attempt ${number}/3 · ${outcome}`);
      })));
    }

    const scoreMs = results.every((result) => result.passed)
      ? results.reduce((sum, result) => sum + result.medianMs!, 0) / results.length
      : null;
    return { node, services: results, scoreMs };
  } catch (error) {
    options.signal?.throwIfAborted();
    const message = session ? "Could not complete the node checks" : "Could not start Xray for this node";
    const detail = !session && error instanceof Error ? ` · ${error.message}` : "";
    options.onProgress?.(`${label} · ${message}${detail}`);
    return {
      node,
      services: results,
      scoreMs: null,
      error: message,
    };
  } finally {
    await session?.stop();
  }
}

export async function checkNodes(
  nodes: readonly Node[],
  services: readonly Service[],
  options: CheckOptions,
): Promise<NodeResult[]> {
  if (services.length === 0) throw new Error("Configure at least one HTTPS service");
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error("Check concurrency must be a positive integer");
  }
  const curl = Bun.which("curl");
  if (!curl) throw new Error("curl is required for HTTPS checks");

  const results: NodeResult[] = new Array(nodes.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(options.concurrency, nodes.length) }, async () => {
    while (next < nodes.length) {
      options.signal?.throwIfAborted();
      const index = next++;
      const result = await checkNode(curl, nodes[index]!, services, options);
      results[index] = result;
      options.onResult?.(result);
    }
  });
  const settled = await Promise.allSettled(workers);
  for (const worker of settled) {
    if (worker.status === "rejected") throw worker.reason;
  }
  return results;
}

export function bestNode(results: readonly NodeResult[]): NodeResult | undefined {
  let best: NodeResult | undefined;
  for (const result of results) {
    if (result.scoreMs !== null && (best?.scoreMs == null || result.scoreMs < best.scoreMs)) {
      best = result;
    }
  }
  return best;
}
