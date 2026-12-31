// Test isolation: every setting the server reads, fixed for the tests, so they pass
// the same whatever a developer's server/.env (or shell) says. dotenv never replaces
// a variable that is already set, even to '', so '' here means "the default in
// config.js". Loaded before every test file (npm test: node --import
// ./test-support/isolate.js --test) and applied again by testEnv (mongo.js).
// A setting added to src/ must be added here (test/isolation.test.js checks).

export const TEST_SETTINGS = Object.freeze({
  // No database unless a test starts one (testEnv sets MONGODB_URI): never a developer's.
  MONGODB_URI: 'mongodb://127.0.0.1:1/no-test-database-started',
  PORT: '',
  APP_ENV: 'development',
  VERCEL_ENV: '',
  APP_URL: '',
  CORS_ORIGINS: '',
  COOKIE_SECURE: '',
  DNS_SERVERS: '',
  TIME_ZONE: 'Australia/Sydney',
  DEMO_MODE: 'true',
  ACCESS_PASSWORD: '',
  ADMIN_PASSWORD: '',
  ADMIN_SETUP_TOKEN: '',
  SESSION_TTL_HOURS: '',
  LOGIN_LOCK_MINUTES: '',
  LOGIN_MAX_FAILURES: '',
  RATE_LIMIT_MAX: '0',
  RATE_LIMIT_WINDOW_MINUTES: '',
  LOGIN_RATE_LIMIT_MAX: '0',
  ACCESS_REQUEST_RATE_LIMIT_MAX: '0',
  LOGIN_RATE_LIMIT_WINDOW_MINUTES: '',
  REQUEST_BUDGET_SECONDS: '',
  CRON_SECRET: 'test-cron-secret-0123456789-abcdefgh',
  CRON_FAILURE_LIMIT: '',
  CRON_FAILURE_WINDOW_MINUTES: '',
  TICK_BUDGET_SECONDS: '',
  TICK_MAX_JOBS: '',
  JOB_LEASE_SECONDS: '',
  JOB_MAX_ATTEMPTS: '',
  // People and policy.
  REVIEWERS: '',
  APPROVERS: '',
  PAYERS: '',
  SEGREGATE_DUTIES: 'false',
  // The agent's automations start off in the tests; the tests of each automation switch it on in Settings.
  AGENT_AUTOMATION: 'off',
  AUTO_SCHEDULE_MAX_AMOUNT: '5000',
  SLIP_RECORDER_ROLES: 'admin',
  COMPANY_NAME: '',
  MATCH_THRESHOLD: '',
  MIN_CONFIDENCE: '',
  MIN_EMAIL_CONFIDENCE: '',
  PRICE_TOLERANCE_PCT: '',
  MISSING_ABN_POLICY: '',
  ABR_GUID: '',
  MINUTES_PER_INVOICE: '',
  // The AI: off (tests use stand-ins); generous limits, so tests check answers, not how
  // fast this machine is (the tests of timeouts set their own). No reasoning effort.
  GROQ_API_KEY: '',
  GROQ_MODEL: '',
  GROQ_VISION_MODEL: '',
  // No re-read of its own during a test: the tests of the queue run it themselves.
  AI_RETRY_DELAYS_SECONDS: '900,900,900,900,900',
  GROQ_CLASSIFY_REASONING_EFFORT: '',
  ORCHESTRATOR_BUDGET_SECONDS: '120',
  ORCHESTRATOR_STEP_SECONDS: '60',
  ORCHESTRATOR_RUN_SECONDS: '',
  ORCHESTRATOR_LEASE_SECONDS: '',
  // Email: nothing is sent.
  SUPPLIER_EMAIL_MODE: '',
  SUPPLIER_EMAIL_FROM: '',
  AP_REPLY_TO: '',
  TEST_EMAIL_RECIPIENT: '',
  ALERT_EMAILS: '',
  ALERT_FROM: '',
  RESEND_API_KEY: '',
  SMTP_HOST: '',
  SMTP_PORT: '',
  SMTP_SECURE: '',
  SMTP_USER: '',
  SMTP_PASS: '',
  // Payments and the simulated bank.
  BUSINESS_DAYS: '',
  BANK_HOLIDAYS: '',
  BANK_TIMEOUT_MS: '',
  PAYMENT_CUTOFF: '',
  PAYMENT_DEFAULT_TIME: '',
  SIM_BANK_BSB_PREFIX: '',
  SIM_BANK_DELAYED_SECONDS: '',
  VERCEL: '', // not on Vercel: background work runs (services/reread.js)
  SIM_BANK_DELAY_SECONDS: '',
  SIM_BANK_OPENING_BALANCE: '',
  SIM_BANK_TEMPORARY_FAILURES: '',
  // Mailbox ingestion: off unless a test configures it.
  INGESTION_PROVIDERS: '',
  INGESTION_ENCRYPTION_KEY: '',
  INGESTION_REDIRECT_BASE: '',
  INGESTION_ALLOWED_SENDERS: '',
  INGESTION_BUDGET_SECONDS: '',
  INGESTION_LOOKBACK_DAYS: '',
  INGESTION_MAX_ATTACHMENT_MB: '',
  INGESTION_MAX_ATTEMPTS: '',
  INGESTION_MAX_PER_RUN: '',
  INGESTION_POLL_MINUTES: '',
  GMAIL_CLIENT_ID: '',
  GMAIL_CLIENT_SECRET: '',
  GMAIL_LABEL: '',
  GMAIL_QUERY: '',
  OUTLOOK_CLIENT_ID: '',
  OUTLOOK_CLIENT_SECRET: '',
  OUTLOOK_FOLDER: '',
  OUTLOOK_TENANT: '',
});

/** Apply the test settings, then a test's own (`extra`). */
export function isolateEnv(extra = {}) {
  Object.assign(process.env, TEST_SETTINGS, extra);
}

isolateEnv();
