import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isMissingPathError, Plan2ApiError } from './errors.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MODEL_PATTERN = /^[A-Za-z0-9._-]+$/;
/** Credentials that make `claude -p` bill an API account instead of using the logged-in plan. */
const API_CREDENTIAL_VARS = Object.freeze(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);
export const INSTALL_COMMAND = 'npm install -g @anthropic-ai/claude-code';

/**
 * The effort levels `claude --effort` accepts. This list is the only source of the value that
 * reaches the command line: a caller's string is looked up here, never passed on itself.
 */
export const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

const MAX_MODEL_LENGTH = 128;
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const VERSION_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 2_000;
/** How long Claude Code may take to exit by itself after it gave its result. */
const EXIT_GRACE_MS = 5_000;
const NEWLINE = 0x0a;

// The system prompt lives next to (not inside) the empty working directory, so the
// argument stays a constant and the working directory stays empty.
const SYSTEM_PROMPT_FILE = '../system-prompt.txt';

/** Claude Code never thinks with a smaller budget than this, and the budget counts as output. */
const MIN_THINKING_TOKENS = 1024;

/**
 * Used when the request has no `system` field. Claude Code's own default prompt is written
 * for an agent with tools; with every tool disabled it makes the model pretend to run
 * commands and invent their output. This one keeps it a plain assistant (and is much shorter).
 */
export const DEFAULT_SYSTEM_PROMPT =
  'You are a helpful assistant replying through a plain text API. You have no tools: you ' +
  'cannot run commands, read or list files, browse the web, or access the computer you are ' +
  'running on. If asked to do any of those things, say plainly that you cannot, and never ' +
  'invent results or write tool-call markup. Answer everything else normally.';

/**
 * Everything passed to `claude` except an optional model. The prompt never goes on the
 * command line: it is written to stdin.
 *   -p                        non-interactive: read the prompt from stdin, print the answer
 *   --output-format stream-json (+ --verbose, which it requires)
 *                             one JSON event per line: the init message, the assistant message
 *                             (which names the model that really answered) and the result
 *                             with the text and token usage
 *   --tools ""                disable ALL built-in tools (no shell, no file access)
 *   --safe-mode               ignore hooks, CLAUDE.md, plugins, MCP servers, custom commands
 *   --disable-slash-commands  no skills
 *   --strict-mcp-config       only MCP servers from --mcp-config (we pass none)
 *   --no-session-persistence  do not save the conversation to disk
 */
const BASE_ARGS = Object.freeze([
  '-p',
  '--output-format',
  'stream-json',
  '--verbose',
  '--tools',
  '',
  '--safe-mode',
  '--disable-slash-commands',
  '--strict-mcp-config',
  '--no-session-persistence',
]);

/**
 * The `--settings` argument, or none when there is nothing to set. Settings on the command line win
 * over the environment and over Claude Code's settings files, and leave every other setting alone.
 *   - API credentials are emptied. Settings files can hold them too (under "env", or as an
 *     "apiKeyHelper" command), and they would win over the logged-in plan.
 *   - `effort` is repeated here because CLAUDE_CODE_EFFORT_LEVEL would win over --effort.
 *   - `maxTokens` limits the output. A limit with no room for the smallest thinking budget also turns
 *     thinking off, because the API refuses a budget that is not below the limit. Models that always
 *     think ignore that, and their thinking counts towards the limit.
 */
function settingsArgs({ effort, maxTokens, env }) {
  const values = {};
  if (effort !== undefined) values.CLAUDE_CODE_EFFORT_LEVEL = effort;
  if (maxTokens !== undefined) {
    values.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(maxTokens);
    if (maxTokens <= MIN_THINKING_TOKENS) values.MAX_THINKING_TOKENS = '0';
  }
  const settings = { env: values };
  if (!usesApiCredentials(env)) {
    for (const name of API_CREDENTIAL_VARS) values[name] = '';
    settings.apiKeyHelper = '';
  }
  return Object.keys(values).length > 0 ? ['--settings', JSON.stringify(settings)] : [];
}

/** Prints the API's own events: the text as it is written, and why the answer ended. */
const PARTIAL_MESSAGES_ARG = '--include-partial-messages';

