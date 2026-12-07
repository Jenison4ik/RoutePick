import { randomUUID } from "node:crypto";
import { PromptCancelledError } from "@bunli/runtime/prompt";
import { z } from "zod";
import { configSchema, httpsUrl, name, readConfig, requireReady, serviceSchema, writePrivateJson } from "./config.ts";
import type { Config } from "./config.ts";
import { createScanner, formatResult, noResultsMessage } from "./scan.ts";
import type { ScanReport } from "./scan.ts";
import { checkUplink, formatStatus } from "./runner.ts";
import { createSettingsRenderer, SettingsScreen } from "./settings-screen.ts";
import type { Notice } from "./settings-screen.ts";
import { subscriptionScreen } from "./subscription-screen.ts";
import { filterChoices, locationKey } from "./subscriptions.ts";
import type { SubscriptionSource } from "./subscriptions.ts";

const done = "__done__";

const starterService = serviceSchema.parse({
  name: "Example Domain",
  url: "https://example.com/",
  bodyIncludes: "Example Domain",
});
type SubscriptionPrompt = (taken: readonly string[], previous?: SubscriptionSource) => ReturnType<typeof subscriptionScreen>;

async function addSubscription(config: Config, ask: SubscriptionPrompt): Promise<Config> {
  const imported = await ask(config.subscriptions.map((source) => source.name));
  if (!imported) return config;
  return { ...config, subscriptions: [...config.subscriptions, imported.source] };
}

async function editSubscription(config: Config, screen: SettingsScreen, ask: SubscriptionPrompt): Promise<Config> {
  const index = await chooseEntry(screen, "Subscriptions", config.subscriptions);
  if (index === null) return config;
  const previous = config.subscriptions[index];
  if (!previous) return addSubscription(config, ask);

  const action = await screen.select(previous.name, [
    { label: "Rename", value: "rename" },
    { label: "Replace link", value: "replace" },
    { label: previous.hwid?.enabled ? "Disable HWID" : "Enable HWID", value: "hwid" },
    { label: "Remove", value: "remove" },
    { label: "Back", value: done },
  ]);
  const locate = (label: string) => config.filter.locations.map((location) =>
    location.subscription === previous.name ? { ...location, subscription: label } : location);

  if (action === "rename") {
    const label = await screen.text("Display name", { schema: name, default: previous.name });
    const subscriptions = config.subscriptions.slice();
    subscriptions[index] = { ...previous, name: label };
    return { ...config, subscriptions, filter: { ...config.filter, locations: locate(label) } };
  }
  if (action === "replace") {
    const taken = config.subscriptions.filter((_, position) => position !== index).map((source) => source.name);
    const imported = await ask(taken, previous);
    if (!imported) return config;
    const source = { ...imported.source, name: previous.name };
    const subscriptions = config.subscriptions.slice();
    subscriptions[index] = source;
    return { ...config, subscriptions };
  }
  if (action === "hwid") {
    const subscriptions = config.subscriptions.slice();
    subscriptions[index] = {
      ...previous,
      hwid: { id: previous.hwid?.id ?? randomUUID(), enabled: !previous.hwid?.enabled },
    };
    return { ...config, subscriptions };
  }
  if (action !== "remove" || !await screen.confirm("Remove this subscription and its location filters?")) {
    return config;
  }
  return {
    ...config,
    subscriptions: config.subscriptions.filter((_, position) => position !== index),
    filter: { ...config.filter, locations: config.filter.locations.filter((location) => location.subscription !== previous.name) },
  };
}

