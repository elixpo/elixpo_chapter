/**
 * ScenePersistence — environment-agnostic building blocks for fast local
 * scene saves/loads. The app (src/hooks/useAutoSave.js) wires these to
 * IndexedDB + localStorage; tests and the benchmark use in-memory stores.
 *
 * What makes the save path fast:
 *  - Dirty tracking: nothing is serialized when nothing changed.
 *  - Unchanged-skip: the last written JSON is kept per key; an identical
 *    snapshot is not compressed/written again.
 *  - Content-addressed assets: inline `data:` images (image hrefs and frame
 *    background images) are split out of the scene and stored once under
 *    their hash, so the body that gets rewritten on every edit stays small.
 *  - Async store (IndexedDB) stores the JSON body uncompressed: no LZ pass
 *    on the main thread. LZ is only used for the synchronous localStorage
 *    fallback (private mode / unload flush).
 *
 * The on-disk scene body is still a v1 `.lixjson` scene (with asset refs),
 * so a body can always be inlined back to the exact object `saveScene()`
 * produced. Legacy localStorage entries (`lzs:` + LZ, or raw JSON) remain
 * readable.
 */

export const ASSET_REF_PREFIX = 'lixasset:';
export const COMPRESSED_PREFIX = 'lzs:';
export const IDB_MARKER_PREFIX = 'idb:';
const DEFAULT_ASSET_MIN_LENGTH = 1024;
// The field that can hold an inline image, per shape type.
const ASSET_FIELDS = { image: 'href', frame: 'imageURL' };

// cyrb53 — fast, well-distributed 53-bit string hash. Not cryptographic;
// collisions only matter within one browser's asset cache and are guarded
// by also comparing lengths (hash + length in the id).
export function hashString(str, seed = 0) {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i += 1) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function assetIdFor(dataUrl) {
    return `${hashString(dataUrl)}-${dataUrl.length.toString(36)}`;
}

/**
 * `saveScene()` stamps `createdAt` on every call; strip it so two snapshots
 * of an unchanged canvas compare equal. The key is emitted before `shapes`
 * and a literal `,"createdAt":"` cannot occur inside an escaped string
 * value, so the first match is always the top-level key.
 */
export function comparableSceneJSON(json) {
    return json.replace(/,"createdAt":"[^"]*"/, '');
}

function isInlineAsset(value, minLength) {
    return typeof value === 'string' && value.startsWith('data:') && value.length >= minLength;
}

/** The shape's image field when it holds a `lixasset:` ref, else null. */
function assetRefField(shape) {
    const field = ASSET_FIELDS[shape?.type];
    const value = field && shape[field];
    return typeof value === 'string' && value.startsWith(ASSET_REF_PREFIX) ? field : null;
}

/**
 * Replace inline image data URLs with `lixasset:<id>` refs.
 * Returns a new scene object (input untouched) and the extracted assets.
 */
export function extractInlineAssets(scene, { minLength = DEFAULT_ASSET_MIN_LENGTH } = {}) {
    const assets = new Map();
    if (!scene || !Array.isArray(scene.shapes)) return { scene, assets };
    let changed = false;
    const shapes = scene.shapes.map((shape) => {
        const field = ASSET_FIELDS[shape?.type];
        if (!field || !isInlineAsset(shape[field], minLength)) return shape;
        const id = assetIdFor(shape[field]);
        assets.set(id, shape[field]);
        changed = true;
        return { ...shape, [field]: ASSET_REF_PREFIX + id };
    });
    return { scene: changed ? { ...scene, shapes } : scene, assets };
}

export function collectAssetRefs(scene) {
    const refs = new Set();
    for (const shape of scene?.shapes || []) {
        const field = assetRefField(shape);
        if (field) refs.add(shape[field].slice(ASSET_REF_PREFIX.length));
    }
    return refs;
}

/** Inline asset refs back into the scene (mutates and returns it). */
export function inlineAssets(scene, lookup) {
    const missing = [];
    for (const shape of scene?.shapes || []) {
        const field = assetRefField(shape);
        if (!field) continue;
        const id = shape[field].slice(ASSET_REF_PREFIX.length);
        const value = lookup(id);
        if (typeof value === 'string') shape[field] = value;
        else { missing.push(id); shape[field] = ''; }
    }
    return { scene, missing };
}

