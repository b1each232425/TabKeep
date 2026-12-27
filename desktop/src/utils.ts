export function groupTabsByDomain(summary: { total: number; hosts: Record<string, number> }) {
  const domains = new Map<string, number>()
  for (const [host, count] of Object.entries(summary.hosts)) {
    const domain = extractBaseDomain(host)
    domains.set(domain, (domains.get(domain) ?? 0) + count)
  }

  // 单页站点合并展示，但域名总数仍按合并前统计。
  let singles = 0
  let shared = 0
  const groups: { domain: string; count: number }[] = []
  for (const [domain, count] of domains) {
    if (count === 1) singles++
    else {
      shared += count
      groups.push({ domain, count })
    }
  }
  groups.sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain))
  if (singles) groups.push({ domain: "单页网站", count: singles })
  return { total: summary.total, domains: domains.size, shared, groups }
}

export function generateToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

function extractBaseDomain(host: string): string {
  // IP 地址保留完整主机名，避免把不同网段合到一起。
  if (host.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return host
  const parts = host.split(".")
  if (parts.length < 3) return host
  const suffix = parts[parts.length - 1]
  const second = parts[parts.length - 2]
  const compound = suffix.length === 2 && ["co", "com", "org", "net", "gov", "edu", "ac"].includes(second)
  return parts.slice(compound || suffix === "io" || suffix === "gov" ? -3 : -2).join(".")
}
