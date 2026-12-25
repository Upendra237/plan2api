// Stand-in for the `claude` command, used by the tests. It never talks to Anthropic.
// Behaviour is chosen with FAKE_CLAUDE_MODE; FAKE_PID_FILE (optional) receives its pid.
//
// It prints Claude Code's stream-json format: one JSON event per line (an init message, the
// assistant message(s) that name the model which answered, and a final result with `modelUsage`).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const mode = process.env.FAKE_CLAUDE_MODE ?? 'echo';
const args = process.argv.slice(2);

// Model IDs the fake reports. Real ones look like "claude-sonnet-4-6".
const MAIN = 'claude-fake-1';
const HELPER = 'claude-helper-1';
const FALLBACK = 'claude-fallback-1';

if (process.env.FAKE_PID_FILE) writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));

if (args.includes('--version')) {
  console.log(mode === 'bad-version' ? 'not a version' : '9.9.9 (Claude Code)');
  process.exit(0);
}

if (args.includes('--help')) {
  if (mode === 'crash') {
    console.error('boom: something broke');
    process.exit(3);
  }
  // 'no-effort-help' stands for an old Claude Code that does not know --effort. The decoys are
  // text that mentions --effort without listing it as an option.
  const effortLines =
    mode === 'no-effort-help'
      ? [
          '  --effortless                          Not the option you are looking for',
          '  --verbose                             Print more (see --effort in newer versions)',
        ]
      : ['  --effort <level>                      Effort level (low, medium, high, xhigh, max)'];
  console.log(
    [
      'Usage: claude [options] [command] [prompt]',
      '',
      'Options:',
      '  -p, --print                           Print the answer and exit',
      '  --model <model>                       Model for the current session',
      ...effortLines,
      '  -h, --help                            Display help for command',
      '',
    ].join('\n'),
  );
  process.exit(0);
}

const emit = (...events) => {
  for (const event of events) console.log(JSON.stringify(event));
};
const init = (model) => ({ type: 'system', subtype: 'init', model });
const assistant = (model) => ({
  type: 'assistant',
  message: { model, role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
});
// The events that --include-partial-messages adds.
const stream = (event) => ({ type: 'stream_event', event, parent_tool_use_id: null });
const textDelta = (text) =>
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
const thinkingDelta = (thinking) =>
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } });
const messageStart = () =>
  stream({
    type: 'message_start',
    message: {
      model: MAIN,
      usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 1 },
    },
  });
const messageDelta = (stopReason, outputTokens) =>
  stream({
    type: 'message_delta',
    delta: { stop_reason: stopReason },
    usage: { output_tokens: outputTokens },
  });
const message = (id, text, extra = {}) => ({
  type: 'assistant',
  message: { id, model: MAIN, role: 'assistant', content: [{ type: 'text', text }], ...extra },
});
const usage = (inputTokens, outputTokens) => ({
  inputTokens,
  outputTokens,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
});
const result = (text, extra = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: text,
  usage: {
    input_tokens: 10,
    cache_creation_input_tokens: 2,
    cache_read_input_tokens: 5,
    output_tokens: 3,
  },
  ...extra,
});

