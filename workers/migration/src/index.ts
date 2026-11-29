/**
 * Migration spike — the platform capabilities SportsEdge actually depends on,
 * exercised on real workerd, without touching production or any provider.
 *
 * This is not the ported API. It is the part that must be proven *before* a port
 * is worth planning: static assets with SPA fallback, an API route on the same
 * origin, streaming responses (the chat route is SSE), a Cron Trigger with
 * durable state, and — the decisive question — whether `node:crypto`'s scrypt
 * exists here, because every stored password hash in this app is scrypt.
 *
 * Everything here is throwaway scaffolding; the findings live in
 * `docs/platform/cloudflare-migration-readiness.md`.
 */

interface Env {
  ASSETS: Fetcher;
  SPIKE_KV: KVNamespace;
  THE_ODDS_API_KEY?: string;
  AUTH_SESSION_SECRET?: string;
  STRIPE_SECRET_KEY?: string;
  UPSTASH_REDIS_REST_URL?: string;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

async function probeScrypt(): Promise<{ available: boolean; detail: string }> {
  try {
    const nodeCrypto = await import('node:crypto');
    const scrypt = (nodeCrypto as unknown as { scryptSync?: unknown }).scryptSync;
    if (typeof scrypt !== 'function') return { available: false, detail: 'scryptSync is not exported' };
    (scrypt as (a: string, b: string, c: number) => unknown)('probe', 'salt', 32);
    return { available: true, detail: 'scryptSync returned a key' };
  } catch (error) {
    return { available: false, detail: (error as Error).message };
  }
}

/**
 * The scheduled body, callable from the trigger and from a probe route.
 *
 * Cloudflare invokes `scheduled()` itself; there is no way to fire a real Cron
 * Trigger locally once an assets binding owns the fallback, so the same function
 * is exposed to the test as a request. That proves the handler and its durable
 * write on workerd; the trigger firing is verified on staging with `wrangler
 * tail` after deployment.
 */
async function runScheduled(env: Env, scheduledTime: number): Promise<{ runs: number; lastRunAt: string }> {
  const runs = Number((await env.SPIKE_KV.get('cron-runs')) ?? '0') + 1;
  const lastRunAt = new Date(scheduledTime).toISOString();
  await env.SPIKE_KV.put('cron-runs', String(runs));
  await env.SPIKE_KV.put('cron-last', lastRunAt);
  return { runs, lastRunAt };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/health') {
      return json({ ok: true, runtime: 'workerd', service: 'sportsedge-migration-spike' });
    }

    if (url.pathname === '/api/diagnostics') {
      const scrypt = await probeScrypt();
      return json({
        runtime: {
          userAgent: request.headers.get('user-agent') ?? null,
          hasProcess: typeof process !== 'undefined',
          hasBuffer: typeof Buffer !== 'undefined',
          // Workers replaces this per request; a spike does not store anything.
          region: (request as unknown as { cf?: { colo?: string } }).cf?.colo ?? null,
        },
        nodeCompat: { scrypt },
        secretsConfigured: {
          THE_ODDS_API_KEY: Boolean(env.THE_ODDS_API_KEY),
          AUTH_SESSION_SECRET: Boolean(env.AUTH_SESSION_SECRET),
          STRIPE_SECRET_KEY: Boolean(env.STRIPE_SECRET_KEY),
          UPSTASH_REDIS_REST_URL: Boolean(env.UPSTASH_REDIS_REST_URL),
        },
      });
    }

    // The shape the chat route needs: server-sent events written incrementally.
    if (url.pathname === '/api/stream') {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const event of ['open', 'token', 'done']) {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify({ event })}\n\n`));
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          controller.close();
        },
      });
      return new Response(stream, {
        headers: {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        },
      });
    }

    // Proves durable state is reachable from a Cron Trigger and from a request.
    if (url.pathname === '/api/cron-status') {
      const runs = Number((await env.SPIKE_KV.get('cron-runs')) ?? '0');
      const lastRunAt = await env.SPIKE_KV.get('cron-last');
      return json({ runs, lastRunAt });
    }

    if (url.pathname === '/api/cron/run-now' && request.method === 'POST') {
      return json(await runScheduled(env, Date.now()));
    }

    if (url.pathname.startsWith('/api/')) return json({ error: 'not_found' }, 404);

    // Anything else is the SPA; the assets binding owns that, but this keeps the
    // fallback explicit if the worker is ever run first.
    return env.ASSETS.fetch(request);
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await runScheduled(env, controller.scheduledTime ?? Date.now());
  },
};
