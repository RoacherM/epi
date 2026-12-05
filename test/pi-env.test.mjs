// Dogfood D63 (src/pi-env.ts, docs/cli-design.md §2.1): the PI_* variables a user set for their
// own Pi never change paco; Paco's own PACO_* names reach Pi instead. Observed from inside real paco
// runs through Pi's own code paths (model network policy, pi-tui capability detection, the Pi
// version read at import time, the managed fd directory), not by reading Paco's table back.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { isolatePiEnvironment, PI_ENV_RULES } from "../dist/pi-env.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const probeExtension = fileURLToPath(new URL("./fixtures/pi-env-probe-extension.mjs", import.meta.url));
const findExtension = fileURLToPath(new URL("./fixtures/faux-find-tool.mjs", import.meta.url));
const networkGuard = fileURLToPath(new URL("./fixtures/network-guard.mjs", import.meta.url));

function fixture(t, extensions) {
  const root = mkdtempSync(join(tmpdir(), "paco-pi-env-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, ".paco"), { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(home, ".paco", "paco.json"), JSON.stringify({ version: 1, extensions }));
  return { root, home, project, pacoHome: join(home, ".paco") };
}

/** `paco -p hi` with the probe's faux model. Runs without PACO_OFFLINE are deliberately online, so
 * network-guard.mjs refuses (and records) the main thread's fetch and TCP/TLS connects; every test
 * asserts which ones there were. */
function runProbe(t, env) {
  const f = fixture(t, [probeExtension]);
  const probeOut = join(f.root, "probe.json");
  const guardOut = join(f.root, "network.txt");
  const result = spawnSync(
    process.execPath,
    ["--import", networkGuard, cliPath, "--no-project", "--model", "paco-env-probe/probe", "-p", "hi"],
    {
      cwd: f.project,
      env: {
        PATH: process.env.PATH,
        HOME: f.home,
        PACO_HOME: f.pacoHome,
        PACO_PI_ENV_PROBE_OUT: probeOut,
        PACO_NETWORK_GUARD_OUT: guardOut,
        ...env,
      },
      input: "",
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  // An online run asks every registered provider for its model list (decision MG2): for the bundled
  // Magpie that is one connection to its loopback gateway. Nothing else may connect.
  assert.equal(
    existsSync(guardOut) ? readFileSync(guardOut, "utf8") : "",
    env.PACO_OFFLINE === undefined ? "connect 127.0.0.1:3425\n" : "",
    "an unexpected connection was attempted",
  );
  return { ...JSON.parse(readFileSync(probeOut, "utf8")), fixture: f };
}

// The online runs above are only as offline as the guard. http's agent hands net.connect
// `path: null` for TCP, which an `!== undefined` check once took for a pipe (D63 review 1).
// 192.0.2.1 is TEST-NET-1: no DNS lookup, and nothing answers if the guard lets it through.
test("network-guard refuses http.get and https.get, and still allows a Unix socket", (t) => {
  const root = mkdtempSync(join(tmpdir(), "paco-network-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const guardOut = join(root, "network.txt");
  const script = `
    import http from "node:http";
    import https from "node:https";
    const outcome = (request) => new Promise((resolve) => {
      try {
        const req = request(() => resolve("response"));
        req.on("error", (error) => resolve(error.message));
        req.setTimeout(5000, () => req.destroy(new Error("timeout")));
      } catch (error) {
        resolve(error.message);
      }
    });
    const server = http.createServer((req, res) => res.end("ok"));
    await new Promise((resolve) => server.listen(${JSON.stringify(join(root, "local.sock"))}, resolve));
    console.log(JSON.stringify({
      http: await outcome((cb) => http.get("http://192.0.2.1/", cb)),
      https: await outcome((cb) => https.get("https://192.0.2.1/", cb)),
      unixSocket: await outcome((cb) => http.get({ socketPath: server.address(), path: "/" }, cb)),
    }));
    server.close();
  `;
  const result = spawnSync(process.execPath, ["--import", networkGuard, "--input-type=module", "-e", script], {
    env: { PATH: process.env.PATH, PACO_NETWORK_GUARD_OUT: guardOut },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    http: "network-guard: connect 192.0.2.1:80 refused",
    https: "network-guard: connect 192.0.2.1:443 refused",
    unixSocket: "response",
  });
  assert.equal(readFileSync(guardOut, "utf8"), "connect 192.0.2.1:80\nconnect 192.0.2.1:443\n");
});

test("PI_OFFLINE alone (a Pi user's setting) leaves paco online", (t) => {
  const probe = runProbe(t, { PI_OFFLINE: "1" });
  assert.equal(probe.networkAllowed, true, "Pi's model runtime went offline");
  assert.equal(probe.env.PI_OFFLINE, undefined);
});

test("PACO_OFFLINE makes paco offline", (t) => {
  const probe = runProbe(t, { PACO_OFFLINE: "1" });
  assert.equal(probe.networkAllowed, false);
  assert.equal(probe.env.PI_OFFLINE, "1");
});

test("PI_HYPERLINKS alone has no effect on paco; PACO_HYPERLINKS does", (t) => {
  assert.equal(runProbe(t, { PACO_OFFLINE: "1", PI_HYPERLINKS: "1" }).hyperlinks, false);
  assert.equal(runProbe(t, { PACO_OFFLINE: "1", PACO_HYPERLINKS: "1" }).hyperlinks, true);
});

test("no PI_* value from the user's environment reaches Pi; each PACO_* knob does", (t) => {
  const userValues = Object.fromEntries(Object.keys(PI_ENV_RULES).map((name) => [name, `/pi-user/${name}`]));
  const pacoValues = Object.fromEntries(
    Object.values(PI_ENV_RULES)
      .filter((rule) => rule.kind === "bridged")
      .map((rule) => [rule.paco, `paco-${rule.paco}`]),
  );
  // The probe's run stays offline through PACO_OFFLINE; its value is what Pi's PI_OFFLINE gets.
  const probe = runProbe(t, { ...userValues, ...pacoValues, PACO_OFFLINE: "1" });
  const expected = {
    PI_CODING_AGENT_DIR: join(probe.fixture.pacoHome, "state"),
    PI_SKIP_VERSION_CHECK: "1",
  };
  for (const [name, rule] of Object.entries(PI_ENV_RULES)) {
    if (rule.kind === "bridged") expected[name] = rule.paco === "PACO_OFFLINE" ? "1" : `paco-${rule.paco}`;
  }
  assert.deepEqual(probe.env, expected);
});

// Pi's config.js reads PI_PACKAGE_DIR while it is being imported (package.json -> VERSION), before
// any of Paco's run code: only a bridge that runs first keeps the user's value out.
test("PI_PACKAGE_DIR, read by Pi at import time, does not change paco's Pi", (t) => {
  const fakePackage = mkdtempSync(join(tmpdir(), "paco-pi-package-"));
  t.after(() => rmSync(fakePackage, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  writeFileSync(join(fakePackage, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "999.0.0" }));
  const piPackageJson = fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url));
  const piVersion = JSON.parse(readFileSync(piPackageJson, "utf8")).version;
  const probe = runProbe(t, { PACO_OFFLINE: "1", PI_PACKAGE_DIR: fakePackage });
  assert.equal(probe.sdkVersion, piVersion);
});

// Pi's utils/tools-manager.js fixes its managed fd/rg directory (<agent dir>/bin) at import time,
// which used to be before Paco set PI_CODING_AGENT_DIR: paco ran (and would have downloaded) fd in
// ~/.pi/agent/bin, or in the user's own PI_CODING_AGENT_DIR.
test("Pi's find tool uses fd from Paco's agent dir, never Pi's or the user's", (t) => {
  const f = fixture(t, [findExtension]);
  const ran = join(f.root, "fd-ran.txt");
  const userAgentDir = join(f.root, "user-pi-agent");
  const binDirs = [join(f.pacoHome, "state", "bin"), join(f.home, ".pi", "agent", "bin"), join(userAgentDir, "bin")];
  for (const dir of binDirs) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "fd"), `#!/bin/sh\necho '${dir}' >> '${ran}'\n`);
    chmodSync(join(dir, "fd"), 0o755);
  }
  const result = spawnSync(
    process.execPath,
    [cliPath, "--no-project", "--tools", "find", "--model", "paco-faux/finder", "-p", "hi"],
    {
      cwd: f.project,
      env: { PATH: process.env.PATH, HOME: f.home, PACO_HOME: f.pacoHome, PACO_OFFLINE: "1", PI_CODING_AGENT_DIR: userAgentDir },
      input: "",
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /FIND-DONE/);
  assert.equal(readFileSync(ran, "utf8"), `${binDirs[0]}\n`);
});

test("isolatePiEnvironment: an unusable PACO_HOME leaves the agent dir unset; PACO_* values copy as-is", () => {
  const env = { PACO_HOME: "relative", PI_CODING_AGENT_DIR: "/pi-user", PI_OFFLINE: "1", PACO_SESSION_DIR: "", OTHER: "kept" };
  isolatePiEnvironment(env);
  // "" stays "": Pi itself treats an empty PI_CODING_AGENT_SESSION_DIR as unset.
  assert.deepEqual(env, { PACO_HOME: "relative", PACO_SESSION_DIR: "", PI_CODING_AGENT_SESSION_DIR: "", OTHER: "kept" });
});

// Issue #18: the dispatch extension's own PI_DISPATCH_* settings are isolated like Pi's, its
// process bookkeeping is not (src/pi-env.ts DISPATCH_ENV_RULES).
test("isolatePiEnvironment: PI_DISPATCH_* settings come only from Paco's names; a worker's depth and bookkeeping pass through", () => {
  const leftovers = { PI_DISPATCH_DEPTH: "1", PI_DISPATCH_INBOX: "shell", PI_DISPATCH_WORKER_EXTENSIONS: "/x.mjs", PACO_DISPATCH_INBOX: "paco", PACO_HOME: "relative" };
  const shell = { ...leftovers };
  isolatePiEnvironment(shell);
  assert.deepEqual(shell, { PI_DISPATCH_INBOX: "paco", PACO_DISPATCH_INBOX: "paco", PACO_HOME: "relative" });

  // Inside a dispatch worker: the worker host's cookie comes with its depth marker.
  const worker = { ...leftovers, PI_DISPATCH_COOKIE: "cookie", PI_DISPATCH_PGID_LEDGER: "/ledger" };
  isolatePiEnvironment(worker);
  assert.deepEqual(worker, {
    PI_DISPATCH_DEPTH: "1", PI_DISPATCH_INBOX: "paco", PI_DISPATCH_COOKIE: "cookie", PI_DISPATCH_PGID_LEDGER: "/ledger",
    PACO_DISPATCH_INBOX: "paco", PACO_HOME: "relative",
  });
});

const captureExtension = fileURLToPath(new URL("./fixtures/prompt-capture-extension.mjs", import.meta.url));

/** The tool names `paco -p` declares to the model, with `env` on top of a clean environment. */
function declaredTools(t, env) {
  const f = fixture(t, [captureExtension]);
  const capture = join(f.root, "capture.json");
  const result = spawnSync(process.execPath, [cliPath, "--no-project", "--model", "paco-faux/capture", "-p", "hi"], {
    cwd: f.project,
    env: { PATH: process.env.PATH, HOME: f.home, PACO_HOME: f.pacoHome, PACO_OFFLINE: "1", PACO_PROMPT_CAPTURE_OUT: capture, ...env },
    input: "",
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  return JSON.parse(readFileSync(capture, "utf8")).tools;
}

test("PI_DISPATCH_DEPTH and PI_DISPATCH_INBOX left in the shell do not change the model's tools; a worker's depth and PACO_DISPATCH_INBOX do", (t) => {
  const clean = declaredTools(t, {});
  assert.ok(clean.includes("task"), clean.join(","));
  assert.equal(clean.includes("outbox"), false, clean.join(","));
  assert.deepEqual(declaredTools(t, { PI_DISPATCH_DEPTH: "1", PI_DISPATCH_INBOX: "shell-inbox" }), clean);

  // A paco started inside a dispatch worker (any worker: the cookie comes from the worker host).
  assert.equal(declaredTools(t, { PI_DISPATCH_DEPTH: "1", PI_DISPATCH_COOKIE: "worker-cookie" }).includes("task"), false);
  assert.ok(declaredTools(t, { PACO_DISPATCH_INBOX: "paco-inbox" }).includes("outbox"));
});