/** A failure running Claude Code. `code` says what went wrong. */
export class ClaudeError extends Plan2ApiError {
  /**
   * @param {'not_found'|'timeout'|'aborted'|'invalid_model'|'invalid_request'|'failed'} code
   * @param {string} message
   * @param {{ upstreamStatus?: number, reported?: boolean }} [details] `reported` marks a message
   *   that is Claude's own answer to the request, which is safe to show to an API caller. Other
   *   messages can name programs and files on this machine, so the server keeps them in its log.
   */
  constructor(code, message, { upstreamStatus, reported = false } = {}) {
    super(message);
    this.name = 'ClaudeError';
    this.code = code;
    this.upstreamStatus = upstreamStatus;
    this.reported = reported;
  }
}

/** True when `model` is safe to hand to `claude --model=`. */
export function isValidModel(model) {
  return (
    typeof model === 'string' &&
    model.length > 0 &&
    model.length <= MAX_MODEL_LENGTH &&
    MODEL_PATTERN.test(model) &&
    // A name starting with "-" could be mistaken for an option.
    !model.startsWith('-')
  );
}

/** True when `effort` is exactly one of EFFORT_LEVELS. */
export function isEffortLevel(effort) {
  return typeof effort === 'string' && EFFORT_LEVELS.includes(effort);
}

/**
 * The full, fixed argument list for `claude`. `effort` is optional and, when given, must be one
 * of EFFORT_LEVELS; without it no effort argument is passed and Claude Code uses its own default.
 * `maxTokens` itself travels in the settings (see settingsArgs). `stream` asks for the text as
 * it is written. API credentials are switched off unless `env` has PLAN2API_USE_API_KEY=1.
 */
export function buildClaudeArgs({
  model,
  effort,
  maxTokens,
  stream = false,
  env = process.env,
} = {}) {
  const args = [...BASE_ARGS, '--system-prompt-file', SYSTEM_PROMPT_FILE];
  if (stream || maxTokens !== undefined) args.push(PARTIAL_MESSAGES_ARG);
  if (effort !== undefined) {
    if (!isEffortLevel(effort)) {
      throw new ClaudeError(
        'invalid_request',
        `The effort level must be one of: ${EFFORT_LEVELS.join(', ')}.`,
      );
    }
    args.push(`--effort=${EFFORT_LEVELS.find((level) => level === effort)}`);
  }
  args.push(...settingsArgs({ effort, maxTokens, env }));
  if (model !== undefined) {
    if (!isValidModel(model)) {
      throw new ClaudeError(
        'invalid_model',
        'The model name may only contain letters, digits, ".", "_" and "-", and cannot start with "-".',
      );
    }
    args.push(`--model=${model}`);
  }
  return args;
}

function notFound() {
  return new ClaudeError(
    'not_found',
    `Claude Code was not found on your PATH. Install it with: ${INSTALL_COMMAND}`,
  );
}

/**
 * Works out how to launch Claude Code without a shell.
 *
 * On Windows an npm install gives `claude.cmd`, which Node cannot start without a shell
 * (and starting it through one would put arguments through cmd.exe parsing). Instead the
 * shim is read as text to find the real program it launches: a native `claude.exe`, or a
 * JavaScript file that we run with this Node binary.
 *
 * `PLAN2API_CLAUDE_PATH` overrides the lookup.
 */
