import { describe, expect, spyOn, test } from "bun:test";
import { filterChoices, filterNodes, inferSubscriptionName, loadSubscription, locationKey, parseSubscription } from "./subscriptions";

const source = { name: "Example Provider", url: "https://subscriptions.example.net/list" };
const vless = "vless://550e8400-e29b-41d4-a716-446655440000@proxy.example.net:443";
const trojan = "trojan://synthetic%3Akey@[2001:db8::1]:8443";
const reality = "security=reality&sni=front.example.net&fp=chrome&pbk=placeholder&sid=12345678";

test("sends a stable opt-in HWID to the subscription origin and recognizes device restrictions", async () => {
  const id = "1330a573-44d5-4db4-b09d-728c8c0b57aa";
  const seen: (string | null)[] = [];
  const mockedFetch: typeof fetch = Object.assign(async (input: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const headers = new Headers(options?.headers);
    seen.push(headers.get("x-hwid"));
    expect(headers.get("user-agent")).toStartWith("RoutePick/");
    if (url.pathname === "/redirect") {
      return new Response(null, { status: 302, headers: { location: "https://other.example.net/list" } });
    }
    if (url.pathname === "/limit") {
      return new Response(null, { status: 404, headers: { "x-hwid-max-devices-reached": "true" } });
    }
    if (!headers.has("x-hwid") && url.origin === new URL(source.url).origin) {
      return new Response(vless, { status: 404, headers: { "x-hwid-not-supported": "true" } });
    }
    return new Response(vless);
  }, { preconnect: fetch.preconnect });
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(mockedFetch);
  try {
    await expect(loadSubscription({ ...source, hwid: { id, enabled: false } })).rejects.toMatchObject({ reason: "hwid-required" });
    await expect(loadSubscription({ ...source, hwid: { id, enabled: true } })).resolves.toMatchObject({ unsupported: 0 });
    await expect(loadSubscription({ ...source, url: new URL("/limit", source.url).href, hwid: { id, enabled: true } }))
      .rejects.toMatchObject({ reason: "device-limit" });
    await loadSubscription({ ...source, url: new URL("/redirect", source.url).href, hwid: { id, enabled: true } });
    expect(seen).toEqual([null, id, id, id, null]);
  } finally {
    fetchMock.mockRestore();
  }
});

test("infers a display name without reusing the URL or its token", () => {
  const url = "https://subscriptions.example.net/secret-code";
  const encode = (value: string) => "base64:" + Buffer.from(value).toString("base64");
  expect(inferSubscriptionName(url, encode("Example VPN"), [])).toBe("Example VPN");
  expect(inferSubscriptionName(url, encode(url), [])).toBe("subscriptions.example.net");
  expect(inferSubscriptionName(url, "Plan secret-code", [])).toBe("subscriptions.example.net");
  expect(inferSubscriptionName(url, null, ["subscriptions.example.net"])).toBe("subscriptions.example.net · 2");
});

test("keeps unavailable filters selectable and distinguishes locations with the same name", () => {
  const { nodes } = parseSubscription(source, vless + "#🇩🇪%20Berlin");
  const saved = { subscription: "Unavailable Provider", name: "🇩🇪 Berlin" };
  const filter = { countries: ["GB"], locations: [saved] };
  const choices = filterChoices(nodes, filter);

  expect(choices.countries).toEqual([
    { value: "DE", label: "DE" },
    { value: "GB", label: "GB · Not in current inventory" },
  ]);
  expect(choices.locationOptions).toHaveLength(2);
  expect(choices.locationOptions.find(({ value }) => value === locationKey(saved))?.label)
    .toContain("Not in current inventory");
  expect(choices.locations.get(locationKey(saved))).toEqual(saved);
  expect(filterNodes(nodes, filter)).toEqual([]);
});

describe("subscription decoding", () => {
  test("imports Base64-encoded XHTTP, RAW and gRPC nodes with distinct settings", () => {
    const xhttp = vless + "?type=xhttp&path=%2Fstream&mode=packet-up&extra=%7B%22headers%22%3A%7B%22X-Test%22%3A%22yes%22%7D%7D&" + reality + "#🇩🇪%20Berlin";
    const raw = vless + "?type=tcp&headerType=none&flow=xtls-rprx-vision&" + reality + "#🇩🇪%20Berlin";
    const grpc = vless + "?type=grpc&serviceName=edge%2Fgrpc&mode=multi&" + reality + "#🇬🇧%20London";
    const body = Buffer.from([xhttp, raw, grpc, xhttp, "ss://unsupported", "vless://invalid"].join("\n")).toString("base64url");
    const { nodes, unsupported } = parseSubscription(source, body);

    expect(nodes).toHaveLength(3);
    expect(unsupported).toBe(2);
    expect(nodes[0]).toMatchObject({
      name: "🇩🇪 Berlin",
      country: "DE",
      outbound: {
        protocol: "vless",
        streamSettings: {
          network: "xhttp",
          xhttpSettings: { path: "/stream", mode: "packet-up", extra: { headers: { "X-Test": "yes" } } },
        },
      },
    });
    expect(nodes[1]).toMatchObject({
      outbound: {
        settings: { vnext: [{ users: [{ flow: "xtls-rprx-vision" }] }] },
        streamSettings: { network: "raw", realitySettings: { password: "placeholder", shortId: "12345678" } },
      },
    });
    expect(nodes[2]?.outbound).toMatchObject({
      streamSettings: { network: "grpc", grpcSettings: { serviceName: "edge/grpc", multiMode: true } },
    });
  });

  test("preserves Trojan passwords and IPv6 addresses without permitting invalid certificates", () => {
    const ws = trojan + "?type=ws&path=%2Fws&alpn=http%2F1.1&allowInsecure=1#Tokyo";
    const raw = trojan + "?type=tcp&" + reality + "#🇯🇵%20Tokyo";
    const { nodes } = parseSubscription(source, ws + "\r\n" + raw);

    expect(nodes[0]?.outbound).toMatchObject({
      protocol: "trojan",
      settings: { servers: [{ address: "2001:db8::1", port: 8443, password: "synthetic:key" }] },
      streamSettings: { network: "ws", security: "tls", tlsSettings: { alpn: ["http/1.1"] } },
    });
    expect(JSON.stringify(nodes[0]?.outbound)).not.toContain("allowInsecure");
    expect(nodes[1]?.outbound).toMatchObject({ streamSettings: { network: "raw", security: "reality" } });
  });

  test("filters by country or exact (subscription, location) and sanitizes labels", () => {
    const lines = [
      vless + "#🇩🇪%20Berlin",
      vless + "#Berlin",
      vless + "#🇩🇪🇬🇧%20Mixed%1B%5B31m",
    ];
    const { nodes } = parseSubscription(source, lines.join("\n"));
    expect(nodes[2]).toMatchObject({ country: null, name: "🇩🇪🇬🇧 Mixed" });

    const matches = filterNodes(nodes, {
      countries: ["de"],
      locations: [{ subscription: source.name, name: "Berlin" }],
    });
    expect(matches.map((node) => node.name)).toEqual(["🇩🇪 Berlin", "Berlin"]);
  });
});
