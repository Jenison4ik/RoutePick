import { expect, spyOn, test } from "bun:test";
import { configSchema } from "./config.ts";
import { createScanner, noResultsMessage } from "./scan.ts";

const config = configSchema.parse({
  subscriptions: [{ name: "Example Provider", url: "https://example.net/subscription" }],
  services: [{ name: "Example", url: "https://example.net/" }],
});
const link = "vless://550e8400-e29b-41d4-a716-446655440000@proxy.example.net:443#Berlin";

function subscriptionResponse(status = 200): typeof fetch {
  return Object.assign(async () => new Response(status === 200 ? link : null, { status }), {
    preconnect: fetch.preconnect,
  });
}

test("reports a subscription failure while another download is still pending", async () => {
  const slow = Promise.withResolvers<Response>();
  const failure = Promise.withResolvers<string>();
  const messages: string[] = [];
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
    async (url: string | Request | URL) => String(url).endsWith("/slow") ? slow.promise : new Response(null, { status: 403 }),
    { preconnect: fetch.preconnect },
  ));
  const scanner = createScanner(undefined, (message) => {
    messages.push(message);
    if (message.includes("HTTP 403")) failure.resolve(message);
  });
  const inventory = scanner.inventory({
    ...config,
    subscriptions: [...config.subscriptions, { name: "Slow Provider", url: "https://example.net/slow" }],
  }, new AbortController().signal);
  const release = setTimeout(() => slow.resolve(new Response(link)), 1000);
  try {
    const first = await Promise.race([failure.promise, inventory.then(() => "inventory finished")]);
    expect(first).toContain("Example Provider");
    expect(messages).toContain("Slow Provider · Downloading subscription…");
    expect(messages).not.toContain("Slow Provider · Imported 1 node(s).");
    slow.resolve(new Response(link));
    expect((await inventory).nodes).toHaveLength(1);
    expect(messages.at(-1)).toBe("Slow Provider · Imported 1 node(s).");
  } finally {
    clearTimeout(release);
    slow.resolve(new Response(link));
    await inventory;
    fetchMock.mockRestore();
  }
});

test("retains the last import during transient HTTP failures and invalidates it on access rejection", async () => {
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(subscriptionResponse());
  const scanner = createScanner();
  const signal = new AbortController().signal;
  try {
    expect((await scanner.inventory(config, signal)).nodes).toHaveLength(1);
    for (const status of [408, 429, 503]) {
      fetchMock.mockImplementation(subscriptionResponse(status));
      const { nodes, warnings } = await scanner.inventory(config, signal);
      expect(nodes).toHaveLength(1);
      expect(warnings.join("\n")).toContain("using last successful import");
    }

    fetchMock.mockImplementation(subscriptionResponse(403));
    const rejected = await scanner.inventory(config, signal);
    expect(rejected.nodes).toEqual([]);
    expect(rejected.warnings.join("\n")).toContain("HTTP 403");

    fetchMock.mockImplementation(subscriptionResponse(503));
    expect((await scanner.inventory(config, signal)).nodes).toEqual([]);
  } finally {
    fetchMock.mockRestore();
  }
});

test("reports endpoint preparation failures separately from empty inventory and filter mismatches", async () => {
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(subscriptionResponse());
  const scanner = createScanner(async () => { throw new Error("Unresolvable synthetic endpoint"); });
  const signal = new AbortController().signal;
  try {
    const unresolved = await scanner.scan(config, signal);
    expect(unresolved).toMatchObject({ imported: 1, matched: 1, results: [] });
    expect(noResultsMessage(unresolved)).toContain("Could not prepare");

    const filtered = await scanner.scan({ ...config, filter: { countries: ["DE"], locations: [] } }, signal);
    expect(filtered).toMatchObject({ imported: 1, matched: 0, results: [] });
    expect(noResultsMessage(filtered)).toContain("No candidates match");

    const empty = await scanner.scan({ ...config, subscriptions: [] }, signal);
    expect(empty).toMatchObject({ imported: 0, matched: 0, results: [] });
    expect(noResultsMessage(empty)).toContain("No supported nodes");

    fetchMock.mockImplementation(subscriptionResponse(503));
    expect((await scanner.inventory(config, signal)).nodes).toEqual([]);
  } finally {
    fetchMock.mockRestore();
  }
});
