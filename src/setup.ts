import { randomUUID } from "node:crypto";
import { createPromptSession, PromptCancelledError } from "@bunli/runtime/prompt";
import type { PromptApi } from "@bunli/runtime/prompt";
import { z } from "zod";
import { configSchema, httpsUrl, name, readConfig, requireReady, serviceSchema, writePrivateJson } from "./config.ts";
import type { Config } from "./config.ts";
import { createScanner, formatResult, noResultsMessage } from "./scan.ts";
import type { ScanReport } from "./scan.ts";
import { checkUplink, showStatus } from "./runner.ts";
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
  printImport(imported);
  return { ...config, subscriptions: [...config.subscriptions, imported.source] };
}

function printImport({ source, count, unsupported }: NonNullable<Awaited<ReturnType<SubscriptionPrompt>>>) {
  console.log(`Imported ${count} nodes · ${source.name}${unsupported ? ` · Skipped ${unsupported} unsupported entries` : ""}`);
}

async function editSubscription(config: Config, prompt: PromptApi, ask: SubscriptionPrompt): Promise<Config> {
  const index = await chooseEntry(prompt, "Subscriptions", config.subscriptions);
  if (index === null) return config;
  const previous = config.subscriptions[index];
  if (!previous) return addSubscription(config, ask);

  const action = await prompt.select(previous.name, {
    options: [
      { label: "Rename", value: "rename" },
      { label: "Replace link", value: "replace" },
      { label: previous.hwid?.enabled ? "Disable HWID" : "Enable HWID", value: "hwid" },
      { label: "Remove", value: "remove" },
      { label: "Back", value: done },
    ],
  });
  const locate = (label: string) => config.filter.locations.map((location) =>
    location.subscription === previous.name ? { ...location, subscription: label } : location);

  if (action === "rename") {
    const label = await prompt("Display name", { schema: name, default: previous.name });
    const subscriptions = config.subscriptions.slice();
    subscriptions[index] = { ...previous, name: label };
    return { ...config, subscriptions, filter: { ...config.filter, locations: locate(label) } };
  }
  if (action === "replace") {
    const taken = config.subscriptions.filter((_, position) => position !== index).map((source) => source.name);
    const imported = await ask(taken, previous);
    if (!imported) return config;
    const source = { ...imported.source, name: previous.name };
    printImport({ ...imported, source });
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
  if (action !== "remove" || !await prompt.confirm("Remove this subscription and its location filters?", { default: false })) {
    return config;
  }
  return {
    ...config,
    subscriptions: config.subscriptions.filter((_, position) => position !== index),
    filter: { ...config.filter, locations: config.filter.locations.filter((location) => location.subscription !== previous.name) },
  };
}

async function editService(config: Config, prompt: PromptApi, index: number): Promise<Config> {
  const previous = config.services[index];
  const label = await prompt("Service name", { schema: name, default: previous?.name });
  const url = await prompt("Service HTTPS URL", { schema: httpsUrl, default: previous?.url });
  const status = await prompt("Expected HTTP status", {
    schema: z.coerce.number().int().min(200).max(599),
    default: String(previous?.status ?? 200),
  });
  const timeoutMs = await prompt("Timeout (ms)", {
    schema: z.coerce.number().int().min(100).max(60_000),
    default: String(previous?.timeoutMs ?? 5000),
  });
  const bodyIncludes = await prompt.confirm("Require text in the response body?", {
    default: Boolean(previous?.bodyIncludes),
  }) ? await prompt("Required response text", { schema: z.string().min(1), default: previous?.bodyIncludes }) : undefined;
  const services = config.services.slice();
  services[index] = serviceSchema.parse({ name: label, url, status, timeoutMs, bodyIncludes });
  return { ...config, services };
}

async function manageServices(
  config: Config,
  prompt: PromptApi,
  save: (updated: Config) => Promise<Config>,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    const title = config.services.length
      ? `HTTPS services · ${config.services.length} saved`
      : "HTTPS services · No saved services";

    let choice: string | string[];
    try {
      choice = await prompt.filter(title, {
        placeholder: "Search by name or address",
        options: [
          ...config.services.map((service, index) => ({
            label: `${service.name} · ${new URL(service.url).href}`,
            value: String(index),
          })),
          { label: "Add new service", value: "add" },
          { label: "Back to main menu", value: done },
        ],
      });
    } catch (error) {
      if (error instanceof PromptCancelledError) return;
      throw error;
    }
    if (choice === done || Array.isArray(choice)) return;

    try {
      if (choice === "add") {
        config = await save(await editService(config, prompt, config.services.length));
        continue;
      }

      const index = Number(choice);
      const service = config.services[index];
      if (!service) continue;

      const action = await prompt.select(service.name, {
        options: [
          { label: "View details", value: "view" },
          { label: "Edit service", value: "edit" },
          { label: "Remove service", value: "remove" },
          { label: "Back to HTTPS services", value: done },
        ],
      });

      if (action === "view") {
        await prompt.pager([
          new URL(service.url).href,
          `Expected HTTP status: ${service.status}`,
          `Timeout: ${service.timeoutMs} ms`,
        ].join("\n"), { title: service.name });
      } else if (action === "edit") {
        config = await save(await editService(config, prompt, index));
      } else if (action === "remove" &&
        await prompt.confirm(`Remove “${service.name}” from HTTPS services?`, { default: false })) {
        config = await save({
          ...config,
          services: config.services.filter((_, position) => position !== index),
        });
      }
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof PromptCancelledError)) {
        console.error(error instanceof Error ? error.message : "Could not update HTTPS services.");
      }
    }
  }
}

