// Cache key regression tests for /snapshot and /api/snapshot.
// caches.default and fetch are stubbed; no network access required. Run with `npm test`.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import worker from "../src/index.ts";

const ENV = {
  ELIXPO_GITHUB_CONTROL_REPO: "elixpo/agent.elixpo",
};

interface CacheStub {
  cache: {
    match: (key: Request | string) => Promise<Response | undefined>;
    put: (key: Request | string, response: Response) => Promise<void>;
  };
  matchKeys: Request[];
  putKeys: Request[];
}

function createCacheStub(): CacheStub {
  const store = new Map<string, Response>();
  const matchKeys: Request[] = [];
  const putKeys: Request[] = [];

  const keyFor = (input: Request | string) => {
    const req = typeof input === "string" ? new Request(input) : input;
    return { req, id: req.url };
  };

  return {
    cache: {
      async match(input) {
        const { req, id } = keyFor(input);
        matchKeys.push(req);
        const hit = store.get(id);
        return hit ? hit.clone() : undefined;
      },
      async put(input, response) {
        const { req, id } = keyFor(input);
        putKeys.push(req);
        store.set(id, response.clone());
      },
    },
    matchKeys,
    putKeys,
  };
}

function stubGitHubFetch() {
  const urls: string[] = [];
  mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/actions/runs")) return Response.json({ workflow_runs: [] });
    if (url.includes("/issues?") || url.includes("/pulls?") || url.includes("/commits?")) return Response.json([]);
    if (url.includes("/contents/state/")) return new Response("not found", { status: 404 });
    return Response.json({
      full_name: "elixpo/agent.elixpo",
      html_url: "https://github.com/elixpo/agent.elixpo",
      default_branch: "main",
      owner: { login: "elixpo", avatar_url: "" },
    });
  });
  return urls;
}

async function callWorker(request: Request) {
  const pending: Promise<unknown>[] = [];
  const response = await worker.fetch(
    request,
    ENV as never,
    { waitUntil: (promise: Promise<unknown>) => pending.push(promise) } as never,
  );
  await Promise.all(pending);
  return response;
}

describe("dashboard-api snapshot cache key", () => {
  const originalCachesDescriptor = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let cacheStub: CacheStub;

  beforeEach(() => {
    cacheStub = createCacheStub();
    Object.defineProperty(globalThis, "caches", {
      value: { default: cacheStub.cache },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    mock.restoreAll();
    if (originalCachesDescriptor) {
      Object.defineProperty(globalThis, "caches", originalCachesDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "caches");
    }
  });

  test("reuses one fixed cache key across query strings, headers, and both snapshot paths", async () => {
    const githubCalls = stubGitHubFetch();

    const first = await callWorker(
      new Request("https://agent.elixpo.com/api/snapshot?bust=1", {
        headers: { "x-custom": "one", accept: "application/json" },
      }),
    );
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    const initialCallCount = githubCalls.length;
    assert.ok(initialCallCount > 0, "expected initial request to fetch from GitHub");

    const second = await callWorker(
      new Request("https://agent.elixpo.com/api/snapshot?bust=2&ts=999", {
        headers: { "x-custom": "two", authorization: "Bearer ignored", "cache-control": "no-cache" },
      }),
    );
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), firstBody);
    assert.equal(githubCalls.length, initialCallCount, "different query string should hit cache without calling GitHub");

    const third = await callWorker(
      new Request("https://other.workers.dev/snapshot?foo=bar", {
        headers: { "x-another": "three" },
      }),
    );
    assert.equal(third.status, 200);
    assert.deepEqual(await third.json(), firstBody);
    assert.equal(githubCalls.length, initialCallCount, "/snapshot with query string should share the same cache entry");

    assert.equal(cacheStub.putKeys.length, 1);
    assert.equal(cacheStub.matchKeys.length, 3);
    for (const key of [...cacheStub.putKeys, ...cacheStub.matchKeys]) {
      assert.equal(key.url, "https://agent.elixpo.com/api/snapshot");
      assert.deepEqual([...key.headers.entries()], []);
    }
  });
});
