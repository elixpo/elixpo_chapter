import { RELEASE_PATH, RELEASE_SHA256 } from "../mock-sandbox.mjs";

// Where the browser tests run. Set BROWSER_PORT to run two copies side by side.
export const PORT = Number(process.env.BROWSER_PORT) || 3200;
export const MOCK_PORT = PORT + 1000;
export const STATE = "tests/browser/.state";

const mock = `http://127.0.0.1:${MOCK_PORT}`;
/** These win over .env.local, so a test never reaches a real service. */
export const ENV = {
  LOCAL_STATE: STATE,
  DEV_SKIP_AUTH: "true",
  NEXT_TELEMETRY_DISABLED: "1",
  APP_URL: `http://localhost:${PORT}`,
  CRON_SECRET: "local",
  POLLINATIONS_API_KEY: "local",
  POLLINATIONS_BASE_URL: mock,
  CLOUDINARY_BASE_URL: mock,
  PAGES_BASE_URL: mock,
  CLOUDINARY_CLOUD_NAME: "platform",
  CLOUDINARY_API_KEY: "key",
  CLOUDINARY_API_SECRET: "platform-secret",
  CLOUDINARY_OAUTH_CLIENT_ID: "client",
  CLOUDINARY_OAUTH_CLIENT_SECRET: "client-secret",
  CLOUDINARY_CONNECTION_ENCRYPTION_KEY: "local",
  CONNECTOR_ENCRYPTION_KEY: "local",
  LIXBLOGS_BASE_URL: mock,
  SANDBOXES: "on",
  SANDBOX_BASE_URL: mock,
  CRUMB_RELEASE_URL: `${mock}${RELEASE_PATH}`,
  CRUMB_RELEASE_SHA256: RELEASE_SHA256,
  GITHUB_API_URL: `${mock}/github`,
};
