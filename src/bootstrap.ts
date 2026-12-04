import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Node } from "./subscriptions.ts";

type Endpoint = { address: string; [key: string]: unknown };
type Settings = { vnext?: Endpoint[]; servers?: Endpoint[] };
type StreamSettings = {
  security?: string;
  tlsSettings?: { serverName?: string; [key: string]: unknown };
  [key: string]: unknown;
};

// Xray must be able to dial its upstream after the system resolver is routed into TUN.
export function createEndpointResolver() {
  const resolved = new Map<string, Promise<string>>();
  function resolve(hostname: string): Promise<string> {
    let pending = resolved.get(hostname);
    if (!pending) {
      pending = lookup(hostname, { order: "ipv4first" }).then(({ address }) => address).catch(() => {
        resolved.delete(hostname);
        throw new Error("Could not resolve the VPN endpoint");
      });
      resolved.set(hostname, pending);
    }
    return pending;
  }

  return async (node: Node): Promise<Node> => {
    const settings = node.outbound.settings as Settings | undefined;
    const key = node.outbound.protocol === "vless" ? "vnext" : "servers";
    const endpoint = settings?.[key]?.[0];
    if (!endpoint?.address || isIP(endpoint.address)) return node;
    const address = await resolve(endpoint.address);
    const stream = node.outbound.streamSettings as StreamSettings | undefined;
    const tls = stream?.security === "tls" && !stream.tlsSettings?.serverName
      ? { tlsSettings: { ...stream.tlsSettings, serverName: endpoint.address } }
      : {};
    return {
      ...node,
      outbound: {
        ...node.outbound,
        settings: { ...settings, [key]: [{ ...endpoint, address }] },
        streamSettings: { ...stream, ...tls },
      },
    };
  };
}
