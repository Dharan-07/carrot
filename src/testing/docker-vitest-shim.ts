export interface RunnerScriptBundle {
  "register.mjs": string;
  "loader.mjs": string;
  "vitest-shim.mjs": string;
  "run.mjs": string;
}

const REGISTER_MJS = `import { register } from "node:module";
register("./loader.mjs", import.meta.url);
`;

const LOADER_MJS = `import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const SHIM_URL = new URL("./vitest-shim.mjs", import.meta.url).href;
const WORKSPACE_DIR = "/workspace";
const OVERLAY_DIR = "/carrot-stage/overlay";
const TS_EXTS = [".ts", ".tsx", ".mts", ".cts"];
const JS_EXTS = [".js", ".mjs", ".cjs"];

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function tryFindInRoot(rootDir, relPath) {
  const cleanRel = relPath.replace(/^\\/+/, "");
  if (!cleanRel || cleanRel.split("/").includes("..")) {
    return null;
  }
  const direct = rootDir + "/" + cleanRel;
  if (isFile(direct)) {
    return direct;
  }
  const stem = cleanRel.replace(/\\.(m|c)?(js|ts)x?$/i, "");
  for (const ext of TS_EXTS) {
    const p = rootDir + "/" + stem + ext;
    if (isFile(p)) return p;
  }
  for (const ext of JS_EXTS) {
    const p = rootDir + "/" + stem + ext;
    if (isFile(p)) return p;
  }
  for (const ext of [...TS_EXTS, ...JS_EXTS]) {
    const p = rootDir + "/" + cleanRel + "/index" + ext;
    if (isFile(p)) return p;
  }
  return null;
}

function extractWorkspaceRelPath(absPath) {
  const norm = absPath.replaceAll("\\\\", "/");
  if (norm === WORKSPACE_DIR) return "";
  if (norm.startsWith(WORKSPACE_DIR + "/")) {
    return norm.slice((WORKSPACE_DIR + "/").length);
  }
  if (norm === OVERLAY_DIR) return "";
  if (norm.startsWith(OVERLAY_DIR + "/")) {
    return norm.slice((OVERLAY_DIR + "/").length);
  }
  return null;
}

function resolveOverlayOrWorkspace(relPath) {
  if (!relPath) return null;
  const fromOverlay = existsSync(OVERLAY_DIR) ? tryFindInRoot(OVERLAY_DIR, relPath) : null;
  if (fromOverlay) return pathToFileURL(fromOverlay).href;
  const fromWorkspace = tryFindInRoot(WORKSPACE_DIR, relPath);
  if (fromWorkspace) return pathToFileURL(fromWorkspace).href;
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "vitest") {
    return { url: SHIM_URL, shortCircuit: true };
  }

  const isPathLike =
    specifier.startsWith(".") ||
    specifier.startsWith(WORKSPACE_DIR + "/") ||
    specifier.startsWith(OVERLAY_DIR + "/") ||
    specifier.startsWith("file://");

  if (isPathLike && (context.parentURL?.startsWith("file:") || specifier.startsWith("file:"))) {
    const targetUrl = specifier.startsWith("file:")
      ? new URL(specifier)
      : new URL(specifier, context.parentURL);
    const rel = extractWorkspaceRelPath(fileURLToPath(targetUrl));
    if (rel !== null && !rel.startsWith("node_modules/")) {
      const foundUrl = resolveOverlayOrWorkspace(rel);
      if (foundUrl) {
        return { url: foundUrl, shortCircuit: true };
      }
    }
  }

  let effectiveContext = context;
  if (
    !isPathLike &&
    !specifier.startsWith("node:") &&
    !specifier.startsWith("data:") &&
    context.parentURL?.startsWith("file://" + OVERLAY_DIR + "/")
  ) {
    const parentRel = extractWorkspaceRelPath(fileURLToPath(context.parentURL));
    if (parentRel !== null) {
      effectiveContext = {
        ...context,
        parentURL: pathToFileURL(WORKSPACE_DIR + "/" + parentRel).href
      };
    }
  }

  return nextResolve(specifier, effectiveContext);
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("file:") && /\\.(m|c)?ts(x)?$/i.test(url)) {
    const source = await readFile(fileURLToPath(url), "utf8");
    const js = stripTypeScriptTypes(source, { mode: "transform" });
    return { format: "module", source: js, shortCircuit: true };
  }
  return nextLoad(url, context);
}
`;