async function editService(config: Config, screen: SettingsScreen): Promise<Config> {
  const index = await chooseEntry(screen, "Service", config.services);
  if (index === null) return config;
  const previous = config.services[index];
  if (previous && await screen.confirm("Remove this service?")) {
    return { ...config, services: config.services.filter((_, position) => position !== index) };
  }
  const label = await screen.text("Service name", { schema: name, default: previous?.name });
  const url = await screen.text("Service HTTPS URL", { schema: httpsUrl, default: previous?.url });
  const status = await screen.text("Expected HTTP status", {
    schema: z.coerce.number().int().min(200).max(599),
    default: String(previous?.status ?? 200),
  });
  const timeoutMs = await screen.text("Timeout (ms)", {
    schema: z.coerce.number().int().min(100).max(60_000),
    default: String(previous?.timeoutMs ?? 5000),
  });
  const needsText = await screen.confirm("Require text in the response body?", Boolean(previous?.bodyIncludes));
  const bodyIncludes = needsText
    ? await screen.text("Required response text", { schema: z.string().min(1), default: previous?.bodyIncludes })
    : undefined;
  const services = config.services.slice();
  services[index] = serviceSchema.parse({ name: label, url, status, timeoutMs, bodyIncludes });
  return { ...config, services };
}

async function chooseEntry(screen: SettingsScreen, label: string, entries: { name: string }[]): Promise<number | null> {
  if (!entries.length) return 0;
  const choice = await screen.select(label, [
    ...entries.map((entry, index) => ({ label: entry.name, value: String(index) })),
    { label: "Add new", value: String(entries.length) },
    { label: "Back", value: done },
  ]);
  return choice === done ? null : Number(choice);
}

async function editFilters(
  config: Config, screen: SettingsScreen, scanner: ReturnType<typeof createScanner>,
): Promise<Config> {
  const { nodes, warnings } = await screen.activity("Countries and locations", "Loading subscription locations…",
    (signal) => scanner.inventory(config, signal));
  if (warnings.length) await screen.pager("Subscription warnings", warnings.join("\n"));
  const { countries, locations, locationOptions } = filterChoices(nodes, config.filter);
  if (!countries.length && !locationOptions.length) {
    throw new Error("Import a subscription with supported nodes before choosing filters.");
  }
  const allowedCountries = countries.length ? await screen.multiselect(
    "Countries (none = no country filter)", countries, config.filter.countries,
  ) : [];
  const allowedLocations = locationOptions.length ? await screen.multiselect(
    "Specific locations (allowed in addition to countries)", locationOptions, config.filter.locations.map(locationKey),
  ) : [];
  return { ...config, filter: { countries: allowedCountries, locations: allowedLocations.map((key) => locations.get(key)!) } };
}

async function editMode(config: Config, screen: SettingsScreen): Promise<Config> {
  const mode = await screen.select<Config["mode"]>("Connection mode", [
    { label: "Local SOCKS5 proxy", value: "proxy", detail: `127.0.0.1:${config.proxyPort}` },
    { label: "System tunnel", value: "tunnel" },
  ], config.mode);
  return mode === config.mode ? config : { ...config, mode };
}

async function showResults(screen: SettingsScreen, report: ScanReport) {
  const routes = report.results.toSorted((a, b) =>
    (a.scoreMs ?? Infinity) - (b.scoreMs ?? Infinity) || a.node.name.localeCompare(b.node.name));
  if (!routes.length) {
    await screen.pager("Route check", [noResultsMessage(report), ...report.warnings].join("\n"));
    return;
  }
  const options = routes.map((route, index) => {
    const time = route.scoreMs === null ? "Failed" : `${Math.round(route.scoreMs)} ms`;
    const best = route === report.best ? " · Best" : "";
    return { label: `${time} · ${route.node.name} · ${route.node.subscription}${best}`, value: String(index) };
  });
  options.push({ label: "Back to menu", value: done });
  const passed = routes.filter((route) => route.scoreMs !== null).length;
  let selected = "0";
  while (selected !== done) {
    selected = await screen.select(`Route check · ${passed}/${routes.length} passed`, options, selected);
    const route = routes[Number(selected)];
    if (route) {
      await screen.pager("HTTPS check details", [formatResult(route), ...report.warnings].join("\n\n"));
    }
  }
}

