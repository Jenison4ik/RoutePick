export const bundledXrayVersion = "26.11.9";

export function installedTunnelBinary(uid: number): string {
  return `/usr/local/lib/routepick/${uid}/xray-${bundledXrayVersion}`;
}

export function tunnelInterface(uid: number): string {
  return `rpick${uid.toString(16)}`;
}