const VITEST_SHIM_MJS = `import assert from "node:assert/strict";
import test, {
  describe,
  it,
  before as beforeAll,
  after as afterAll,
  beforeEach,
  afterEach
} from "node:test";

export { describe, it, test, beforeAll, afterAll, beforeEach, afterEach };

const allMocks = new Set();
const stubbedGlobals = new Map();

function isMatcherObj(v) {
  return v && typeof v === "object" && typeof v.__carrotMatch === "function";
}

function deepMatch(actual, expected) {
  if (isMatcherObj(expected)) {
    return expected.__carrotMatch(actual);
  }
  if (Object.is(actual, expected)) {
    return true;
  }
  if (actual === null || expected === null || typeof actual !== "object" || typeof expected !== "object") {
    return false;
  }
  if (expected instanceof RegExp) {
    return actual instanceof RegExp && expected.source === actual.source && expected.flags === actual.flags;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    return expected.every((el, idx) => deepMatch(actual[idx], el));
  }
  if (Array.isArray(actual)) return false;
  const expKeys = Object.keys(expected).filter((k) => expected[k] !== undefined);
  const actKeys = Object.keys(actual).filter((k) => actual[k] !== undefined);
  if (expKeys.length !== actKeys.length) return false;
  return expKeys.every((k) => Object.prototype.hasOwnProperty.call(actual, k) && deepMatch(actual[k], expected[k]));
}

function partialMatch(actual, subset) {
  if (isMatcherObj(subset)) {
    return subset.__carrotMatch(actual);
  }
  if (Object.is(actual, subset)) return true;
  if (subset === null || typeof subset !== "object") return false;
  if (actual === null || typeof actual !== "object") return false;
  if (Array.isArray(subset)) {
    return Array.isArray(actual) && subset.every((el, idx) => partialMatch(actual[idx], el));
  }
  return Object.keys(subset).every((k) => partialMatch(actual[k], subset[k]));
}

function createMockFn(defaultImpl) {
  let impl = defaultImpl;
  const onceImpls = [];
  const calls = [];
  const results = [];

  const mockFn = function (...args) {
    calls.push(args);
    const activeImpl = onceImpls.length > 0 ? onceImpls.shift() : impl;
    try {
      const value = activeImpl ? activeImpl.apply(this, args) : undefined;
      results.push({ type: "return", value });
      return value;
    } catch (err) {
      results.push({ type: "throw", value: err });
      throw err;
    }
  };

  mockFn._isMockFunction = true;
  mockFn.mock = { calls, results };
  mockFn.mockImplementation = (fn) => { impl = fn; return mockFn; };
  mockFn.mockImplementationOnce = (fn) => { onceImpls.push(fn); return mockFn; };
  mockFn.mockReturnValue = (val) => { impl = () => val; return mockFn; };
  mockFn.mockReturnValueOnce = (val) => { onceImpls.push(() => val); return mockFn; };
  mockFn.mockResolvedValue = (val) => { impl = async () => val; return mockFn; };
  mockFn.mockResolvedValueOnce = (val) => { onceImpls.push(async () => val); return mockFn; };
  mockFn.mockRejectedValue = (err) => { impl = async () => { throw err; }; return mockFn; };
  mockFn.mockRejectedValueOnce = (err) => { onceImpls.push(async () => { throw err; }); return mockFn; };
  mockFn.mockClear = () => { calls.length = 0; results.length = 0; return mockFn; };
  mockFn.mockReset = () => { calls.length = 0; results.length = 0; onceImpls.length = 0; impl = undefined; return mockFn; };
  mockFn.mockRestore = () => { mockFn.mockReset(); };
  mockFn.mockName = () => mockFn;

  allMocks.add(mockFn);
  return mockFn;
}

export const vi = {
  fn: (impl) => createMockFn(impl),
  spyOn: (obj, key) => {
    const orig = obj[key];
    const spy = createMockFn(typeof orig === "function" ? orig.bind(obj) : undefined);
    obj[key] = spy;
    spy.mockRestore = () => {
      obj[key] = orig;
    };
    return spy;
  },
  stubGlobal: (name, value) => {
    if (!stubbedGlobals.has(name)) {
      stubbedGlobals.set(name, { existed: Object.prototype.hasOwnProperty.call(globalThis, name), value: globalThis[name] });
    }
    globalThis[name] = value;
  },
  unstubAllGlobals: () => {
    for (const [name, prev] of stubbedGlobals.entries()) {
      if (prev.existed) globalThis[name] = prev.value;
      else delete globalThis[name];
    }
    stubbedGlobals.clear();
  },
  clearAllMocks: () => { for (const m of allMocks) m.mockClear(); },
  resetAllMocks: () => { for (const m of allMocks) m.mockReset(); },
  restoreAllMocks: () => { for (const m of allMocks) m.mockRestore(); },
  mock: () => {
    throw new Error("vi.mock() is not supported in isolated Docker pure-Node ESM runner; pass dependencies via injection or test pure functions directly.");
  },
  useFakeTimers: () => {},
  useRealTimers: () => {}
};

function makeMatchers(actual, negated = false) {
  const check = (cond, msg) => {
    if (negated ? cond : !cond) {
      assert.fail(negated ? "Expected NOT: " + msg : msg);
    }
  };

  const api = {
    get not() {
      return makeMatchers(actual, !negated);
    },
    get resolves() {
      return new Proxy({}, {
        get(_t, prop) {
          return async (...args) => {
            const val = await Promise.resolve(actual);
            return makeMatchers(val, negated)[prop](...args);
          };
        }
      });
    },
    get rejects() {
      return new Proxy({}, {
        get(_t, prop) {
          return async (...args) => {
            let caught;
            let threw = false;
            try {
              await Promise.resolve(actual);
            } catch (e) {
              caught = e;
              threw = true;
            }
            if (!negated && !threw) {
              assert.fail("Expected promise to reject, but it resolved");
            }
            if (negated && threw && prop === "toThrow") {
              assert.fail("Expected promise not to reject");
            }
            if (prop === "toThrow" || prop === "toThrowError") {
              return makeMatchers(() => { if (threw) throw caught; }, negated).toThrow(...args);
            }
            return makeMatchers(caught, negated)[prop](...args);
          };
        }
      });
    },
    toBe: (expected) => check(Object.is(actual, expected), \`expected \${JSON.stringify(actual)} to be \${JSON.stringify(expected)}\`),
    toEqual: (expected) => check(deepMatch(actual, expected), \`expected \${JSON.stringify(actual)} to equal \${JSON.stringify(expected)}\`),
    toStrictEqual: (expected) => check(deepMatch(actual, expected), \`expected \${JSON.stringify(actual)} to strictly equal \${JSON.stringify(expected)}\`),
    toMatchObject: (subset) => check(partialMatch(actual, subset), \`expected \${JSON.stringify(actual)} to match object \${JSON.stringify(subset)}\`),
    toContain: (item) => {
      const ok = typeof actual === "string"
        ? actual.includes(item)
        : Array.isArray(actual) || actual instanceof Set
          ? [...actual].includes(item)
          : false;
      check(ok, \`expected \${JSON.stringify(actual)} to contain \${JSON.stringify(item)}\`);
    },
    toHaveLength: (len) => check(actual?.length === len, \`expected length \${actual?.length} to be \${len}\`),
    toMatch: (pattern) => {
      const ok = typeof actual === "string" && (pattern instanceof RegExp ? pattern.test(actual) : actual.includes(String(pattern)));
      check(ok, \`expected \${JSON.stringify(actual)} to match \${pattern}\`);
    },
    toBeTruthy: () => check(Boolean(actual), \`expected \${JSON.stringify(actual)} to be truthy\`),
    toBeFalsy: () => check(!actual, \`expected \${JSON.stringify(actual)} to be falsy\`),
    toBeNull: () => check(actual === null, \`expected \${JSON.stringify(actual)} to be null\`),
    toBeUndefined: () => check(actual === undefined, \`expected \${JSON.stringify(actual)} to be undefined\`),
    toBeDefined: () => check(actual !== undefined, \`expected value to be defined\`),
    toBeNaN: () => check(Number.isNaN(actual), \`expected \${actual} to be NaN\`),
    toBeGreaterThan: (n) => check(actual > n, \`expected \${actual} > \${n}\`),
    toBeGreaterThanOrEqual: (n) => check(actual >= n, \`expected \${actual} >= \${n}\`),
    toBeLessThan: (n) => check(actual < n, \`expected \${actual} < \${n}\`),
    toBeLessThanOrEqual: (n) => check(actual <= n, \`expected \${actual} <= \${n}\`),
    toBeCloseTo: (n, digits = 2) => check(Math.abs(actual - n) < Math.pow(10, -digits) / 2, \`expected \${actual} close to \${n}\`),
    toBeInstanceOf: (ctor) => check(actual instanceof ctor, \`expected value to be instance of \${ctor?.name}\`),
    toHaveProperty: (key, val) => {
      const parts = String(key).split(".");
      let cur = actual;
      let has = true;
      for (const p of parts) {
        if (cur == null || !(p in Object(cur))) { has = false; break; }
        cur = cur[p];
      }
      const ok = arguments.length >= 2 ? has && deepMatch(cur, val) : has;
      check(ok, \`expected object to have property \${key}\`);
    },
    toThrow: (expected) => {
      let threw = false;
      let err;
      try {
        actual();
      } catch (e) {
        threw = true;
        err = e;
      }
      if (!threw) {
        check(false, "expected function to throw");
        return;
      }
      if (expected === undefined) {
        check(true, "expected function not to throw");
        return;
      }
      if (typeof expected === "function") {
        check(err instanceof expected, \`expected error to be instance of \${expected.name}\`);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const ok = expected instanceof RegExp ? expected.test(msg) : msg.includes(String(expected));
      check(ok, \`expected error "\${msg}" to match \${expected}\`);
    },
    toContainEqual: (item) => {
      const arr = Array.isArray(actual) || actual instanceof Set ? [...actual] : [];
      const ok = arr.some((el) => deepMatch(el, item));
      check(ok, \`expected \${JSON.stringify(actual)} to contain equal \${JSON.stringify(item)}\`);
    },
    toHaveBeenCalled: () => check((actual?.mock?.calls?.length ?? 0) > 0, "expected mock to have been called"),
    toHaveBeenCalledTimes: (n) => check((actual?.mock?.calls?.length ?? 0) === n, \`expected \${actual?.mock?.calls?.length} calls, got \${n}\`),
    toHaveBeenCalledWith: (...args) => {
      const calls = actual?.mock?.calls ?? [];
      const ok = calls.some((c) => c.length === args.length && args.every((a, i) => deepMatch(c[i], a)));
      check(ok, \`expected mock to have been called with \${JSON.stringify(args)}\`);
    },
    toHaveBeenNthCalledWith: (nth, ...args) => {
      const calls = actual?.mock?.calls ?? [];
      const call = calls[nth - 1];
      const ok = Array.isArray(call) && call.length === args.length && args.every((a, i) => deepMatch(call[i], a));
      check(ok, \`expected mock call #\${nth} to be \${JSON.stringify(args)}, got \${JSON.stringify(call)}\`);
    },
    toHaveBeenLastCalledWith: (...args) => {
      const calls = actual?.mock?.calls ?? [];
      const call = calls[calls.length - 1];
      const ok = Array.isArray(call) && call.length === args.length && args.every((a, i) => deepMatch(call[i], a));
      check(ok, \`expected last mock call to be \${JSON.stringify(args)}, got \${JSON.stringify(call)}\`);
    },
    toBeTypeOf: (expectedType) => check(typeof actual === expectedType, \`expected typeof \${JSON.stringify(actual)} to be \${expectedType}\`),
    toHaveReturned: () => check((actual?.mock?.results ?? []).some((r) => r.type === "return"), "expected mock to have returned"),
    toHaveReturnedTimes: (n) => {
      const count = (actual?.mock?.results ?? []).filter((r) => r.type === "return").length;
      check(count === n, \`expected mock to have returned \${n} times, got \${count}\`);
    },
    toHaveReturnedWith: (expected) => {
      const ok = (actual?.mock?.results ?? []).some((r) => r.type === "return" && deepMatch(r.value, expected));
      check(ok, \`expected mock to have returned with \${JSON.stringify(expected)}\`);
    }
  };
  api.toThrowError = api.toThrow;
  return api;
}

export function expect(actual) {
  return makeMatchers(actual, false);
}

expect.any = (ctor) => ({
  __carrotMatch: (val) => {
    if (ctor === String) return typeof val === "string";
    if (ctor === Number) return typeof val === "number";
    if (ctor === Boolean) return typeof val === "boolean";
    if (ctor === Function) return typeof val === "function";
    return val instanceof ctor;
  }
});
expect.anything = () => ({ __carrotMatch: (val) => val !== null && val !== undefined });
expect.stringContaining = (sub) => ({ __carrotMatch: (val) => typeof val === "string" && val.includes(sub) });
expect.objectContaining = (sub) => ({ __carrotMatch: (val) => partialMatch(val, sub) });
expect.arrayContaining = (sub) => ({
  __carrotMatch: (val) => Array.isArray(val) && sub.every((s) => val.some((v) => deepMatch(v, s)))
});
`;

