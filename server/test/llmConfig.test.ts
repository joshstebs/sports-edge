import assert from 'node:assert/strict';
import test from 'node:test';
import { llmConfig, streamChatOnce } from '../src/llm/chatClient.js';

const KEY_NAMES = [
  'OPENROUTER_API_KEY',
  'COMMAND_CODE_API_KEY',
  'COMMANDCODE_API_KEY',
  'CMD_API_KEY',
  'OPENCODE_GO_API_KEY',
  'OPENCODE_ZEN_API_KEY',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'GROQ_API_KEY',
] as const;

type KeyName = (typeof KEY_NAMES)[number];

function withKeys(enabled: readonly KeyName[], run: () => void) {
  const previous = Object.fromEntries(KEY_NAMES.map((name) => [name, process.env[name]]));
  try {
    for (const name of KEY_NAMES) {
      if (enabled.includes(name)) process.env[name] = `test-${name.toLowerCase()}`;
      else delete process.env[name];
    }
    run();
  } finally {
    for (const name of KEY_NAMES) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
}

test('Command Code and free OpenRouter take precedence over legacy providers', () => {
  withKeys(KEY_NAMES, () => {
    const cfg = llmConfig();
    assert.equal(cfg.provider, 'command-code');
    assert.equal(cfg.model, 'deepseek/deepseek-v4.1-flash');
    assert.equal(cfg.fallback?.provider, 'openrouter');
    assert.equal(cfg.fallback?.model, 'openrouter/free');
    assert.equal(cfg.fallback?.fallback, undefined);
  });
  withKeys(['CMD_API_KEY'], () => {
    assert.equal(llmConfig().provider, 'command-code');
    assert.equal(llmConfig().fallback, undefined);
  });
});

test('Zen alone is valid but cannot suppress independent providers', () => {
  withKeys(['OPENCODE_ZEN_API_KEY'], () => {
    assert.equal(llmConfig().provider, 'opencode-zen');
    assert.equal(llmConfig().fallback, undefined);
  });
  withKeys(['GROQ_API_KEY', 'OPENCODE_ZEN_API_KEY'], () => {
    assert.equal(llmConfig().provider, 'groq');
    assert.equal(llmConfig().fallback?.provider, 'opencode-zen');
  });
});

test('provider fallback uses only actually configured credentials', () => {
  withKeys(['GROQ_API_KEY', 'GEMINI_API_KEY'], () => {
    const cfg = llmConfig();
    assert.equal(cfg.provider, 'groq');
    assert.equal(cfg.fallback?.provider, 'gemini');
    assert.equal(cfg.fallback?.fallback, undefined);
  });
  withKeys(['GEMINI_API_KEY'], () => assert.equal(llmConfig().provider, 'gemini'));
  withKeys(['OPENROUTER_API_KEY'], () => assert.equal(llmConfig().provider, 'openrouter'));
  withKeys(['OPENAI_API_KEY', 'OPENCODE_GO_API_KEY'], () => assert.equal(llmConfig().configured, false));
});


test('chat falls back from Command Code to free OpenRouter even with a paid model in the environment', async (t) => {
  const settings: Record<string, string | undefined> = {
    GROQ_API_KEY: undefined,
    GEMINI_API_KEY: undefined,
    OPENROUTER_API_KEY: 'router-test',
    OPENROUTER_MODEL: 'provider/router-model',
    COMMAND_CODE_API_KEY: undefined,
    COMMANDCODE_API_KEY: 'command-test',
  };
  const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(settings)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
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
    ['https://api.commandcode.ai/provider/v1/chat/completions', 'Bearer command-test', 'deepseek/deepseek-v4.1-flash', true, tools],
    ['https://openrouter.ai/api/v1/chat/completions', 'Bearer router-test', 'openrouter/free', true, tools],
  ]);
});
