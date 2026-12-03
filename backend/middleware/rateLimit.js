// Lightweight sliding-window rate limiter & optional CAPTCHA / honeypot guard

export function getClientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    return xff.split(",")[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || "unknown";
}

export function createRateLimiter({
  windowMs,
  max,
  keyGenerator,
  message = "Too many requests. Please try again later.",
  errorType = "RATE_LIMITED",
}) {
  const hits = new Map();

  // Periodically prune expired entries to prevent unbounded memory growth
  const pruneInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, timestamps] of hits.entries()) {
      const valid = timestamps.filter((ts) => now - ts < windowMs);
      if (valid.length === 0) hits.delete(key);
      else hits.set(key, valid);
    }
  }, Math.max(windowMs, 60_000));
  if (pruneInterval.unref) pruneInterval.unref();

  return function rateLimitMiddleware(req, res, next) {
    const key = keyGenerator ? keyGenerator(req) : getClientIp(req);
    const limit = typeof max === "function" ? max(req) : max;
    const now = Date.now();

    const existing = hits.get(key) || [];
    const recent = existing.filter((ts) => now - ts < windowMs);

    if (recent.length >= limit) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((windowMs - (now - recent[0])) / 1000)
      );
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        success: false,
        errorType,
        message,
        retryAfterSeconds: retryAfterSec,
      });
    }

    recent.push(now);
    hits.set(key, recent);
    return next();
  };
}

// IP-based limit on creating new guest sessions
export const guestSessionCreateLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: Number(process.env.GUEST_SESSION_IP_LIMIT || 10),
  keyGenerator: (req) => `guest-create:${getClientIp(req)}`,
  message:
    "Too many guest sessions created from this IP. Please sign up for a free account or try again later.",
  errorType: "GUEST_SESSION_RATE_LIMITED",
});

// IP-based limit on AI generation
export const aiIpLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: (req) =>
    req.actor?.type === "user"
      ? Number(process.env.USER_AI_IP_LIMIT || 60)
      : Number(process.env.GUEST_AI_IP_LIMIT || 15),
  keyGenerator: (req) => `ai-ip:${getClientIp(req)}`,
  message: "Too many AI requests from your network. Please wait a few minutes.",
  errorType: "AI_IP_RATE_LIMITED",
});

// Per-session / per-user burst rate limit on AI generation
export const aiSessionLimiter = createRateLimiter({
  windowMs: 60 * 1000, // 1 minute
  max: (req) =>
    req.actor?.type === "user"
      ? Number(process.env.USER_AI_RPM_LIMIT || 10)
      : Number(process.env.GUEST_AI_RPM_LIMIT || 3),
  keyGenerator: (req) =>
    `ai-actor:${req.actor?.type || "anon"}:${req.actor?.id || getClientIp(req)}`,
  message: "Slow down — too many AI requests in a short time. Please try again in a minute.",
  errorType: "AI_SESSION_RATE_LIMITED",
});

// Honeypot + optional Cloudflare Turnstile CAPTCHA verification
export async function verifyBotProtection(req, res, next) {
  try {
    const body = req.body || {};

    // Honeypot field: bots often fill hidden fields named "website" or "hp"
    if (body.website || body.hp) {
      return res.status(400).json({
        success: false,
        errorType: "BOT_DETECTED",
        message: "Request rejected.",
      });
    }

    const turnstileSecret = process.env.TURNSTILE_SECRET_KEY;
    if (!turnstileSecret) {
      return next();
    }

    const captchaToken =
      body.captchaToken ||
      body["cf-turnstile-response"] ||
      req.headers["x-captcha-token"];

    if (!captchaToken) {
      return res.status(400).json({
        success: false,
        errorType: "CAPTCHA_REQUIRED",
        message: "CAPTCHA verification is required.",
      });
    }

    const formData = new URLSearchParams();
    formData.append("secret", turnstileSecret);
    formData.append("response", String(captchaToken));
    formData.append("remoteip", getClientIp(req));

    const verifyRes = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        body: formData,
      }
    );
    const verifyJson = await verifyRes.json().catch(() => ({}));

    if (!verifyJson?.success) {
      return res.status(403).json({
        success: false,
        errorType: "CAPTCHA_FAILED",
        message: "CAPTCHA verification failed. Please try again.",
      });
    }

    return next();
  } catch (err) {
    console.error("verifyBotProtection error:", err);
    return res.status(500).json({
      success: false,
      message: "Bot verification error.",
    });
  }
}