export function resolveClaude({
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  readText = (file) => readFileSync(file, 'utf8'),
  nodePath = process.execPath,
} = {}) {
  const override = env.PLAN2API_CLAUDE_PATH;
  if (platform !== 'win32') return { file: override || 'claude', prefixArgs: [] };

  const win = path.win32;
  const fromShim = (shim) => {
    const text = readText(shim);
    // npm's cmd-shim writes the target as "%dp0%\relative\path"; the launched program is last.
    const targets = [...text.matchAll(/"%~?dp0%?[\\/]*([^"\r\n]+)"/gi)];
    const relative = targets.length > 0 ? targets[targets.length - 1][1] : null;
    const target = relative && win.join(win.dirname(shim), relative);
    const extension = target ? win.extname(target).toLowerCase() : '';

    if (target && exists(target)) {
      if (extension === '.exe') return { file: target, prefixArgs: [] };
      if (['.js', '.cjs', '.mjs'].includes(extension)) {
        return { file: nodePath, prefixArgs: [target] };
      }
    }
    throw new ClaudeError(
      'not_found',
      `Found ${shim} but could not tell which program it starts. ` +
        'Set PLAN2API_CLAUDE_PATH to the full path of claude.exe.',
    );
  };
  const fromFile = (file) => (win.extname(file).toLowerCase() === '.cmd' ? fromShim(file) : null);

  if (override) {
    if (!exists(override)) throw notFound();
    return fromFile(override) ?? { file: override, prefixArgs: [] };
  }

  const dirs = (env.Path ?? env.PATH ?? '')
    .split(';')
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  for (const dir of dirs) {
    const exe = win.join(dir, 'claude.exe');
    if (exists(exe)) return { file: exe, prefixArgs: [] };
    const shim = win.join(dir, 'claude.cmd');
    if (exists(shim)) return fromShim(shim);
  }
  throw notFound();
}

function singleLine(text, max = 500) {
  const clean = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

const isApiCredential = (name, platform) =>
  API_CREDENTIAL_VARS.includes(platform === 'win32' ? name.toUpperCase() : name);

/** True when the user chose to let Claude Code use API credentials: PLAN2API_USE_API_KEY=1. */
export function usesApiCredentials(env = process.env) {
  return env.PLAN2API_USE_API_KEY === '1';
}

/** Names (never values) of the API credentials set in `env`. */
export function findApiCredentials(env = process.env, platform = process.platform) {
  return Object.keys(env).filter((name) => env[name] && isApiCredential(name, platform));
}

/**
 * The environment for `claude`. In `-p` mode Claude Code always prefers an API key from the
 * environment over the logged-in plan, and bills it without asking. plan2api exists to use the
 * plan, so those variables are left out unless PLAN2API_USE_API_KEY=1.
 */
export function buildClaudeEnv(env = process.env, platform = process.platform) {
  if (usesApiCredentials(env)) return { ...env };
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !isApiCredential(name, platform)),
  );
}

/**
 * The API key that Claude Code said it used, as it names it (for example "/login managed key" for a
 * login with a Claude Console account), or undefined when it used the plan or did not say.
 */
function findApiKeySource(events) {
  const init = events.find((event) => event.type === 'system' && event.subtype === 'init');
  const source = init?.apiKeySource;
  if (typeof source !== 'string' || ['', 'none', 'oauth'].includes(source)) return undefined;
  return singleLine(source, 100);
}

/** One line saying what happens to API credentials in `env`, or null when there are none. */
export function describeApiCredentials(env = process.env, platform = process.platform) {
  const names = findApiCredentials(env, platform);
  if (names.length === 0) return null;
  const list = names.join(' and ');
  return usesApiCredentials(env)
    ? `Using ${list} because PLAN2API_USE_API_KEY=1: requests are billed to that API account, not your Claude plan`
    : `Ignoring ${list}, so requests use your Claude Code login (set PLAN2API_USE_API_KEY=1 to use it instead)`;
}

