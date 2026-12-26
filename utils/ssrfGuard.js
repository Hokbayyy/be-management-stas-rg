const dns = require("dns");
const net = require("net");

const PRIVATE_HOST_EXACT = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "0.0.0.0",
  "::",
  "::1"
]);

function normalizeHost(hostname) {
  return String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

function ipv4ToInt(ip) {
  const parts = String(ip).split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function isPrivateIpv4(ip) {
  const value = ipv4ToInt(ip);
  if (value === null) return true;

  const first = (value >>> 24) & 0xff;
  const second = (value >>> 16) & 0xff;
  const third = (value >>> 8) & 0xff;

  if (first === 0) return true; // 0.0.0.0/8
  if (first === 10) return true; // 10.0.0.0/8
  if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 CGNAT
  if (first === 127) return true; // 127.0.0.0/8 loopback
  if (first === 169 && second === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12
  if (first === 192 && second === 0 && (third === 0 || third === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (first === 192 && second === 168) return true; // 192.168.0.0/16
  if (first === 198 && (second === 18 || second === 19)) return true; // 198.18.0.0/15 benchmarking
  if (first === 198 && second === 51 && third === 100) return true; // TEST-NET-2
  if (first === 203 && second === 0 && third === 113) return true; // TEST-NET-3
  if (first >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)

  return false;
}

function isPrivateIpv6(ip) {
  const normalized = normalizeHost(ip);
  if (!normalized) return true;

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  const mappedDotted = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mappedDotted) {
    return isPrivateIpv4(mappedDotted[1]);
  }
  const mappedHex = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isPrivateIpv4(v4);
  }

  if (normalized === "::" || normalized === "::1" || normalized === "0:0:0:0:0:0:0:0" || normalized === "0:0:0:0:0:0:0:1") {
    return true;
  }

  const firstHextet = normalized.split(":")[0] || "";
  if (/^(fc|fd)/i.test(firstHextet)) return true; // fc00::/7 Unique Local
  if (/^fe[89ab]/i.test(firstHextet)) return true; // fe80::/10 Link-Local
  if (/^ff/i.test(firstHextet)) return true; // ff00::/8 Multicast
  if (normalized.startsWith("2001:db8:")) return true; // Documentation

  return false;
}

function isPrivateOrReservedIp(ip) {
  const normalized = normalizeHost(ip);
  const ipVersion = net.isIP(normalized);
  if (ipVersion === 4) return isPrivateIpv4(normalized);
  if (ipVersion === 6) return isPrivateIpv6(normalized);
  return true;
}

function isPrivateOrLoopbackHostname(hostname) {
  const host = normalizeHost(hostname);
  if (!host) return true;
  if (PRIVATE_HOST_EXACT.has(host)) return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) {
    return true;
  }
  if (net.isIP(host)) {
    return isPrivateOrReservedIp(host);
  }
  return false;
}

function matchesHostSuffix(hostname, allowedHostSuffixes) {
  if (!Array.isArray(allowedHostSuffixes) || allowedHostSuffixes.length === 0) {
    return true;
  }
  const host = normalizeHost(hostname);
  return allowedHostSuffixes.some((rawSuffix) => {
    const suffix = normalizeHost(rawSuffix);
    if (!suffix) return false;
    return host === suffix || host.endsWith(`.${suffix}`);
  });
}

async function assertSafeOutboundUrl(
  rawUrl,
  {
    allowedProtocols = ["https:"],
    allowedHostSuffixes = null,
    allowCustomPort = false,
    lookupFn = dns.promises.lookup
  } = {}
) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    const err = new Error("Format URL tidak valid.");
    err.statusCode = 400;
    throw err;
  }

  if (!allowedProtocols.includes(parsed.protocol)) {
    const err = new Error("Protokol URL tidak diizinkan.");
    err.statusCode = 400;
    throw err;
  }

  if (parsed.username || parsed.password) {
    const err = new Error("URL tidak boleh mengandung kredensial.");
    err.statusCode = 400;
    throw err;
  }

  if (!allowCustomPort && parsed.port) {
    const defaultPort = parsed.protocol === "https:" ? "443" : "80";
    if (parsed.port !== defaultPort) {
      const err = new Error("Port URL tidak diizinkan.");
      err.statusCode = 400;
      throw err;
    }
  }

  const host = normalizeHost(parsed.hostname);
  if (isPrivateOrLoopbackHostname(host)) {
    const err = new Error("Tujuan URL internal atau loopback tidak diizinkan.");
    err.statusCode = 400;
    throw err;
  }

  if (allowedHostSuffixes && !matchesHostSuffix(host, allowedHostSuffixes)) {
    const err = new Error("Domain tujuan URL tidak termasuk daftar yang diizinkan.");
    err.statusCode = 400;
    throw err;
  }

  if (!net.isIP(host) && typeof lookupFn === "function") {
    let records;
    try {
      records = await lookupFn(host, { all: true });
    } catch {
      const err = new Error("Host tujuan URL tidak dapat diresolusi.");
      err.statusCode = 400;
      throw err;
    }

    if (!Array.isArray(records) || records.length === 0) {
      const err = new Error("Host tujuan URL tidak valid.");
      err.statusCode = 400;
      throw err;
    }

    for (const record of records) {
      if (!record?.address || isPrivateOrReservedIp(record.address)) {
        const err = new Error("Host tujuan URL meresolusi ke alamat IP internal yang dilarang.");
        err.statusCode = 400;
        throw err;
      }
    }
  }

  return parsed;
}

module.exports = {
  assertSafeOutboundUrl,
  isPrivateOrLoopbackHostname,
  isPrivateOrReservedIp,
  matchesHostSuffix
};
