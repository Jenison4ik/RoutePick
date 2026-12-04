import type { Config } from "./config.ts";
import { xrayBinary } from "./embedded.ts";
import { bestNode, checkNodes } from "./probe.ts";
import type { NodeResult } from "./probe.ts";
import { filterNodes, loadSubscription, SubscriptionImportError } from "./subscriptions.ts";
import type { Node } from "./subscriptions.ts";

export type ScanReport = {
  warnings: string[];
  imported: number;
  matched: number;
  results: NodeResult[];
  best: NodeResult | undefined;
  selected: Node | undefined;
};

export function createScanner(resolveEndpoint?: (node: Node) => Promise<Node>) {
  const cache = new Map<string, Awaited<ReturnType<typeof loadSubscription>>>();

  async function inventory(config: Config, signal: AbortSignal) {
    const nodes: Node[] = [];
    const warnings: string[] = [];
    const sources = config.subscriptions.map((source) => ({ source, key: JSON.stringify(source) }));
    const currentKeys = new Set(sources.map(({ key }) => key));
    for (const key of cache.keys()) {
      if (!currentKeys.has(key)) cache.delete(key);
    }

    const subscriptions = await Promise.allSettled(sources.map(({ source }) => loadSubscription(source, signal)));
    signal.throwIfAborted();

    for (const [index, result] of subscriptions.entries()) {
      const { source, key } = sources[index]!;
      if (result.status === "fulfilled" && result.value.nodes.length) cache.set(key, result.value);
      if (result.status === "rejected") {
        const error = result.reason;
        if (error instanceof SubscriptionImportError && error.reason !== "download") {
          cache.delete(key);
          warnings.push(`${source.name}: ${error.message}`);
        } else {
          warnings.push(`${source.name}: download failed${cache.has(key) ? "; using last successful import" : ""}.`);
        }
      }
      const snapshot = cache.get(key);
      if (result.status === "fulfilled" && !result.value.nodes.length) {
        warnings.push(`${source.name}: response contains no supported nodes${snapshot ? "; using last successful import" : ""}.`);
      }
      if (!snapshot) continue;
      nodes.push(...snapshot.nodes);
      if (snapshot.unsupported) warnings.push(`${source.name}: skipped ${snapshot.unsupported} unsupported entries.`);
    }

    return { nodes, warnings };
  }

  async function scan(config: Config, signal: AbortSignal, uplink?: string): Promise<ScanReport> {
    const { nodes, warnings } = await inventory(config, signal);
    let candidates = filterNodes(nodes, config.filter);
    const matched = candidates.length;
    if (resolveEndpoint) {
      const prepared = await Promise.allSettled(candidates.map(resolveEndpoint));
      signal.throwIfAborted();
      const failed = prepared.filter((item) => item.status === "rejected").length;
      if (failed) warnings.push(`Could not resolve the VPN endpoint for ${failed} candidate(s).`);
      candidates = prepared.flatMap((item) => item.status === "fulfilled" ? [item.value] : []);
    }
    const results = candidates.length ? await checkNodes(candidates, config.services, {
      binary: await xrayBinary(config.xray), concurrency: config.concurrency, signal, interface: uplink,
    }) : [];
    const best = bestNode(results);
    return {
      warnings,
      imported: nodes.length,
      matched,
      results,
      best,
      selected: candidates.find((candidate) => candidate.id === best?.node.id),
    };
  }

  return { inventory, scan };
}

export function noResultsMessage(report: ScanReport): string {
  if (!report.imported) return "No supported nodes were imported.";
  if (!report.matched) return `No candidates match the filters (${report.imported} imported).`;
  return "Could not prepare any matching candidate for checks.";
}

export function printScan(report: ScanReport): void {
  for (const warning of report.warnings) console.error(warning);
  if (!report.results.length) console.log(noResultsMessage(report));
  for (const result of report.results) console.log(formatResult(result));
  if (report.best) console.log(`Best: ${report.best.node.name} · ${report.best.node.subscription}`);
  else console.log("No eligible route.");
}

export function formatResult(result: NodeResult): string {
  const score = result.scoreMs == null ? "ineligible" : `${Math.round(result.scoreMs)} ms`;
  const lines = [`${result.node.name} · ${result.node.subscription} · ${score}`];
  if (result.error) lines.push(`  ${result.error}`);
  for (const service of result.services) {
    const successful = service.attempts.filter((attempt) => attempt.ok).length;
    const latency = service.medianMs == null ? "" : ` · ${Math.round(service.medianMs)} ms`;
    lines.push(`  ${service.name}: ${successful}/${service.attempts.length}${latency}`);
    const failures = new Set(service.attempts.flatMap((attempt) => attempt.ok ? [] : [attempt.error]));
    for (const failure of failures) lines.push(`    ${failure}`);
  }
  return lines.join("\n");
}