/** The text in an assistant event's message. */
function messageText(message) {
  return (Array.isArray(message?.content) ? message.content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

/**
 * Decides what to do with one event: 'skip' it, 'keep' it, or keep it as the last one that matters.
 * 'done' means that the result is there; Claude Code can take more than a second to exit after it.
 * 'stop' means that the output limit was reached. Claude Code must be stopped there: left alone it
 * asks Claude to continue three more times, each on the user's plan, and then reports an error.
 */
function watchEvent(event) {
  if (event?.type === 'result') return 'done';
  if (event?.type === 'assistant') {
    // Only set here when Claude Code fell back to a request without streaming.
    return event.message?.stop_reason === 'max_tokens' ? 'stop' : 'keep';
  }
  if (event?.type !== 'stream_event') return 'keep';
  if (event.event?.type === 'message_start') return 'keep';
  // The text arrives again in the assistant message, so the many small text events are not kept.
  if (event.event?.type !== 'message_delta') return 'skip';
  return event.event.delta?.stop_reason === 'max_tokens' ? 'stop' : 'keep';
}

/**
 * Follows a run whose answer is passed on while it is written. `onStart({ model, usage })` is called
 * once, before the first `onText(text)`. Text that was passed on cannot be taken back, so when Claude
 * Code starts the answer again after a broken connection the run is stopped and `restarted` is set.
 */
function createStreamWatcher({ onStart, onText }) {
  let started = false;
  const start = ({ model, usage } = {}) => {
    if (started) return;
    started = true;
    onStart({ model: isReportedModel(model) ? model : undefined, usage: mapUsage(usage) });
  };
  const send = (text) => {
    if (!text) return;
    watcher.text += text;
    onText(text);
  };
  const restart = () => {
    watcher.restarted = true;
    return 'stop';
  };
  const watcher = {
    text: '',
    restarted: false,
    start,
    send,
    watch(line) {
      const event = parseEvents(line)[0];
      const verdict = watchEvent(event);
      if (
        event?.type === 'assistant' &&
        event.message?.stop_reason &&
        // Messages that Claude Code writes itself are errors, which the result reports.
        isReportedModel(event.message.model)
      ) {
        // The complete answer of a request without streaming, perhaps after a stream that broke.
        const text = messageText(event.message);
        if (!text.startsWith(watcher.text)) return restart();
        start(event.message);
        send(text.slice(watcher.text.length));
      } else if (event?.type === 'stream_event') {
        const { type, message, delta } = event.event ?? {};
        if (type === 'message_start') {
          if (watcher.text) return restart();
          start(message);
        } else if (type === 'content_block_delta' && delta?.type === 'text_delta') {
          send(delta.text);
        } else if (type === 'message_delta' && delta?.stop_reason === 'refusal' && watcher.text) {
          // Claude Code may ask once more, which cannot help after part of the text was passed on.
          return 'stop';
        }
      }
      return verdict;
    },
  };
  return watcher;
}

/**
 * Starts `file args...` (never through a shell), feeds it `input`, and collects its output.
 * `watch`, when given, sees each line as it arrives and answers 'keep', 'skip', 'done' or 'stop'. On
 * 'stop' the process is killed and the output so far is returned with `stopped: true`. On 'done' the
 * output is returned at once and the process may exit by itself; `exited` resolves when it has.
 */
function execute({ file, args, input, cwd, timeoutMs, signal, spawn, watch, exitGraceMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let tooMuchOutput = false;
    let stopped = false;
    let done = false;
    let markExited;
    const exited = new Promise((resolveExited) => (markExited = resolveExited));
    let unfinishedLine = [];
    const stdout = [];
    const stderr = [];
    let graceTimer;
    let exitTimer;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const timeoutError = () =>
      new ClaudeError(
        'timeout',
        `Claude Code did not answer within ${Math.round(timeoutMs / 1000)} seconds.`,
      );
    const abortedError = () => new ClaudeError('aborted', 'The request was cancelled.');
    const output = (code) => ({
      code,
      stopped,
      exited,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    });

    let child;
    try {
      child = spawn(file, args, {
        cwd,
        env: buildClaudeEnv(),
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(new ClaudeError('failed', `Could not start Claude Code: ${err.message}`));
      return;
    }

    const kill = () => {
      child.kill('SIGKILL');
      // 'close' normally follows immediately; do not hang forever if it does not.
      graceTimer = setTimeout(() => {
        if (stopped) finish(resolve, output(null));
        else finish(reject, timedOut ? timeoutError() : abortedError());
      }, KILL_GRACE_MS);
    };
    function onAbort() {
      aborted = true;
      kill();
    }

    // Only read by `finish`, which cannot run before this line: every path to it is asynchronous.
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err) => {
      finish(
        reject,
        isMissingPathError(err)
          ? notFound()
          : new ClaudeError('failed', `Could not start Claude Code: ${err.message}`),
      );
    });
    const keep = (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        tooMuchOutput = true;
        kill();
        return;
      }
      stdout.push(chunk);
    };
    const keepWatched = (line) => {
      const verdict = watch(line.toString('utf8'));
      if (verdict !== 'skip') keep(line);
      if (tooMuchOutput) return;
      if (verdict === 'done') {
        done = true;
        finish(resolve, output(null));
        exitTimer = setTimeout(() => child.kill('SIGKILL'), exitGraceMs);
        return;
      }
      if (verdict !== 'stop') return;
      stopped = true;
      clearTimeout(timer);
      kill();
    };
    child.stdout.on('data', (chunk) => {
      if (done || stopped || tooMuchOutput) return;
      if (!watch) {
        keep(chunk);
        return;
      }
      let start = 0;
      for (let end; (end = chunk.indexOf(NEWLINE, start)) !== -1; start = end + 1) {
        const line = Buffer.concat([...unfinishedLine, chunk.subarray(start, end + 1)]);
        unfinishedLine = [];
        keepWatched(line);
        if (done || stopped || tooMuchOutput) return;
      }
      if (start < chunk.length) unfinishedLine.push(chunk.subarray(start));
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= MAX_STDERR_BYTES) stderr.push(chunk);
    });
    child.on('close', (code) => {
      clearTimeout(exitTimer);
      markExited();
      if (!stopped && unfinishedLine.length > 0) keep(Buffer.concat(unfinishedLine));
      if (stopped) finish(resolve, output(code));
      else if (timedOut) finish(reject, timeoutError());
      else if (aborted) finish(reject, abortedError());
      else if (tooMuchOutput) {
        finish(reject, new ClaudeError('failed', 'Claude Code produced too much output.'));
      } else {
        finish(resolve, output(code));
      }
    });

    // The child may exit before reading its input; that surfaces as EPIPE and is not fatal here.
    child.stdin.on('error', () => {});
    child.stdin.end(input === undefined ? undefined : Buffer.from(input, 'utf8'));
  });
}

