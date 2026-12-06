import type { Config } from "./config.ts";
import { managedTunnelXray, xrayBinary } from "./embedded.ts";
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

export function createScanner(resolveEndpoint?: (node: Node) => Promise<Node>, onProgress?: (message: string) => void) {
  const cache = new Map<string, Awaited<ReturnType<typeof loadSubscription>>>();

  async function inventory(config: Config, signal: AbortSignal) {
    const sources = config.subscriptions.map((source) => ({ source, key: JSON.stringify(source) }));
    const currentKeys = new Set(sources.map(({ key }) => key));
    for (const key of cache.keys()) {
      if (!currentKeys.has(key)) cache.delete(key);
    }

    const subscriptions = await Promise.all(sources.map(async ({ source, key }) => {
      const warnings: string[] = [];
      const warn = (message: string) => {
        warnings.push(message);
        onProgress?.(message);
      };
      onProgress?.(`${source.name} · Downloading subscription…`);
      let downloaded: Awaited<ReturnType<typeof loadSubscription>> | undefined;
      try {
        downloaded = await loadSubscription(source, signal);
      } catch (error) {
        if (signal.aborted) return { nodes: [], warnings };
        if (error instanceof SubscriptionImportError && error.reason !== "download") {
          cache.delete(key);
          warn(`${source.name}: ${error.message}`);
        } else {
          warn(`${source.name}: download failed${cache.has(key) ? "; using last successful import" : ""}.`);
        }
      }
      if (signal.aborted) return { nodes: [], warnings };
      if (downloaded?.nodes.length) {
        cache.set(key, downloaded);
        onProgress?.(`${source.name} · Imported ${downloaded.nodes.length} node(s).`);
      }
      const snapshot = cache.get(key);
      if (downloaded && !downloaded.nodes.length) {
        warn(`${source.name}: response contains no supported nodes${snapshot ? "; using last successful import" : ""}.`);
      }
      if (snapshot?.unsupported) warn(`${source.name}: skipped ${snapshot.unsupported} unsupported entries.`);
      return { nodes: snapshot?.nodes ?? [], warnings };
    }));
    signal.throwIfAborted();

    return { nodes: subscriptions.flatMap(({ nodes }) => nodes), warnings: subscriptions.flatMap(({ warnings }) => warnings) };
  }

  async function scan(config: Config, signal: AbortSignal, uplink?: string): Promise<ScanReport> {
    const { nodes, warnings } = await inventory(config, signal);
    let candidates = filterNodes(nodes, config.filter);
    const matched = candidates.length;
    if (resolveEndpoint && matched) {
      onProgress?.(`Resolving VPN endpoints for ${matched} candidate(s)…`);
      const prepared = await Promise.allSettled(candidates.map(resolveEndpoint));
      signal.throwIfAborted();
      const failed = prepared.filter((item) => item.status === "rejected").length;
      if (failed) {
        const warning = `Could not resolve the VPN endpoint for ${failed} candidate(s).`;
        warnings.push(warning);
        onProgress?.(warning);
      }
      candidates = prepared.flatMap((item) => item.status === "fulfilled" ? [item.value] : []);
    }
    let results: NodeResult[] = [];
    if (candidates.length) {
      onProgress?.(`Checking ${candidates.length} candidate(s) against ${config.services.length} HTTPS resource(s), up to ${config.concurrency} in parallel…`);
      let completed = 0;
      results = await checkNodes(candidates, config.services, {
        binary: (uplink ? managedTunnelXray(config.xray) : undefined) ?? await xrayBinary(config.xray),
        concurrency: config.concurrency, signal, interface: uplink, onProgress,
        onResult: onProgress && ((result) => onProgress(`[${++completed}/${candidates.length}] ${formatNodeSummary(result)}`)),
      });
    }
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
  for (const result of report.results) console.log(formatResult(result));
  printScanSummary(report, console.log);
}

export function printScanSummary(report: ScanReport, log: (message: string) => void): void {
  if (!report.results.length) log(noResultsMessage(report));
  if (report.best) log(`Best: ${report.best.node.name} · ${report.best.node.subscription}`);
  else log("No eligible route.");
}

function formatNodeSummary(result: NodeResult): string {
  const score = result.scoreMs == null ? "ineligible" : `${Math.round(result.scoreMs)} ms`;
  return `${result.node.name} · ${result.node.subscription} · ${score}`;
}

export function formatResult(result: NodeResult): string {
  const lines = [formatNodeSummary(result)];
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