function respond(stdin) {
  switch (mode) {
    case 'echo': {
      // Normal case: one model, which is the one that answered.
      let system = null;
      try {
        system = readFileSync('../system-prompt.txt', 'utf8');
      } catch {
        // No system prompt file next to the working directory.
      }
      const report = { stdin, args, cwd: process.cwd(), entries: readdirSync('.'), system };
      emit(
        init(MAIN),
        assistant(MAIN),
        result(JSON.stringify(report), { modelUsage: { [MAIN]: usage(10, 3) } }),
      );
      break;
    }
    case 'multi-model':
      // A helper model is listed first AND has more output tokens than the model that answered.
      // There is no init message here, so only the assistant message says who answered.
      emit(
        assistant(MAIN),
        result('hi', { modelUsage: { [HELPER]: usage(500, 12), [MAIN]: usage(140, 4) } }),
      );
      break;
    case 'switched':
      // The init message names the model that was configured, but another one wrote the answer.
      emit(
        init(MAIN),
        assistant(FALLBACK),
        result('hi', { modelUsage: { [HELPER]: usage(500, 12), [FALLBACK]: usage(100, 4) } }),
      );
      break;
    case 'two-authors':
      // Two models wrote assistant messages (for example after a fallback): most output wins.
      emit(
        init(MAIN),
        assistant(MAIN),
        assistant(FALLBACK),
        result('hi', {
          modelUsage: {
            [MAIN]: usage(100, 5),
            [FALLBACK]: usage(100, 30),
            [HELPER]: usage(500, 12),
          },
        }),
      );
      break;
    case 'usage-only':
      // The plain `json` format: one result object, with no init or assistant events.
      emit(result('hi', { modelUsage: { [HELPER]: usage(500, 3), [MAIN]: usage(140, 20) } }));
      break;
    case 'console-login':
      // Logged in with a Claude Console account, which bills an API key.
      emit({ ...init(MAIN), apiKeySource: '/login managed key' }, assistant(MAIN), result('hi'));
      break;
    case 'plan-login':
      emit({ ...init(MAIN), apiKeySource: 'none' }, assistant(MAIN), result('hi'));
      break;
    case 'slow-exit': {
      // Gives its result and then does not exit by itself.
      const { pid } = process;
      emit(init(MAIN), assistant(MAIN), result(JSON.stringify({ pid, cwd: process.cwd() })));
      setInterval(() => {}, 1000);
      break;
    }
    case 'init-only':
      emit(init(MAIN), result('hi'));
      break;
    case 'no-model-info':
      emit(result('hi'));
      break;
    case 'events':
      // Older versions print one array of events.
      console.log(
        JSON.stringify([
          { type: 'system' },
          result('from events', { modelUsage: { [MAIN]: usage(1, 2) } }),
        ]),
      );
      break;
    case 'stream':
      // Thinking first, then text in small pieces.
      emit(
        init(MAIN),
        messageStart(),
        thinkingDelta('hmm'),
        textDelta('Hé'),
        textDelta('llo'),
        message('msg_1', 'Héllo'),
        messageDelta('end_turn', 3),
        result('Héllo', { stop_reason: 'end_turn' }),
      );
      break;
    case 'stream-fallback':
      // The stream broke, and a request without streaming brought the same text and more.
      emit(
        init(MAIN),
        messageStart(),
        textDelta('one'),
        message('msg_1', 'one two', { stop_reason: 'end_turn' }),
        result('one two'),
      );
      break;
    case 'stream-restarted':
      // The stream broke and Claude Code asked again. It must be stopped, so the fake never exits.
      emit(init(MAIN), messageStart(), textDelta('one'), messageStart(), textDelta('another'));
      setInterval(() => {}, 1000);
      break;
    case 'refusal':
      // As Claude Code 2.1.358 does it: the refused text, one more attempt, then an error of its own.
      emit(
        init(MAIN),
        messageStart(),
        textDelta('Well'),
        message('msg_1', 'Well'),
        messageDelta('refusal', 1),
        messageStart(),
        message('msg_2', 'API Error: flagged', { model: '<synthetic>', stop_reason: 'refusal' }),
        messageDelta('refusal', 1),
        result('API Error: flagged', { is_error: true, stop_reason: 'refusal' }),
      );
      process.exit(1);
      break;
    case 'stream-login-error':
      // Claude Code writes its own errors as an assistant message with a made-up model.
      emit(
        init(MAIN),
        message('msg_1', 'Please run /login', {
          model: '<synthetic>',
          stop_reason: 'stop_sequence',
        }),
        result('Please run /login', { is_error: true }),
      );
      process.exit(1);
      break;
    case 'limit-reached':
      // The answer is cut at the output limit. The real Claude Code then asks Claude to continue,
      // so the fake keeps running until it is killed, like a run that would use more tokens.
      emit(
        init(MAIN),
        message('msg_0', 'from an attempt that was retried '),
        messageStart(),
        textDelta('one two'),
        message('msg_1', 'one two'),
        messageDelta('max_tokens', 2),
        message('msg_2', 'three four'),
      );
      setInterval(() => {}, 1000);
      break;
    case 'limit-reached-thinking':
      // The limit was used up by thinking, before any text.
      emit(
        init(MAIN),
        message('msg_1', '', { content: [{ type: 'thinking', thinking: 'hmm' }] }),
        messageDelta('max_tokens', 2),
      );
      setInterval(() => {}, 1000);
      break;
    case 'limit-reached-no-stream':
      // Claude Code fell back to a request without streaming: only the assistant message says so.
      emit(
        init(MAIN),
        message('msg_1', 'one two', {
          stop_reason: 'max_tokens',
          usage: { input_tokens: 10, output_tokens: 2 },
        }),
      );
      setInterval(() => {}, 1000);
      break;
    case 'long-stream': {
      // 20 MB of text events for an answer that fits: only the final message and result matter.
      const delta = textDelta('x'.repeat(512 * 1024));
      emit(init(MAIN), ...Array.from({ length: 40 }, () => delta));
      emit(message('msg_1', 'done'), messageDelta('end_turn', 3));
      // No newline at the end: the last line must still be read.
      process.stdout.write(JSON.stringify(result('done', { stop_reason: 'end_turn' })));
      break;
    }
    case 'cut-result':
      // A finished run whose result says that the model's own limit was reached.
      emit(init(MAIN), assistant(MAIN), result('hi', { stop_reason: 'max_tokens' }));
      break;
    case 'api-error':
      emit(result('model not found', { is_error: true, api_error_status: 404 }));
      process.exit(1);
      break;
    case 'crash':
      console.error('boom: something broke');
      process.exit(3);
      break;
    case 'garbage':
      console.log('this is not json');
      break;
    default:
      console.error(`unknown FAKE_CLAUDE_MODE ${mode}`);
      process.exit(4);
  }
}

if (mode === 'sleep') {
  // Never answers: used to test the timeout and cancellation (the process must be killed).
  process.stdin.resume();
  setInterval(() => {}, 1000);
} else {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => (stdin += chunk));
  process.stdin.on('end', () => respond(stdin));
}