const RUN_MJS = `import { existsSync } from "node:fs";
import { run } from "node:test";
import { resolve } from "node:path";

const testFile = process.argv[2];
if (!testFile) {
  console.error("Missing test file argument");
  process.exit(1);
}

const cleanRel = testFile.replaceAll("\\\\", "/").replace(/^\\.\\//, "").replace(/^\\/+/, "");
const stagedFile = "/carrot-stage/overlay/" + cleanRel;
const absTest = existsSync(stagedFile) ? stagedFile : resolve(testFile);
const assertionResults = [];
let passedCount = 0;
let failedCount = 0;

function formatErr(details) {
  const err = details?.error;
  if (!err) return "Test failed";
  const cause = err.cause ?? err;
  return cause?.stack || cause?.message || String(cause);
}

const stream = run({ files: [absTest], isolation: "none" });

stream.on("test:pass", (ev) => {
  if (ev.details?.type === "suite") return;
  passedCount++;
  assertionResults.push({
    fullName: ev.name,
    title: ev.name,
    status: "passed",
    failureMessages: []
  });
});

stream.on("test:fail", (ev) => {
  if (ev.details?.type === "suite" && ev.details?.error?.code !== "ERR_TEST_FAILURE") {
    return;
  }
  failedCount++;
  assertionResults.push({
    fullName: ev.name,
    title: ev.name,
    status: "failed",
    failureMessages: [formatErr(ev.details)]
  });
});

await new Promise((resolveDone) => {
  stream.on("end", resolveDone);
  stream.resume();
});

const totalTests = passedCount + failedCount;
const report = {
  success: failedCount === 0 && totalTests > 0,
  numTotalTests: totalTests,
  numPassedTests: passedCount,
  numFailedTests: failedCount,
  testResults: [
    {
      name: testFile,
      assertionResults
    }
  ]
};

process.stdout.write(JSON.stringify(report) + "\\n");
process.exit(report.success ? 0 : 1);
`;

export function getDockerRunnerBundle(): RunnerScriptBundle {
  return {
    "register.mjs": REGISTER_MJS,
    "loader.mjs": LOADER_MJS,
    "vitest-shim.mjs": VITEST_SHIM_MJS,
    "run.mjs": RUN_MJS
  };
}
