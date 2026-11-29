import assert from 'node:assert/strict';
import test from 'node:test';
import { llmConfig, streamChatOnce } from '../src/llm/chatClient.js';

const ENV_NAMES = [
  'COMMAND_CODE_API_KEY',
  'COMMANDCODE_API_KEY',
  'CMD_API_KEY',
  'COMMAND_CODE_MODEL',
  'COMMANDCODE_MODEL',
  'OPENROUTER_API_KEY',
  'OPENROUTER_MODEL',
  'OPENCODE_GO_API_KEY',
  'OPENCODE_ZEN_API_KEY',
  'OPENCODE_ZEN_MODEL',
  'GEMINI_API_KEY',
  'GEMINI_MODEL',
  'OPENAI_API_KEY',
  'OPENAI_MODEL',
  'GROQ_API_KEY',
  'GROQ_MODEL',
] as const;

type EnvName = (typeof ENV_NAMES)[number];

function withEnv(values: Partial<Record<EnvName, string>>, run: () => void) {
  const previous = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  try {
    for (const name of ENV_NAMES) delete process.env[name];
    for (const [name, value] of Object.entries(values)) {
      if (value !== undefined) process.env[name] = value;
    }
    run();
  } finally {
    for (const name of ENV_NAMES) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
}

function useEnv(t: { after: (fn: () => void) => void }, values: Partial<Record<EnvName, string>>) {
  const previous = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  for (const name of ENV_NAMES) delete process.env[name];
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) process.env[name] = value;
  }
  t.after(() => {
    for (const name of ENV_NAMES) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  });
}

test('Command Code is primary and only the free OpenRouter router follows it', () => {
  withEnv({
    COMMAND_CODE_API_KEY: 'command-test',
    OPENROUTER_API_KEY: 'router-test',
    OPENROUTER_MODEL: 'openai/gpt-oss-120b',
    GROQ_API_KEY: 'groq-test',
    GEMINI_API_KEY: 'gemini-test',
    OPENCODE_ZEN_API_KEY: 'zen-test',
  }, () => {
    const cfg = llmConfig();
    assert.equal(cfg.provider, 'command-code');
    assert.equal(cfg.model, 'deepseek/deepseek-v4.1-flash');
    assert.equal(cfg.baseUrl, 'https://api.commandcode.ai/provider/v1');
    assert.equal(cfg.fallback?.provider, 'openrouter');
    assert.equal(cfg.fallback?.model, 'openrouter/free');
    assert.equal(cfg.fallback?.fallback, undefined);
  });
});

test('the configured Command Code model is used, with a safe default', () => {
  withEnv({ COMMAND_CODE_API_KEY: 'command-test' }, () => {
    assert.equal(llmConfig().model, 'deepseek/deepseek-v4.1-flash');
  });
  withEnv({ COMMAND_CODE_API_KEY: 'command-test', COMMAND_CODE_MODEL: 'deepseek/deepseek-v4-flash' }, () => {
    assert.equal(llmConfig().model, 'deepseek/deepseek-v4-flash');
  });
  withEnv({ COMMANDCODE_API_KEY: 'command-test', COMMANDCODE_MODEL: 'deepseek/deepseek-v4-pro' }, () => {
    const cfg = llmConfig();
    assert.equal(cfg.provider, 'command-code');
    assert.equal(cfg.model, 'deepseek/deepseek-v4-pro');
  });
  withEnv({
    CMD_API_KEY: 'command-test',
    COMMAND_CODE_MODEL: 'deepseek/deepseek-v4.1-flash',
    COMMANDCODE_MODEL: 'deepseek/deepseek-v4-pro',
  }, () => {
    assert.equal(llmConfig().model, 'deepseek/deepseek-v4.1-flash');
  });
  withEnv({ CMD_API_KEY: 'command-test' }, () => assert.equal(llmConfig().provider, 'command-code'));
});

test('OpenRouter alone is pinned to the free router even when OPENROUTER_MODEL is paid', () => {
  withEnv({ OPENROUTER_API_KEY: 'router-test', OPENROUTER_MODEL: 'openai/gpt-4o' }, () => {
    const cfg = llmConfig();
    assert.equal(cfg.provider, 'openrouter');
    assert.equal(cfg.model, 'openrouter/free');
    assert.equal(cfg.fallback, undefined);
  });
});