function toNumber(value) {
  return Number.isFinite(value) ? value : 0;
}

function mapUsage(usage) {
  const u = usage ?? {};
  return {
    // Anthropic reports cached tokens separately; here they are folded into the input total.
    input_tokens:
      toNumber(u.input_tokens) +
      toNumber(u.cache_creation_input_tokens) +
      toNumber(u.cache_read_input_tokens),
    output_tokens: toNumber(u.output_tokens),
  };
}

/**
 * Parses Claude Code's output into a list of events. Normally that is one JSON value per
 * line; a single object or an array of events (the plain `json` format) is accepted too.
 */
function parseEvents(stdout) {
  const events = [];
  const add = (value) => events.push(...(Array.isArray(value) ? value : [value]));
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      add(JSON.parse(line));
    } catch {
      // Not a JSON line: ignore it.
    }
  }
  if (events.length === 0 && stdout.trim()) {
    try {
      add(JSON.parse(stdout));
    } catch {
      // Handled by the caller: no result event means unreadable output.
    }
  }
  return events.filter((event) => event !== null && typeof event === 'object');
}

const MAX_MODEL_ID_LENGTH = 200;

/** Claude Code uses "<synthetic>" as the model of messages it writes itself (local errors). */
function isReportedModel(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_MODEL_ID_LENGTH &&
    value !== '<synthetic>' &&
    /^[\x21-\x7e]+$/.test(value)
  );
}

