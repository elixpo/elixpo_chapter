import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveConfig } from "../src/config/config.js";
import { createAuthProvider } from "../src/config/providerFactory.js";

test("production defaults separate Accounts auth from the Blogs resource API", () => {
  const config = resolveConfig({ env: {} });
  assert.equal(config.accountsBaseUrl, "https://accounts.elixpo.com");
  assert.equal(config.apiBaseUrl, "https://blogs.elixpo.com");
  assert.equal(config.audience, "blogs.elixpo.com");
  assert.equal(config.authProvider, "elixpo");
  assert.doesNotMatch(config.apiBaseUrl, /api\.lixblogs\.com/);
});

test("mock provider requires an explicit non-production environment", () => {
  const production = resolveConfig({
    flags: { authProvider: "mock" },
    env: {},
  });
  assert.throws(() => createAuthProvider(production), /cannot run in production/);

  const development = resolveConfig({
    flags: { env: "development", authProvider: "mock" },
    env: {},
  });
  assert.equal(createAuthProvider(development).providerId, "mock");
});

test("known environments resolve to their expected client and provider defaults", () => {
  const expected = {
    development: {
      clientId: "lixblogs-cli-dev",
      audience: "localhost",
      authProvider: "mock",
    },
    staging: {
      clientId: "lixblogs-cli-staging",
      audience: "staging.blogs.elixpo.com",
      authProvider: "mock",
    },
    production: {
      clientId: "lixblogs-cli-prod",
      audience: "blogs.elixpo.com",
      authProvider: "elixpo",
    },
    test: {
      clientId: "lixblogs-cli-dev",
      audience: "localhost",
      authProvider: "mock",
    },
  };

  for (const [name, exp] of Object.entries(expected)) {
    const config = resolveConfig({ flags: { env: name }, env: {} });
    assert.equal(config.environment, name);
    assert.equal(config.clientId, exp.clientId);
    assert.equal(config.audience, exp.audience);
    assert.equal(config.authProvider, exp.authProvider);
  }
});

test("unknown --env or LIXBLOGS_ENV values fail immediately with valid options", () => {
  assert.throws(
    () => resolveConfig({ flags: { env: "prod" }, env: {} }),
    /Unknown environment "prod".*development.*staging.*production.*test/
  );

  assert.throws(
    () => resolveConfig({ env: { LIXBLOGS_ENV: "Production" } }),
    /Unknown environment "Production".*development.*staging.*production.*test/
  );
});

test("no unknown environment can yield the mock provider with the production client ID", () => {
  for (const badEnv of ["prod", "Production", "prd", "", "toString", "__proto__"]) {
    assert.throws(
      () => resolveConfig({ flags: { env: badEnv }, env: {} }),
      /Unknown environment/
    );
    assert.throws(
      () => resolveConfig({ env: { LIXBLOGS_ENV: badEnv } }),
      /Unknown environment/
    );
  }
});
