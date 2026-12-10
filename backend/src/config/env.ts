const envVars = {
  PORT: process.env.PORT || "3000",
  CORS_ORIGIN: process.env.CORS_ORIGIN || "*",
  DB_HOST: process.env.DB_HOST || "127.0.0.1",
  DB_PORT: parseInt(process.env.DB_PORT || "3306"),
  DB_USER: process.env.DB_USER || "root",
  DB_PASSWORD: process.env.DB_PASSWORD || "",
  DB_NAME: process.env.DB_NAME || "domain_dashboard",
  // POOL: how many MySQL connections this process may hold open at once
  // (mysql2 default is 10) and how many callers may wait for a free slot before
  // failing fast with 503 instead of hanging. Both are explicit so production
  // can tune capacity from .env without shipping code.
  DB_CONNECTION_LIMIT: parseInt(process.env.DB_CONNECTION_LIMIT || "10", 10),
  DB_QUEUE_LIMIT: parseInt(process.env.DB_QUEUE_LIMIT || "12", 10),
  JWT_SECRET: process.env.JWT_SECRET as string,
  // JWT-ROTATION: previous secret kept during a rotation window so tokens
  // signed before the rotation keep verifying. Optional; empty when not rotating.
  JWT_SECRET_PREVIOUS: process.env.JWT_SECRET_PREVIOUS || "",
  JWT_EXPIRY: process.env.JWT_EXPIRY || "24h",
  // Sliding-session inactivity timeout (minutes). A user is auto-logged-out
  // after this many minutes without any authenticated request. Default 30.
  SESSION_TIMEOUT_MIN: parseInt(process.env.SESSION_TIMEOUT_MIN || "30", 10),
  DEFAULT_RESELLER_ID: process.env.DEFAULT_RESELLER_ID || "",
  RESELLER_API_KEY: process.env.RESELLER_API_KEY || process.env.LIQUID_API_KEY || "",
  SUMOPOD_API_KEY: process.env.SUMOPOD_API_KEY || "",
  SUMOPOD_PAYMENT_URL: process.env.SUMOPOD_PAYMENT_URL || "https://api-pay-sandbox.sumopod.com/api/v1",
  SUMOPOD_WEBHOOK_TOKEN: process.env.SUMOPOD_WEBHOOK_TOKEN || "",
  SUMOPOD_WEBHOOK_SECRET: process.env.SUMOPOD_WEBHOOK_SECRET || "",
  LIQUID_BASE_URL: process.env.LIQUID_BASE_URL || "https://api.liqu.id/v1",
  DUITKU_MERCHANT_CODE: process.env.DUITKU_MERCHANT_CODE || "",
  DUITKU_API_KEY: process.env.DUITKU_API_KEY || "",
  DUITKU_BASE_URL: process.env.DUITKU_BASE_URL || "",
  DUITKU_ENV: process.env.DUITKU_ENV || "sandbox",
  KIRISAN_API_URL: process.env.KIRISAN_API_URL || "https://api.kirisan.com/v1",
  FONNTE_API_URL: process.env.FONNTE_API_URL || "https://api.fonnte.com",
  TURNSTILE_VERIFY_URL: process.env.TURNSTILE_VERIFY_URL || "https://challenges.cloudflare.com/turnstile/v0/siteverify",
  APP_URL: process.env.APP_URL || "https://dash.ekstensi.id",
  // Redis-backed rate limiting & OTP lockout. When unset, the in-memory
  // fallbacks are used (deterministic in dev/test). In production set
  // REDIS_URL=redis://127.0.0.1:6379 to survive restarts and scale out.
  REDIS_URL: process.env.REDIS_URL || "",
} as const;

// V2-06: HS256 secrets under 32 chars are offline-brute-forceable; align the
// startup gate with current guidance (32+ chars, OWASP-recommended for HS256).
if (!envVars.JWT_SECRET || envVars.JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET must be set in .env and at least 32 characters");
}

if (envVars.SUMOPOD_WEBHOOK_SECRET && envVars.SUMOPOD_WEBHOOK_SECRET.trim().length > 0 && envVars.SUMOPOD_WEBHOOK_SECRET.trim().length < 24) {
  throw new Error("SUMOPOD_WEBHOOK_SECRET harus minimal 24 karakter jika di-set (atau kosongkan untuk menonaktifkan webhook HMAC)");
}

export const env = envVars;