/** Of `ids`, the model that produced the most output tokens (the first one on a tie). */
function busiest(ids, modelUsage) {
  const usage = isRecord(modelUsage) ? modelUsage : {};
  let best;
  let bestOutput = -1;
  for (const id of ids) {
    const output = toNumber(usage[id]?.outputTokens);
    if (output > bestOutput) {
      best = id;
      bestOutput = output;
    }
  }
  return best;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Finds the model that REALLY answered, as an ID such as "claude-sonnet-4-6", or undefined.
 *
 * `modelUsage` alone cannot be trusted: Claude Code also runs small helper models (a haiku
 * call of about a dozen output tokens), so for a short answer the helper can have more output
 * tokens than the model that wrote it. The assistant message names the model that wrote it, so:
 *   1. models that wrote an assistant message (the most output tokens wins if there are several);
 *   2. the model in the init message;
 *   3. otherwise the model in `modelUsage` with the most output tokens.
 */
export function findAnsweringModel(events, modelUsage) {
  const authors = [
    ...new Set(
      events
        .filter((event) => event.type === 'assistant')
        .map((event) => event.message?.model)
        .filter(isReportedModel),
    ),
  ];
  if (authors.length > 0) return busiest(authors, modelUsage);

  const init = events.find((event) => event.type === 'system' && event.subtype === 'init')?.model;
  if (isReportedModel(init)) return init;

  const listed = isRecord(modelUsage) ? Object.keys(modelUsage).filter(isReportedModel) : [];
  return busiest(listed, modelUsage);
}

/**
 * The answer of a run that was stopped, at its output limit or by a refusal: whatever Claude had
 * written by then.
 */
function parseLimited(events) {
  const answers = events.filter((event) => event.type === 'assistant');
  const { id } = answers.at(-1)?.message ?? {};
  const text = answers
    // Text left over from an attempt that Claude Code retried belongs to another message.
    .filter((event) => event.message?.id === id)
    .map((event) => messageText(event.message))
    .join('');

  const usage = { ...answers.at(-1)?.message?.usage };
  let stopReason = 'max_tokens';
  for (const { type, event } of events) {
    if (type !== 'stream_event') continue;
    if (event.delta?.stop_reason === 'refusal') stopReason = 'refusal';
    for (const [name, value] of Object.entries(event.message?.usage ?? event.usage ?? {})) {
      if (Number.isFinite(value)) usage[name] = value;
    }
  }
  return {
    text,
    usage: mapUsage(usage),
    model: findAnsweringModel(events),
    stopReason,
  };
}

function parseResult({ stdout, stderr, code, stopped }) {
  const events = parseEvents(stdout);
  if (stopped) return parseLimited(events);
  const result = events.findLast((event) => event.type === 'result');

  if (result) {
    // Anthropic's API answers a refused request normally, with this stop reason. The text that Claude
    // Code writes instead is about Claude Code, and any text before it is not meant to be used.
    if (result.stop_reason === 'refusal') {
      return {
        text: '',
        usage: mapUsage(result.usage),
        model: findAnsweringModel(events, result.modelUsage),
        apiKeySource: findApiKeySource(events),
        stopReason: 'refusal',
      };
    }
    if (result.is_error) {
      throw new ClaudeError(
        'failed',
        `Claude Code reported an error: ${singleLine(result.result) || 'unknown error'}`,
        {
          upstreamStatus: Number.isInteger(result.api_error_status)
            ? result.api_error_status
            : undefined,
          reported: true,
        },
      );
    }
    if (typeof result.result !== 'string') {
      throw new ClaudeError('failed', 'Claude Code returned no text.');
    }
    return {
      text: result.result,
      usage: mapUsage(result.usage),
      model: findAnsweringModel(events, result.modelUsage),
      apiKeySource: findApiKeySource(events),
      stopReason: result.stop_reason === 'max_tokens' ? 'max_tokens' : 'end_turn',
    };
  }
  if (code !== 0) {
    throw new ClaudeError(
      'failed',
      `Claude Code exited with code ${code}${stderr ? `: ${singleLine(stderr)}` : '.'}`,
    );
  }
  throw new ClaudeError('failed', 'Claude Code returned output that could not be understood.');
}

function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // A leftover empty temp directory is harmless.
  }
}

/**
 * Asks Claude Code for a text-only answer.
 *
 * Claude runs with every tool disabled, in a fresh empty directory that is deleted afterwards.
 * The prompt travels over stdin; the only caller-controlled command-line values are a validated
 * model name and an effort level from EFFORT_LEVELS. Resolves to
 * `{ text, usage: { input_tokens, output_tokens }, model, stopReason }`, where `model` is the ID of
 * the model that really answered (undefined if Claude Code did not say). With `maxTokens` the answer
 * is cut off at that many output tokens, and `stopReason` is then "max_tokens". It is "refusal", with
 * no text, when Claude refused to answer. `apiKeySource` is
 * set when a finished run was billed to an API account instead of the plan.
 *
 * With `stream: { onStart, onText }` the text is also passed on while Claude writes it (see
 * createStreamWatcher). An error can then still follow after part of the text.
 *
 * `deps` lets tests replace `spawn` and `resolveClaude`.
 */