/** Tracks whether the canvas changed since the last successful save. */
export function createDirtyTracker() {
    let version = 0;
    let savedVersion = 0;
    return {
        markDirty() { version += 1; return version; },
        /** Mark clean up to `upTo` (the version captured before saving). */
        markClean(upTo = version) { savedVersion = Math.max(savedVersion, upTo); },
        isDirty() { return version !== savedVersion; },
        get version() { return version; },
    };
}

/**
 * Debounced, idle-scheduled save runner.
 *  schedule(): coalesce bursts; runs after `delay` ms of quiet, but never
 *              later than `maxWait` ms after the first change, in an idle
 *              callback when available.
 *  flush():    run immediately (sync) if anything is pending.
 */
export function createSaveScheduler({
    run,
    delay = 400,
    maxWait = 3000,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    requestIdle = typeof requestIdleCallback === 'function'
        ? (fn, opts) => requestIdleCallback(fn, opts) : null,
    cancelIdle = typeof cancelIdleCallback === 'function'
        ? (id) => cancelIdleCallback(id) : null,
} = {}) {
    let timer = null;
    let idleHandle = null;
    let firstPendingAt = 0;
    let pending = false;

    const clear = () => {
        if (timer !== null) { clearTimer(timer); timer = null; }
        if (idleHandle !== null && cancelIdle) { cancelIdle(idleHandle); }
        idleHandle = null;
    };

    const execute = () => {
        clear();
        if (!pending) return undefined;
        pending = false;
        firstPendingAt = 0;
        return run();
    };

    const fire = () => {
        timer = null;
        if (requestIdle) {
            idleHandle = requestIdle(() => { idleHandle = null; execute(); }, { timeout: 1000 });
        } else {
            execute();
        }
    };

    return {
        schedule() {
            const now = Date.now();
            if (!pending) firstPendingAt = now;
            pending = true;
            if (idleHandle !== null) return; // already queued for idle time
            if (timer !== null) clearTimer(timer);
            const waited = now - firstPendingAt;
            timer = setTimer(fire, Math.max(0, Math.min(delay, maxWait - waited)));
        },
        flush() { return execute(); },
        cancel() { pending = false; clear(); },
        get pending() { return pending; },
    };
}

/** localStorage-compatible in-memory storage (tests, benchmark, SSR). */
export function createMemoryStorage() {
    const map = new Map();
    return {
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => { map.set(key, String(value)); },
        removeItem: (key) => { map.delete(key); },
        key: (index) => Array.from(map.keys())[index] ?? null,
        get length() { return map.size; },
        clear: () => map.clear(),
    };
}

/** Map-backed async key/value store with the IndexedDB adapter's shape. */
export function createMemoryKV() {
    const map = new Map();
    return {
        async get(key) { return map.get(key); },
        async set(key, value) { map.set(key, value); },
        async delete(key) { map.delete(key); },
        async keys() { return Array.from(map.keys()); },
        _map: map,
    };
}