async function chooseEntry(prompt: PromptApi, label: string, entries: { name: string }[]): Promise<number | null> {
  if (!entries.length) return 0;
  const choice = await prompt.select(label, {
    options: [
      ...entries.map((entry, index) => ({ label: entry.name, value: String(index) })),
      { label: "Add new", value: String(entries.length) },
      { label: "Back", value: done },
    ],
  });
  return choice === done ? null : Number(choice);
}

async function editFilters(
  config: Config, prompt: PromptApi, scanner: ReturnType<typeof createScanner>, signal: AbortSignal,
): Promise<Config> {
  const { nodes, warnings } = await scanner.inventory(config, signal);
  for (const warning of warnings) console.error(warning);
  const { countries, locations, locationOptions } = filterChoices(nodes, config.filter);
  if (!countries.length && !locationOptions.length) {
    throw new Error("Import a subscription with supported nodes before choosing filters.");
  }
  const allowedCountries = countries.length ? await prompt.multiselect("Countries (none = no country filter)", {
    options: countries,
    initialValues: config.filter.countries,
  }) : [];
  const allowedLocations = locationOptions.length ? await prompt.multiselect("Specific locations (allowed in addition to countries)", {
    options: locationOptions,
    initialValues: config.filter.locations.map(locationKey),
  }) : [];
  return { ...config, filter: { countries: allowedCountries, locations: allowedLocations.map((key) => locations.get(key)!) } };
}

async function editMode(config: Config, prompt: PromptApi): Promise<Config> {
  const mode = await prompt.select<Config["mode"]>("Connection mode", {
    default: config.mode,
    options: [
      { label: "Local SOCKS5 proxy", value: "proxy" },
      { label: "System tunnel", value: "tunnel" },
    ],
  });
  return { ...config, mode };
}

async function showResults(prompt: PromptApi, report: ScanReport) {
  const routes = report.results.toSorted((a, b) =>
    (a.scoreMs ?? Infinity) - (b.scoreMs ?? Infinity) || a.node.name.localeCompare(b.node.name));
  if (!routes.length) {
    await prompt.pager([
      noResultsMessage(report), ...report.warnings,
    ].join("\n"), { title: "Route check" });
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
    selected = await prompt.select(`Route check · ${passed}/${routes.length} passed`, {
      hint: "↑ ↓ Navigate  ·  Enter Details  ·  Esc Back",
      options, default: selected,
    });
    const route = routes[Number(selected)];
    if (route) {
      await prompt.pager([formatResult(route), ...report.warnings].join("\n\n"), { title: "HTTPS check details" });
    }
  }
}

export async function setup(path: string, signal: AbortSignal): Promise<void> {
  let session = createPromptSession();
  const ask: SubscriptionPrompt = async (taken, previous) => {
    await session.dispose();
    try {
      return await subscriptionScreen(taken, signal, previous);
    } finally {
      session = createPromptSession();
    }
  };
  try {
    await configure(path, () => session.prompt, ask, signal);
  } finally {
    await session.dispose();
  }
}

async function configure(
  path: string, currentPrompt: () => PromptApi, ask: SubscriptionPrompt, signal: AbortSignal,
): Promise<void> {
  let config = await readConfig(path, true);
  const scanner = createScanner();
  if (!await Bun.file(path).exists()) {
    const imported = await addSubscription(config, ask);
    if (imported !== config) {
      config = { ...imported, services: [starterService] };
      await writePrivateJson(path, configSchema.parse(config));
      console.log("Settings saved · Local proxy · Example Domain HTTPS check");
    }
  }

  const save = async (updated: Config): Promise<Config> => {
    const parsed = configSchema.safeParse(updated);
    if (!parsed.success) throw new Error("Settings are invalid. Subscription names and service names must be unique.");
    await writePrivateJson(path, parsed.data);
    config = parsed.data;
    console.log("Settings saved.");
    return config;
  };

  while (!signal.aborted) {
    const prompt = currentPrompt();
    const mode = config.mode === "proxy" ? "Local proxy" : "System tunnel";
    let action: string;
    try {
      action = await prompt.select(`RoutePick · ${config.subscriptions.length} subscriptions · ${mode}`, {
        hint: "↑ ↓ Navigate  ·  Enter Select  ·  Esc Exit",
        options: [
          { label: "Check routes", value: "check" },
          { label: "Subscriptions", value: "subscriptions" },
          { label: "Countries and locations", value: "filters" },
          { label: "HTTPS services", value: "services" },
          { label: "Connection mode", value: "mode" },
          { label: "Connection status", value: "status" },
          { label: "Exit", value: done },
        ],
        default: config.subscriptions.length ? "check" : "subscriptions",
      });
    } catch (error) {
      if (signal.aborted || error instanceof PromptCancelledError) return;
      throw error;
    }
    if (action === done) return;

    try {
      if (action === "check") {
        requireReady(config);
        console.log("Checking routes through your configured HTTPS services…");
        await showResults(prompt, await scanner.scan(config, signal, await checkUplink(config, path)));
        continue;
      }
      if (action === "status") {
        await showStatus(path);
        continue;
      }
      if (action === "services") {
        await manageServices(config, prompt, save, signal);
        continue;
      }
      const updated = action === "subscriptions" ? await editSubscription(config, prompt, ask)
        : action === "filters" ? await editFilters(config, prompt, scanner, signal) : await editMode(config, prompt);
      if (updated === config) continue;

      await save({
        ...updated,
        services: !config.subscriptions.length && !updated.services.length && updated.subscriptions.length
          ? [starterService] : updated.services,
      });
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof PromptCancelledError)) {
        console.error(error instanceof Error ? error.message : "Could not complete the action.");
      }
    }
  }
}
