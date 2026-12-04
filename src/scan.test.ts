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