test('legacy providers are reachable only when neither primary key is configured', () => {
  withEnv({ GROQ_API_KEY: 'groq-test', GEMINI_API_KEY: 'gemini-test', OPENCODE_ZEN_API_KEY: 'zen-test' }, () => {
    const cfg = llmConfig();
    assert.equal(cfg.provider, 'groq');
    assert.equal(cfg.fallback?.provider, 'gemini');
    assert.equal(cfg.fallback?.fallback?.provider, 'opencode-zen');
    assert.equal(cfg.fallback?.fallback?.fallback, undefined);
  });
  withEnv({ GROQ_API_KEY: 'groq-test', COMMAND_CODE_API_KEY: 'command-test' }, () => {
    const cfg = llmConfig();
    assert.equal(cfg.provider, 'command-code');
    assert.equal(cfg.fallback, undefined);
  });
  withEnv({ GROQ_API_KEY: 'groq-test', OPENROUTER_API_KEY: 'router-test' }, () => {
    const cfg = llmConfig();
    assert.equal(cfg.provider, 'openrouter');
    assert.equal(cfg.fallback, undefined);
  });
});

test('unrecognized credentials do not create a provider', () => {
  withEnv({ OPENAI_API_KEY: 'openai-test', OPENCODE_GO_API_KEY: 'go-test' }, () => {
    assert.equal(llmConfig().configured, false);
  });
});

test('chat falls back from Command Code to free OpenRouter and never to legacy', async (t) => {
  useEnv(t, {
    COMMAND_CODE_API_KEY: 'command-test',
    COMMAND_CODE_MODEL: 'deepseek/deepseek-v4-flash',
    OPENROUTER_API_KEY: 'router-test',
    OPENROUTER_MODEL: 'openai/gpt-oss-120b',
    GROQ_API_KEY: 'groq-test',
    GEMINI_API_KEY: 'gemini-test',
    OPENCODE_ZEN_API_KEY: 'zen-test',
  });
  const requests: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    requests.push([url, new Headers(options.headers).get('Authorization'), body.model, body.stream, body.tools]);
    if (url.startsWith('https://api.commandcode.ai/')) return new Response('', { status: 401 });
    return new Response('data: {"choices":[{"delta":{"content":"pong"}}]}\n\ndata: [DONE]\n\n');
  });

  const tools = [{ type: 'function' as const, function: { name: 'get_odds', description: 'Get posted odds', parameters: {} } }];
  const result = await streamChatOnce(llmConfig(), [{ role: 'user', content: 'ping' }], tools);
  assert.equal(result.content, 'pong');
  assert.equal(result.modelUsed, 'openrouter/free');
  assert.deepEqual(requests, [
    ['https://api.commandcode.ai/provider/v1/chat/completions', 'Bearer command-test', 'deepseek/deepseek-v4-flash', true, tools],
    ['https://openrouter.ai/api/v1/chat/completions', 'Bearer router-test', 'openrouter/free', true, tools],
  ]);
});

test('a failed primary pair stops before any paid legacy provider', async (t) => {
  useEnv(t, {
    COMMAND_CODE_API_KEY: 'command-test',
    OPENROUTER_API_KEY: 'router-test',
    GROQ_API_KEY: 'groq-test',
    GEMINI_API_KEY: 'gemini-test',
    OPENCODE_ZEN_API_KEY: 'zen-test',
  });
  const requested: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requested.push(url);
    return new Response('', { status: 500 });
  });

  await assert.rejects(
    streamChatOnce(llmConfig(), [{ role: 'user', content: 'ping' }], []),
    /All LLM providers failed/,
  );
  assert.deepEqual(requested, [
    'https://api.commandcode.ai/provider/v1/chat/completions',
    'https://openrouter.ai/api/v1/chat/completions',
  ]);
});

test('a provider without a key fails locally instead of sending an undefined bearer token', async (t) => {
  useEnv(t, {});
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('fetch must not be called without a key');
  });
  const cfg = {
    configured: true,
    provider: 'command-code',
    model: 'deepseek/deepseek-v4.1-flash',
    models: ['deepseek/deepseek-v4.1-flash'],
    baseUrl: 'https://api.commandcode.ai/provider/v1',
  };

  await assert.rejects(streamChatOnce(cfg, [{ role: 'user', content: 'ping' }], []), /API key missing/);
  assert.equal(fetchMock.mock.callCount(), 0);
});