/** Parse a localStorage scene entry (legacy raw JSON or `lzs:` body). */
export function decodeStoredScene(raw, decompress) {
    if (!raw || raw.startsWith(IDB_MARKER_PREFIX)) return null;
    try {
        if (raw.startsWith(COMPRESSED_PREFIX)) {
            if (!decompress) return null;
            const text = decompress(raw.slice(COMPRESSED_PREFIX.length));
            return text ? JSON.parse(text) : null;
        }
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

/**
 * Synchronous localStorage scene store (fallback + unload flush).
 * Body: `lzs:` + LZ(JSON(scene with asset refs)). Assets: one entry per
 * content hash under `${assetPrefix}${id}`, written once.
 */
export function createLocalSceneStore({
    storage,
    compress,
    decompress,
    assetPrefix = 'lixsketch-asset-',
    assetMinLength = DEFAULT_ASSET_MIN_LENGTH,
} = {}) {
    const lastJSON = new Map();
    const encodeAsset = (value) => (compress ? COMPRESSED_PREFIX + compress(value) : value);
    const decodeAsset = (raw) => {
        if (raw == null) return undefined;
        if (raw.startsWith(COMPRESSED_PREFIX)) return decompress ? decompress(raw.slice(COMPRESSED_PREFIX.length)) : undefined;
        return raw;
    };

    return {
        /**
         * Write a scene. `json` may be passed when the caller already has
         * JSON.stringify(scene). Returns { skipped, bytes }.
         */
        write(key, scene, json = JSON.stringify(scene)) {
            const comparable = comparableSceneJSON(json);
            if (lastJSON.get(key) === comparable) return { skipped: true, bytes: 0, json };
            const { scene: stripped, assets } = extractInlineAssets(scene, { minLength: assetMinLength });
            for (const [id, value] of assets) {
                const assetKey = assetPrefix + id;
                if (storage.getItem(assetKey) == null) storage.setItem(assetKey, encodeAsset(value));
            }
            const bodyJSON = assets.size ? JSON.stringify(stripped) : json;
            const body = compress ? COMPRESSED_PREFIX + compress(bodyJSON) : bodyJSON;
            storage.setItem(key, body);
            lastJSON.set(key, comparable);
            return { skipped: false, bytes: body.length * 2, json };
        },
        read(key) {
            const scene = decodeStoredScene(storage.getItem(key), decompress);
            if (!scene) return null;
            inlineAssets(scene, (id) => decodeAsset(storage.getItem(assetPrefix + id)));
            return scene;
        },
        /** Last persisted snapshot for `key` (comparable form, createdAt stripped). */
        lastJSON(key) { return lastJSON.get(key) ?? null; },
        /** Remember `json` as already persisted under `key` (e.g. after a load). */
        remember(key, json) { lastJSON.set(key, comparableSceneJSON(json)); },
        forget(key) { lastJSON.delete(key); },
        /** Remove asset entries not referenced by any of `keepScenes`. */
        gcAssets(keepScenes = []) {
            const keep = new Set();
            for (const s of keepScenes) for (const id of collectAssetRefs(extractInlineAssets(s, { minLength: assetMinLength }).scene)) keep.add(id);
            const remove = [];
            for (let i = 0; i < storage.length; i += 1) {
                const k = storage.key(i);
                if (k && k.startsWith(assetPrefix) && !keep.has(k.slice(assetPrefix.length))) remove.push(k);
            }
            remove.forEach((k) => storage.removeItem(k));
            return remove.length;
        },
    };
}

/**
 * Async scene store over a key/value backend (IndexedDB in the app).
 * Records: `scene:<key>` → { json, savedAt, bytes }, `asset:<id>` → dataUrl.
 * The JSON body is stored uncompressed — IndexedDB has no 5 MB quota and
 * skipping LZ keeps saves off the critical path.
 */
export function createAsyncSceneStore({ kv, assetMinLength = DEFAULT_ASSET_MIN_LENGTH, now = () => Date.now() } = {}) {
    const lastJSON = new Map();
    const knownAssets = new Set();
    const keyGenerations = new Map();
    const keyLocks = new Map();
    const inFlightWrites = new Map();
    let generation = 0;
    let globalGeneration = 0;

    const isStale = (key, myGeneration) =>
        myGeneration < globalGeneration || keyGenerations.get(key) !== myGeneration;
    const staleResult = (json, myGeneration) =>
        ({ skipped: false, bytes: 0, json, savedAt: 0, generation: myGeneration, stale: true });
    const withKeyLock = (key, fn) => {
        const prev = keyLocks.get(key);
        const run = prev ? prev.then(fn, fn) : (async () => fn())();
        const tail = run.then(() => {}, () => {});
        keyLocks.set(key, tail);
        tail.finally(() => {
            if (keyLocks.get(key) === tail) keyLocks.delete(key);
        });
        return run;
    };

    return {
        get generation() { return generation; },
        bumpGeneration() {
            generation += 1;
            globalGeneration = generation;
            return generation;
        },
        async write(key, scene, json = JSON.stringify(scene)) {
            const comparable = comparableSceneJSON(json);
            if (lastJSON.get(key) === comparable && !inFlightWrites.get(key)) {
                return { skipped: true, bytes: 0, json, generation };
            }
            const myGeneration = ++generation;
            keyGenerations.set(key, myGeneration);
            inFlightWrites.set(key, (inFlightWrites.get(key) || 0) + 1);
            try {
                const { scene: stripped, assets } = extractInlineAssets(scene, { minLength: assetMinLength });
                for (const [id, value] of assets) {
                    if (isStale(key, myGeneration)) return staleResult(json, myGeneration);
                    if (knownAssets.has(id)) continue;
                    // eslint-disable-next-line no-await-in-loop
                    const existing = await kv.get(`asset:${id}`);
                    if (isStale(key, myGeneration)) return staleResult(json, myGeneration);
                    // eslint-disable-next-line no-await-in-loop
                    if (existing == null) await kv.set(`asset:${id}`, value);
                    knownAssets.add(id);
                }
                if (isStale(key, myGeneration)) return staleResult(json, myGeneration);
                const body = assets.size ? JSON.stringify(stripped) : json;
                return await withKeyLock(key, async () => {
                    if (isStale(key, myGeneration)) return staleResult(json, myGeneration);
                    if (lastJSON.get(key) === comparable) {
                        return { skipped: true, bytes: 0, json, generation: myGeneration, stale: false };
                    }
                    const savedAt = now();
                    await kv.set(`scene:${key}`, { json: body, savedAt, bytes: body.length });
                    if (isStale(key, myGeneration)) {
                        lastJSON.delete(key);
                        return { skipped: false, bytes: body.length, json, savedAt, generation: myGeneration, stale: true };
                    }
                    lastJSON.set(key, comparable);
                    return { skipped: false, bytes: body.length, json, savedAt, generation: myGeneration, stale: false };
                });
            } finally {
                const remaining = (inFlightWrites.get(key) || 1) - 1;
                if (remaining <= 0) inFlightWrites.delete(key);
                else inFlightWrites.set(key, remaining);
            }
        },
        async read(key) {
            const record = await kv.get(`scene:${key}`);
            if (!record || typeof record.json !== 'string') return null;
            let scene;
            try { scene = JSON.parse(record.json); } catch { return null; }
            const ids = collectAssetRefs(scene);
            const values = new Map();
            for (const id of ids) {
                // eslint-disable-next-line no-await-in-loop
                const value = await kv.get(`asset:${id}`);
                if (typeof value === 'string') { values.set(id, value); knownAssets.add(id); }
            }
            inlineAssets(scene, (id) => values.get(id));
            return { scene, savedAt: record.savedAt || 0, bytes: record.bytes || record.json.length };
        },
        async remove(key) {
            const myGeneration = ++generation;
            keyGenerations.set(key, myGeneration);
            lastJSON.delete(key);
            await withKeyLock(key, async () => {
                lastJSON.delete(key);
                await kv.delete(`scene:${key}`);
            });
        },
        lastJSON(key) { return lastJSON.get(key) ?? null; },
        remember(key, json) { lastJSON.set(key, comparableSceneJSON(json)); },
        forget(key) { lastJSON.delete(key); },
        /** Delete scenes not in `keepKeys` and assets they no longer reference. */
        async gc(keepKeys = []) {
            const keep = new Set(keepKeys.map((k) => `scene:${k}`));
            const keys = await kv.keys();
            const referenced = new Set();
            for (const k of keys) {
                if (!k.startsWith('scene:')) continue;
                if (!keep.has(k)) {
                    await kv.delete(k); // eslint-disable-line no-await-in-loop
                    // A later save must recreate the deleted record, even if unchanged.
                    lastJSON.delete(k.slice('scene:'.length));
                    continue;
                }
                const record = await kv.get(k); // eslint-disable-line no-await-in-loop
                try { for (const id of collectAssetRefs(JSON.parse(record.json))) referenced.add(id); } catch {}
            }
            let removed = 0;
            for (const k of keys) {
                if (k.startsWith('asset:') && !referenced.has(k.slice(6))) {
                    await kv.delete(k); // eslint-disable-line no-await-in-loop
                    knownAssets.delete(k.slice(6));
                    removed += 1;
                }
            }
            return removed;
        },
    };
}

/**
 * Cheap fingerprint used to skip redundant cloud uploads. Ignores the
 * per-snapshot `createdAt` stamp so an unchanged canvas fingerprints equal.
 */
export function sceneFingerprint(json) {
    const comparable = comparableSceneJSON(json);
    return `${hashString(comparable)}-${comparable.length.toString(36)}`;
}