export async function setup(path: string, signal: AbortSignal): Promise<void> {
  const config = await readConfig(path, true);
  if (signal.aborted) return;
  const abort = new AbortController();
  const sessionSignal = AbortSignal.any([signal, abort.signal]);
  const renderer = await createSettingsRenderer();
  try {
    const screen = new SettingsScreen(renderer, sessionSignal);
    renderer.keyInput.on("keypress", (key) => {
      if (key.ctrl && key.name === "c") {
        key.preventDefault();
        abort.abort();
      }
    });
    const importScreen: SubscriptionPrompt = (taken, previous) =>
      subscriptionScreen(screen, renderer, taken, sessionSignal, previous);
    await configure(path, config, screen, importScreen, sessionSignal);
  } finally {
    renderer.destroy();
  }
}

async function configure(
  path: string, config: Config, screen: SettingsScreen, importScreen: SubscriptionPrompt, signal: AbortSignal,
): Promise<void> {
  let notice: Notice | undefined;
  let importSummary: string | undefined;
  const ask: SubscriptionPrompt = async (taken, previous) => {
    const imported = await importScreen(taken, previous);
    if (imported) {
      const { count, source, unsupported } = imported;
      importSummary = `Imported ${count} nodes · ${previous?.name ?? source.name}${unsupported ? ` · Skipped ${unsupported} unsupported entries` : ""}`;
    }
    return imported;
  };
  if (!await Bun.file(path).exists() && !signal.aborted) {
    const imported = await addSubscription(config, ask);
    if (imported !== config && !signal.aborted) {
      config = { ...imported, services: [starterService] };
      await writePrivateJson(path, configSchema.parse(config));
      notice = { text: `${importSummary} · Example Domain HTTPS check` };
    }
  }

  const scanner = createScanner();
  let selected = config.subscriptions.length ? "check" : "subscriptions";
  while (!signal.aborted) {
    const mode = config.mode === "proxy" ? `SOCKS5 · 127.0.0.1:${config.proxyPort}` : "System tunnel";
    const countries = config.filter.countries.join(", ");
    const locations = config.filter.locations.length;
    const filters = [countries, locations ? `${locations} ${locations === 1 ? "location" : "locations"}` : ""]
      .filter(Boolean).join(" · ") || "All locations";
    let action: string;
    try {
      action = await screen.select("Settings", [
        { group: "Configuration", label: "Subscriptions", value: "subscriptions",
          detail: `${config.subscriptions.length} configured` },
        { group: "Configuration", label: "Countries and locations", value: "filters", detail: filters },
        { group: "Configuration", label: "HTTPS services", value: "services",
          detail: `${config.services.length} ${config.services.length === 1 ? "check" : "checks"}` },
        { group: "Configuration", label: "Connection mode", value: "mode", detail: mode },
        { group: "Route tools", label: "Check routes", value: "check" },
        { group: "Route tools", label: "Connection status", value: "status" },
        { label: "Exit", value: done },
      ], selected, notice, true);
    } catch (error) {
      if (signal.aborted || error instanceof PromptCancelledError) return;
      throw error;
    }
    if (action === done) return;
    selected = action;
    notice = undefined;
    importSummary = undefined;

    try {
      if (action === "check") {
        requireReady(config);
        const report = await screen.activity("Route check", "Checking routes through your configured HTTPS services…",
          async (checkSignal) => scanner.scan(config, checkSignal, await checkUplink(config, path)));
        await showResults(screen, report);
        continue;
      }
      if (action === "status") {
        await screen.pager("Connection status", await formatStatus(path));
        continue;
      }
      const updated = action === "mode" ? await editMode(config, screen)
        : action === "subscriptions" ? await editSubscription(config, screen, ask)
          : action === "services" ? await editService(config, screen) : await editFilters(config, screen, scanner);
      if (signal.aborted || updated === config) continue;

      const parsed = configSchema.safeParse({
        ...updated,
        services: !config.subscriptions.length && !updated.services.length && updated.subscriptions.length
          ? [starterService] : updated.services,
      });
      if (!parsed.success) throw new Error("Settings are invalid. Subscription names and service names must be unique.");
      await writePrivateJson(path, parsed.data);
      config = parsed.data;
      notice = { text: importSummary ?? "Settings saved." };
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof PromptCancelledError)) {
        notice = { text: error instanceof Error ? error.message : "Could not complete the action.", error: true };
      }
    }
  }
}
