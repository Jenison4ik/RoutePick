import { describe, expect, test } from "bun:test";
import { isIP } from "node:net";
import { createEndpointResolver } from "./bootstrap.ts";
import { parseSubscription } from "./subscriptions.ts";

describe("TUN endpoint bootstrap", () => {
  test("dials a resolved address without changing the configured TLS identity", async () => {
    const { nodes: [node] } = parseSubscription(
      { name: "Synthetic", url: "https://example.invalid" },
      "trojan://fake-password@localhost:443?security=tls&type=ws#Sandbox",
    );
    expect(node).toBeDefined();
    const prepared = await createEndpointResolver()(node!);
    const config = prepared.outbound as {
      settings: { servers: { address: string }[] };
      streamSettings: { tlsSettings: { serverName: string } };
    };
    expect(isIP(config.settings.servers[0]!.address)).toBeGreaterThan(0);
    expect(config.streamSettings.tlsSettings.serverName).toBe("localhost");
    expect(prepared.id).toBe(node!.id);
    expect(JSON.stringify(node!.outbound.settings)).toContain('"address":"localhost"');
  });
});
