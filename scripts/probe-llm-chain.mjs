// Live probe of every model slug in chatClient.ts's llmConfig() chain.
// Usage: node scripts/probe-llm-chain.mjs
// Reads keys from env (server/.env + ~/.hermes/.env loaded by caller).
// This script makes live provider calls. Command Code bills per token, so run
// it only after the operator approves paid API testing.

const commandCodeKey = process.env.COMMAND_CODE_API_KEY?.trim()
  || process.env.COMMANDCODE_API_KEY?.trim()
  || process.env.CMD_API_KEY?.trim();
const commandCodeModel = process.env.COMMAND_CODE_MODEL?.trim()
  || process.env.COMMANDCODE_MODEL?.trim()
  || 'deepseek/deepseek-v4.1-flash';

const PROBES = [
  { provider: 'command-code', baseUrl: 'https://api.commandcode.ai/provider/v1', keyEnv: 'COMMAND_CODE_API_KEY', key: commandCodeKey, models: [commandCodeModel] },
  // Pinned to the free router; do not replace with a paid OpenRouter slug.
  { provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY', models: ['openrouter/free'] },
  { provider: 'opencode-go', baseUrl: 'https://opencode.ai/zen/go/v1', keyEnv: 'OPENCODE_GO_API_KEY', models: ['deepseek-v4-flash', 'deepseek-v4-pro', 'kimi-k3'] },
  { provider: 'opencode-zen', baseUrl: 'https://opencode.ai/zen/v1', keyEnv: 'OPENCODE_ZEN_API_KEY', models: ['deepseek-v4-flash-free', 'hy3-free', 'nemotron-3-ultra-free'] },
  { provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', keyEnv: 'GEMINI_API_KEY', models: ['gemini-3.6-flash'] },
];

const body = JSON.stringify({
  model: 'X', messages: [{ role: 'user', content: 'Reply with the single word: pong' }], temperature: 0, max_tokens: 8,
});

for (const p of PROBES) {
  const key = p.key ?? process.env[p.keyEnv];
  if (!key) { console.log(`${p.provider}: SKIP (no ${p.keyEnv})`); continue; }
  for (const model of p.models) {
    const t0 = Date.now();
    try {
      const res = await fetch(`${p.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
          // OpenCode requires this header (mandatory 2026-09-06).
          ...(p.provider.startsWith('opencode') ? { 'x-opencode-session': 'sportsedge-probe' } : {}),
        },
        body: body.replace('"X"', JSON.stringify(model)),
        signal: AbortSignal.timeout(25_000),
      });
      const ms = Date.now() - t0;
      const text = await res.text();
      let note = '';
      try {
        const j = JSON.parse(text);
        note = j?.choices?.[0]?.message?.content?.trim().slice(0, 40) ?? (j?.error?.message ?? '').slice(0, 120);
      } catch { note = text.slice(0, 120); }
      console.log(`${p.provider}/${model}: HTTP ${res.status} (${ms}ms) ${res.status === 200 ? 'OK ->' : 'FAIL ->'} ${JSON.stringify(note)}`);
    } catch (e) {
      console.log(`${p.provider}/${model}: THROW ${e.name}: ${String(e.message).slice(0, 120)}`);
    }
  }
}
