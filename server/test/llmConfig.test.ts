import assert from 'node:assert/strict';
import test from 'node:test';
import { isBlockedModel, llmConfig } from '../src/llm/chatClient.js';

const KEY_NAMES = [
  'OPENROUTER_API_KEY',
  'OPENCODE_GO_API_KEY',
  'OPENCODE_ZEN_API_KEY',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'GROQ_API_KEY',
] as const;

type KeyName = (typeof KEY_NAMES)[number];

const MODEL_NAMES = ['GROQ_MODEL', 'GEMINI_MODEL', 'OPENROUTER_MODEL', 'OPENCODE_ZEN_MODEL'] as const;
type ModelName = (typeof MODEL_NAMES)[number];

// Zen has no default model, so tests that expect Zen in the chain name one.
function withKeys(enabled: readonly KeyName[], run: () => void,
  models: Partial<Record<ModelName, string>> = { OPENCODE_ZEN_MODEL: 'zen-fixture-model' }) {
  const names = [...KEY_NAMES, ...MODEL_NAMES];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of KEY_NAMES) {
      if (enabled.includes(name)) process.env[name] = `test-${name.toLowerCase()}`;
      else delete process.env[name];
    }
    for (const name of MODEL_NAMES) {
      if (models[name] !== undefined) process.env[name] = models[name];
      else delete process.env[name];
    }
    run();
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
}

test('configured independent providers form an ordered fallback chain', () => {
  withKeys(KEY_NAMES, () => {
    const cfg = llmConfig();
    assert.equal(cfg.provider, 'groq');
    assert.equal(cfg.model, 'openai/gpt-oss-120b');
    assert.equal(cfg.fallback?.provider, 'gemini');
    assert.equal(cfg.fallback?.fallback?.provider, 'openrouter');
    assert.equal(cfg.fallback?.fallback?.fallback?.provider, 'opencode-zen');
    assert.equal(cfg.fallback?.fallback?.fallback?.reasoningEffort, 'high');
    assert.equal(cfg.fallback?.fallback?.fallback?.fallback, undefined);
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

test('Groq gpt-oss-120b is the default model and Zen needs an explicit model', () => {
  withKeys(['GROQ_API_KEY'], () => assert.equal(llmConfig().model, 'openai/gpt-oss-120b'), {});
  withKeys(['OPENCODE_ZEN_API_KEY'], () => assert.equal(llmConfig().configured, false), {});
  withKeys(['GROQ_API_KEY', 'OPENCODE_ZEN_API_KEY'], () => {
    assert.equal(llmConfig().provider, 'groq');
    assert.equal(llmConfig().fallback, undefined);
  }, {});
});

test('DeepSeek models and router aliases are refused on every provider', () => {
  for (const model of ['deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash-fast', 'DeepSeek-R2', 'openrouter/free', 'openrouter/free:fast', 'openrouter/auto']) {
    assert.equal(isBlockedModel(model), true, model);
  }
  for (const model of ['openai/gpt-oss-120b', 'gemini-3.6-flash', 'zen-fixture-model']) {
    assert.equal(isBlockedModel(model), false, model);
  }
  withKeys(KEY_NAMES, () => {
    const providers: string[] = [];
    for (let cfg: ReturnType<typeof llmConfig> | undefined = llmConfig(); cfg?.configured; cfg = cfg.fallback) {
      providers.push(cfg.provider);
      assert.equal(isBlockedModel(cfg.model), false, cfg.model);
    }
    assert.deepEqual(providers, ['gemini']);
  }, {
    GROQ_MODEL: 'deepseek-r2-distill',
    OPENROUTER_MODEL: 'openrouter/free',
    OPENCODE_ZEN_MODEL: 'deepseek-v4.1-flash',
  });
  withKeys(['OPENCODE_ZEN_API_KEY'], () => assert.equal(llmConfig().configured, false),
    { OPENCODE_ZEN_MODEL: 'deepseek-v4.1-flash' });
});
