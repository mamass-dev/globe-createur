import { z } from "zod"

// ─── HTML SANITIZATION ───

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;")
}

export function sanitizeForEmail(text: string): string {
  return escapeHtml(text).replace(/\n/g, "<br />")
}

// ─── IN-MEMORY RATE LIMITER ───

const requests = new Map<string, { count: number; resetAt: number }>()

const CLEANUP_INTERVAL = 60_000
let lastCleanup = Date.now()

function cleanup() {
  const now = Date.now()
  if (now - lastCleanup < CLEANUP_INTERVAL) return
  lastCleanup = now
  for (const [key, val] of requests) {
    if (val.resetAt < now) requests.delete(key)
  }
}

/** `key` = `${route}:${ip}` : chaque formulaire a son propre compteur (un visiteur qui utilise
 *  l'analyseur puis le devis ne doit pas être bloqué sur la vectorisation). */
export function rateLimit(
  ip: string,
  { maxRequests = 5, windowMs = 3_600_000 }: { maxRequests?: number; windowMs?: number } = {}
): { success: boolean; remaining: number } {
  cleanup()
  const now = Date.now()
  const entry = requests.get(ip)

  if (!entry || entry.resetAt < now) {
    requests.set(ip, { count: 1, resetAt: now + windowMs })
    return { success: true, remaining: maxRequests - 1 }
  }

  if (entry.count >= maxRequests) {
    return { success: false, remaining: 0 }
  }

  entry.count++
  return { success: true, remaining: maxRequests - entry.count }
}

export function getClientIp(request: Request): string {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown"
}

// ─── SSRF PROTECTION ───

const BLOCKED_PATTERNS = [
  /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)/i,
  /^https?:\/\/(169\.254\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/,
  /^https?:\/\/\[::1\]/,
  /^https?:\/\/.*\.(local|internal|intranet|localhost)(\/|$)/i,
]

export function isUrlSafe(url: string): boolean {
  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(url)) return false
  }
  try {
    const parsed = new URL(url)
    if (!["http:", "https:"].includes(parsed.protocol)) return false
    if (parsed.port && !["80", "443", ""].includes(parsed.port)) return false
  } catch {
    return false
  }
  return true
}

// ─── ANTI-SPAM (honeypot + time check + origine + contenu) ───

/** Domaines d'adresses jetables utilisés par les robots de formulaires (suffixes). */
const BLOCKED_EMAIL_SUFFIXES = [
  ".my.id",
  "mailinator.com",
  "yopmail.com",
  "guerrillamail.com",
  "10minutemail.com",
  "tempmail.com",
  "temp-mail.org",
  "trashmail.com",
  "sharklasers.com",
  "getnada.com",
  "maildrop.cc",
]

/** Hôtes de liens vus dans les campagnes de spam (nov. 2026 : jepartage.online, unpartage.online…). */
const BLOCKED_LINK_HOSTS = [/partage\.online$/i]

const FREE_TEXT_FIELDS = ["name", "company", "message", "subject", "usage"]

const URL_PATTERN = /https?:\/\/[^\s<>"']+/gi

export function isBlockedEmail(email: string): boolean {
  const domain = email.trim().toLowerCase().split("@").pop() ?? ""
  return BLOCKED_EMAIL_SUFFIXES.some((suffix) =>
    suffix.startsWith(".") ? domain === suffix.slice(1) || domain.endsWith(suffix) : domain === suffix || domain.endsWith(`.${suffix}`)
  )
}

/**
 * Un lien est publicitaire s'il pointe vers un hôte bloqué, porte des paramètres de campagne
 * (utm_*) ou un chemin de démarchage (/mkt/). Les liens ordinaires restent acceptés : un prospect
 * donne souvent l'adresse de son site.
 */
export function hasSpamLink(text: string): boolean {
  for (const raw of text.match(URL_PATTERN) ?? []) {
    try {
      const url = new URL(raw)
      if (BLOCKED_LINK_HOSTS.some((re) => re.test(url.hostname))) return true
      if ([...url.searchParams.keys()].some((k) => k.toLowerCase().startsWith("utm_"))) return true
      if (/\/mkt\//i.test(url.pathname)) return true
    } catch {
      // lien illisible : ignoré
    }
  }
  return false
}

/** Le navigateur envoie toujours Origin sur un POST : il doit être celui du site. */
function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin")
  if (!origin) return false
  const host = (request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? "").split(",")[0].trim()
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/**
 * Rejects bots that fill invisible fields, submit too fast, post from elsewhere,
 * use a disposable address or paste an advertising link.
 * Returns null if legit, or the reason (string) if spam.
 */
export function checkSpam(body: Record<string, unknown>, request?: Request): string | null {
  // Honeypot: hidden field that should stay empty
  if (body._hp) return "honeypot"
  // Time check: reject if submitted in under 2 seconds
  const t = typeof body._t === "number" ? body._t : Number(body._t) || 0
  if (t > 0 && Date.now() - t < 2_000) return "trop rapide"
  if (request && !isSameOrigin(request)) return "origine externe"
  if (typeof body.email === "string" && isBlockedEmail(body.email)) return "adresse jetable"
  // Seuls les champs saisis par le visiteur sont lus : `page`, `source` ou `context` portent
  // légitimement des adresses avec utm_* (liens /ig, campagnes).
  for (const key of FREE_TEXT_FIELDS) {
    const value = body[key]
    if (typeof value === "string" && hasSpamLink(value)) return "lien publicitaire"
  }
  return null
}

// ─── VALIDATION SCHEMAS ───

export const contactSchema = z.object({
  name: z.string().min(2, "Nom trop court").max(100, "Nom trop long").trim(),
  email: z.string().email("Email invalide").max(255).trim(),
  message: z.string().min(10, "Message trop court").max(5000, "Message trop long").trim(),
})

// Formulaire de devis court (2026-09-07) : nom, email, téléphone, une phrase. Le reste est optionnel
// (les pages d'offres à prix fixe pré-remplissent `service`).
export const devisSchema = z.object({
  name: z.string().min(2).max(100).trim(),
  email: z.string().email().max(255).trim(),
  phone: z.string().max(30).trim().optional().default(""),
  company: z.string().max(100).trim().optional().default(""),
  service: z.string().max(100).trim().optional().default(""),
  budget: z.string().max(50).trim().optional().default(""),
  message: z.string().min(5, "Dites-nous en une phrase de quoi il s'agit").max(5000).trim(),
})

export const leadSchema = z.object({
  name: z.string().min(2).max(100).trim(),
  email: z.string().email().max(255).trim(),
  phone: z.string().max(20).trim().optional().default(""),
  source: z.string().max(50).trim().optional().default("unknown"),
  context: z.record(z.string(), z.unknown()).optional(),
})

export const leadMagnetSchema = z.object({
  email: z.string().email("Email invalide").max(255).trim(),
  source: z.string().max(100).trim().optional().default("lead-magnet"),
  offer: z.string().max(200).trim().optional().default(""),
  page: z.string().max(500).trim().optional().default(""),
})

export const seoAnalyzeSchema = z.object({
  url: z.string().min(4).max(2000).trim(),
})
