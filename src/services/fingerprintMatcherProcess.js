// ══════════════════════════════════════════════════════════════
// Starts the fingerprint matcher (../fingerprint-matcher, Java + SourceAFIS)
// together with the backend, so nothing has to be launched by hand.
//
//  - First run: downloads the jars listed in deps.json from Maven Central
//    into lib/ and compiles src/Matcher.java into out/ (needs a JDK 17+).
//  - Recompiles automatically when Matcher.java changes.
//  - If a matcher is already answering on the port it is reused.
//  - Runs as a child process: restarted if it crashes, stopped with the backend.
//
// Set FINGERPRINT_MATCHER_AUTOSTART=false to manage it yourself.
// ══════════════════════════════════════════════════════════════

const fs = require("fs");
const path = require("path");
const { spawn, execFileSync } = require("child_process");

const MATCHER_DIR = path.resolve(process.env.FINGERPRINT_MATCHER_DIR || path.join(__dirname, "../../../fingerprint-matcher"));
const MATCHER_URL = process.env.FINGERPRINT_MATCHER_URL || "http://127.0.0.1:5055";
const PORT = new URL(MATCHER_URL).port || "5055";
const MAVEN = "https://repo1.maven.org/maven2";
const MAX_RESTARTS = 5;

const LIB = path.join(MATCHER_DIR, "lib");
const OUT = path.join(MATCHER_DIR, "out");
const SOURCE = path.join(MATCHER_DIR, "src", "Matcher.java");
const CLASS_FILE = path.join(OUT, "Matcher.class");

let child = null;
let stopping = false;
let restarts = 0;

const log = (msg) => console.log(`🖐  fingerprint-matcher: ${msg}`);

const isHealthy = async () => {
  try {
    const res = await fetch(`${MATCHER_URL}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
};

const downloadJars = async () => {
  const deps = JSON.parse(fs.readFileSync(path.join(MATCHER_DIR, "deps.json"), "utf8"));
  fs.mkdirSync(LIB, { recursive: true });
  for (const dep of deps) {
    const [artifact, version] = dep.split("/").slice(-2);
    const jar = path.join(LIB, `${artifact}-${version}.jar`);
    if (fs.existsSync(jar)) continue;
    log(`downloading ${artifact} ${version}`);
    const res = await fetch(`${MAVEN}/${dep}/${artifact}-${version}.jar`);
    if (!res.ok) throw new Error(`download of ${artifact} failed (${res.status})`);
    fs.writeFileSync(jar, Buffer.from(await res.arrayBuffer()));
  }
};

const compileIfNeeded = () => {
  const stale = !fs.existsSync(CLASS_FILE) || fs.statSync(SOURCE).mtimeMs > fs.statSync(CLASS_FILE).mtimeMs;
  if (!stale) return;
  log("compiling Matcher.java");
  fs.mkdirSync(OUT, { recursive: true });
  execFileSync("javac", ["-encoding", "UTF-8", "-cp", path.join(LIB, "*"), "-d", OUT, SOURCE], { stdio: "inherit" });
};

const launch = () => {
  const classpath = [OUT, path.join(LIB, "*")].join(path.delimiter);
  child = spawn("java", ["-cp", classpath, "Matcher"], {
    cwd: MATCHER_DIR,
    env: { ...process.env, MATCHER_PORT: PORT },
    stdio: ["ignore", "inherit", "inherit"],
  });
  child.on("error", (err) => log(`could not start java (${err.message}) — is a JDK installed and on PATH?`));
  child.on("exit", (code) => {
    child = null;
    if (stopping) return;
    if (++restarts > MAX_RESTARTS) {
      log(`stopped after ${MAX_RESTARTS} crashes — fingerprint verification falls back to manual review`);
      return;
    }
    log(`exited (code ${code}), restarting…`);
    setTimeout(launch, 2000 * restarts);
  });
};

const stop = () => {
  stopping = true;
  if (!child) return;
  if (process.platform === "win32") {
    // On Windows `java` is often a launcher (Oracle javapath) that starts the
    // real JVM as its own child — kill the whole tree, synchronously so it
    // also works from the process "exit" handler.
    try {
      execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      /* already gone */
    }
  } else {
    child.kill();
  }
};

const startFingerprintMatcher = async () => {
  if (process.env.FINGERPRINT_MATCHER_AUTOSTART === "false") return;
  try {
    if (await isHealthy()) {
      log(`already running at ${MATCHER_URL}`);
      return;
    }
    if (!fs.existsSync(SOURCE)) {
      log(`not found at ${MATCHER_DIR} — set FINGERPRINT_MATCHER_DIR`);
      return;
    }
    await downloadJars();
    compileIfNeeded();
    launch();
    process.once("exit", stop);
    // SIGUSR2 = nodemon restart (not available on Windows, where nodemon kills the process tree)
    const signals = process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGUSR2"];
    signals.forEach((sig) =>
      process.once(sig, () => {
        stop();
        process.kill(process.pid, sig);
      }),
    );
  } catch (err) {
    // Never block the API from starting — verification just falls back to manual review
    log(`not started: ${err.message}`);
  }
};

module.exports = { startFingerprintMatcher };
