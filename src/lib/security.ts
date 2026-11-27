import { resolve4, resolve6 } from "node:dns/promises";
import ipaddr from "ipaddr.js";
import { isIP } from "node:net";

export function isPublicIp(address: string): boolean {
  try {
    let parsed = ipaddr.parse(address);
    if (parsed.kind() === "ipv6" && (parsed as ipaddr.IPv6).isIPv4MappedAddress()) {
      parsed = (parsed as ipaddr.IPv6).toIPv4Address();
    }
    return parsed.range() === "unicast";
  } catch {
    return false;
  }
}

export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only HTTP and HTTPS URLs are allowed.");
  if (url.username || url.password) throw new Error("URLs containing credentials are not allowed.");
  if (url.port && !["80", "443"].includes(url.port)) throw new Error("Only standard web ports are allowed.");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new Error("Private or local network addresses are not allowed.");
  }
  const literalVersion = isIP(host);
  const addresses = literalVersion ? [host] : await resolvePublicAddresses(host);
  if (!addresses.length || addresses.some((address) => !isPublicIp(address))) {
    throw new Error("The website resolves to a private or reserved network address.");
  }
  return url;
}

export function jsonError(message: string, status = 400) {
  return Response.json({ error: message }, { status });
}


/** Resolve both address families using APIs supported by Cloudflare Workers. */
export async function resolvePublicAddresses(host: string): Promise<string[]> {
  const settled = await Promise.allSettled([resolve4(host), resolve6(host)]);
  const addresses = settled.flatMap((result) => result.status === "fulfilled" ? result.value : []);
  if (!addresses.length) throw new Error("The hostname could not be resolved to a public IP address.");
  return addresses;
}
