interface CloudflareEnv {
  DB: D1Database;
  KV: KVNamespace;
  ASSETS: Fetcher;
  /** Running turns. Only bound where worker/index.ts is the entry. */
  TURNS?: DurableObjectNamespace;
  APP_URL?: string;
  CORS_ORIGIN?: string;
  POLLINATIONS_API_KEY?: string;
  POLLINATIONS_BASE_URL?: string;
  NEXT_PUBLIC_ELIXPO_ACCOUNTS_CLIENT_ID?: string;
  NEXT_PUBLIC_ELIXPO_ACCOUNTS_BASE_URL?: string;
  ELIXPO_OAUTH_CLIENT_SECRET?: string;
  ELIXPO_ACCOUNTS_WEBHOOK_SECRET?: string;
  ELIXPO_PAY_API_KEY?: string;
  ELIXPO_PAY_BASE_URL?: string;
  ELIXPO_PAY_WEBHOOK_SECRET?: string;
  ELIXPO_PAY_CREDITS_API_KEY?: string;
  ELIXPO_PAY_CREDITS_WEBHOOK_SECRET?: string;
  MAILS_SIGNING_SECRET?: string;
  MAILS_WELCOME_URL?: string;
  /** Optional. Without it, scheduled tasks do not offer an email. */
  MAILS_TASK_URL?: string;
  /** Encrypts connected apps. Falls back to the Cloudinary connection key. */
  CONNECTOR_ENCRYPTION_KEY?: string;
  LIXBLOGS_BASE_URL?: string;
  LIXBLOGS_OAUTH_CLIENT_ID?: string;
  CRON_SECRET?: string;
  /** "on" once the Pollinations key may rent sandboxes. */
  SANDBOXES?: string;
  /** E2B templates, when not the usual one. */
  SANDBOX_PYTHON_TEMPLATE?: string;
  SANDBOX_CODE_TEMPLATE?: string;
  /** For tests: where to reach a sandbox, the release of Crumb to install, and GitHub's API. */
  SANDBOX_BASE_URL?: string;
  CRUMB_RELEASE_URL?: string;
  CRUMB_RELEASE_SHA256?: string;
  GITHUB_API_URL?: string;
  /** Another host for published pages that run code (docs/PUBLISHING.md). */
  PUBLISHED_ORIGIN?: string;
  MODERATION_SECRET?: string;
  CLOUDINARY_CLOUD_NAME?: string;
  CLOUDINARY_API_KEY?: string;
  CLOUDINARY_API_SECRET?: string;
  CLOUDINARY_OAUTH_CLIENT_ID?: string;
  CLOUDINARY_OAUTH_CLIENT_SECRET?: string;
  CLOUDINARY_CONNECTION_ENCRYPTION_KEY?: string;
  CLOUDINARY_BASE_URL?: string;
  /** Local only: answers for every web page. */
  PAGES_BASE_URL?: string;
}