export async function runClaude(
  { prompt, system, model, effort, maxTokens, stream, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {},
  deps = {},
) {
  if (typeof prompt !== 'string' || prompt.length === 0) {
    throw new ClaudeError('invalid_request', 'A non-empty prompt is required.');
  }
  const systemPrompt =
    typeof system === 'string' && system.trim().length > 0 ? system : DEFAULT_SYSTEM_PROMPT;
  const args = buildClaudeArgs({ model, effort, maxTokens, stream: Boolean(stream) });
  const watcher = stream && createStreamWatcher(stream);
  if (signal?.aborted) throw new ClaudeError('aborted', 'The request was cancelled.');
  const { file, prefixArgs } = (deps.resolveClaude ?? resolveClaude)();

  const root = mkdtempSync(path.join(tmpdir(), 'plan2api-'));
  const work = path.join(root, 'work');
  let exited = Promise.resolve();
  try {
    mkdirSync(work);
    writeFileSync(path.join(root, 'system-prompt.txt'), systemPrompt, { mode: 0o600 });
    const output = await execute({
      file,
      args: [...prefixArgs, ...args],
      input: prompt,
      cwd: work,
      timeoutMs,
      signal,
      spawn: deps.spawn ?? nodeSpawn,
      exitGraceMs: deps.exitGraceMs ?? EXIT_GRACE_MS,
      watch: watcher?.watch ?? ((line) => watchEvent(parseEvents(line)[0])),
    });
    ({ exited } = output);
    if (watcher?.restarted) {
      throw new ClaudeError(
        'failed',
        'The connection to Claude broke in the middle of the answer. Send the request again.',
        { reported: true },
      );
    }
    const result = parseResult(output);
    if (!watcher) return result;
    watcher.start({ model: result.model });
    if (!watcher.text) watcher.send(result.text);
    return { ...result, text: watcher.text };
  } finally {
    // Windows cannot delete the working directory of a process that is still running.
    exited.then(() => removeDir(root));
  }
}

/** Returns the installed Claude Code version (for example "2.1.185"). */
export async function getClaudeVersion(deps = {}) {
  const { file, prefixArgs } = (deps.resolveClaude ?? resolveClaude)();
  const { code, stdout, stderr } = await execute({
    file,
    args: [...prefixArgs, '--version'],
    cwd: tmpdir(),
    timeoutMs: VERSION_TIMEOUT_MS,
    spawn: deps.spawn ?? nodeSpawn,
  });
  const version = /\d+\.\d+\.\d+\S*/.exec(stdout)?.[0];
  if (code !== 0 || !version) {
    throw new ClaudeError(
      'failed',
      `"claude --version" failed${stderr ? `: ${singleLine(stderr)}` : '.'}`,
    );
  }
  return version;
}

/**
 * True when the text of `claude --help` lists `--effort` as an option: a line that starts with it
 * (after any indentation and an optional short flag such as "-e, "). A description that merely
 * mentions the option, or a different option like `--effortless`, does not count.
 */
export function helpListsEffort(helpText) {
  return /^[ \t]*(?:-[A-Za-z],?[ \t]+)?--effort(?![\w-])/m.test(String(helpText));
}

/**
 * Whether the installed Claude Code lists `--effort` in `claude --help`. Older versions do not
 * know the option and would fail every request that passes it, so `plan2api start --effort` asks
 * once at start-up. Throws a ClaudeError if the help text cannot be read at all.
 */
export async function claudeSupportsEffort(deps = {}) {
  const { file, prefixArgs } = (deps.resolveClaude ?? resolveClaude)();
  const { code, stdout, stderr } = await execute({
    file,
    args: [...prefixArgs, '--help'],
    cwd: tmpdir(),
    timeoutMs: VERSION_TIMEOUT_MS,
    spawn: deps.spawn ?? nodeSpawn,
  });
  if (code !== 0 || !stdout.trim()) {
    throw new ClaudeError(
      'failed',
      `"claude --help" failed${stderr ? `: ${singleLine(stderr)}` : '.'}`,
    );
  }
  return helpListsEffort(stdout);
}
