import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

// `tb local start` can docker-pull on a cold machine; everything else is far
// faster. Without a bound, a wedged docker daemon hangs pre-push forever.
const TB_TIMEOUT_MS = 10 * 60 * 1000;
const REDACTED = "[REDACTED]";
const ESC = "\u001b";
const QUERY_DELIMITERS = `\\s&#"'\`<>)}\\]\\\\,;${ESC}`;
const HEADER_DELIMITERS = `\\s"'\`<>)}\\]\\\\,;${ESC}`;
const TOKEN_QUERY_PARAM_PATTERN = new RegExp(
  `([?&](?:access_|auth_)?token=)(?!\\[REDACTED\\](?:[${QUERY_DELIMITERS}]|$))([^${QUERY_DELIMITERS}]+)`,
  "gi",
);
const AUTHORIZATION_BEARER_PATTERN = new RegExp(
  `(\\bauthorization\\s*[:=]\\s*bearer\\s+)(?!\\[REDACTED\\](?:[${HEADER_DELIMITERS}]|$))([^${HEADER_DELIMITERS}]+)`,
  "gi",
);
const TINYBIRD_JWT_PATTERN = /\bp\.eyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+/g;
const SECRET_ENV_KEY = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|API_KEY)$/i;

const registeredSecrets = new Set();

function addSecret(target, value) {
  if (typeof value !== "string" || value.length === 0) {
    return;
  }
  target.add(value);
  const encoded = encodeURIComponent(value);
  if (encoded !== value) {
    target.add(encoded);
  }
}

export function registerRedactedSecrets(...values) {
  for (const value of values) {
    addSecret(registeredSecrets, value);
  }
}

function registerEnvSecrets(env) {
  if (!env) {
    return;
  }
  for (const [key, value] of Object.entries(env)) {
    if (SECRET_ENV_KEY.test(key)) {
      addSecret(registeredSecrets, value);
    }
  }
}

export function redactTinybirdOutput(text, extraSecrets = []) {
  if (typeof text !== "string" || text.length === 0) {
    return "";
  }
  let scrubbed = text
    .replace(TOKEN_QUERY_PARAM_PATTERN, `$1${REDACTED}`)
    .replace(AUTHORIZATION_BEARER_PATTERN, `$1${REDACTED}`)
    .replace(TINYBIRD_JWT_PATTERN, REDACTED);

  const secrets = new Set(registeredSecrets);
  for (const value of extraSecrets) {
    addSecret(secrets, value);
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    scrubbed = scrubbed.replaceAll(secret, REDACTED);
  }
  return scrubbed;
}

function writeChunk(target, text) {
  if (text.length === 0 || target.destroyed || target.writableEnded) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    target.write(text, () => resolve());
  });
}

function pipeRedacted(stream, target, extraSecrets) {
  const decoder = new StringDecoder("utf8");
  let buffered = "";
  let pending = Promise.resolve();
  let settled = false;

  const enqueue = (text) => {
    if (text.length === 0) {
      return;
    }
    const redacted = redactTinybirdOutput(text, extraSecrets);
    pending = pending.then(() => writeChunk(target, redacted));
  };

  return new Promise((resolve) => {
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      const tail = buffered + decoder.end();
      buffered = "";
      enqueue(tail);
      pending.then(resolve, resolve);
    };

    stream.on("data", (chunk) => {
      buffered += decoder.write(chunk);
      const lastNewline = buffered.lastIndexOf("\n");
      if (lastNewline === -1) {
        return;
      }
      const complete = buffered.slice(0, lastNewline + 1);
      buffered = buffered.slice(lastNewline + 1);
      enqueue(complete);
    });

    stream.on("end", finish);
    stream.on("close", finish);
    stream.on("error", finish);
  });
}

function tbSpawn(command, args, cwd, { env, stdio }) {
  registerEnvSecrets(env);
  return spawn(command, args, {
    cwd,
    timeout: TB_TIMEOUT_MS,
    env: {
      ...process.env,
      ...env,
      TB_CLI_TELEMETRY_OPTOUT: "1",
      TB_VERSION_WARNING: "0",
    },
    stdio,
  });
}

function exitFailureMessage(command, args, code, signal) {
  const invocation = `${command} ${args.join(" ")}`;
  if (signal !== null) {
    return `${invocation} was killed with ${signal} (timeout after ${TB_TIMEOUT_MS / 60000}m, or external kill)`;
  }
  return `${invocation} failed with exit code ${code}`;
}

export async function run(command, args, cwd, options = {}) {
  const extraSecrets = options.redact ?? [];
  const child = tbSpawn(command, args, cwd, {
    env: options.env,
    stdio: [options.input ? "pipe" : "inherit", "pipe", "pipe"],
  });

  const stdoutDone = pipeRedacted(child.stdout, process.stdout, extraSecrets);
  const stderrDone = pipeRedacted(child.stderr, process.stderr, extraSecrets);

  if (options.input) {
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
  }

  let exitError = null;
  try {
    await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => {
        if (code === 0) {
          resolve();
          return;
        }
        reject(new Error(exitFailureMessage(command, args, code, signal)));
      });
    });
  } catch (error) {
    exitError = error;
  }

  await Promise.all([stdoutDone, stderrDone]);

  if (exitError !== null) {
    await writeChunk(
      process.stderr,
      `tinybird:local: ${redactTinybirdOutput(exitError.message, extraSecrets)}\n`,
    );
    process.exit(1);
  }
}

export async function output(command, args, cwd, options = {}) {
  const extraSecrets = options.redact ?? [];
  return await new Promise((resolve, reject) => {
    const child = tbSpawn(command, args, cwd, {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += stdoutDecoder.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += stderrDecoder.write(chunk);
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      if (code === 0) {
        resolve(stdout);
        return;
      }
      reject(new Error(`${exitFailureMessage(command, args, code, signal)}: ${stderr}`));
    });
  }).catch(async (error) => {
    await writeChunk(
      process.stderr,
      `tinybird:local: ${redactTinybirdOutput(error.message, extraSecrets)}\n`,
    );
    process.exit(1);
  });
}

export async function quietExitCodeWithInput(command, args, cwd, input) {
  return await new Promise((resolve) => {
    const child = tbSpawn(command, args, cwd, { stdio: ["pipe", "ignore", "ignore"] });

    child.stdin.end(input);
    child.on("error", () => resolve(127));
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

export async function quietExitCode(command, args, cwd) {
  return await new Promise((resolve) => {
    const child = tbSpawn(command, args, cwd, { stdio: "ignore" });

    child.on("error", () => resolve(127));
    child.on("exit", (code) => resolve(code ?? 1));
  });
}
