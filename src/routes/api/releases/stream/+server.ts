import { json } from '@sveltejs/kit';
import { parseOptionalHomeMode } from '$lib/adult-classification';
import { isAdultAccessAuthorized, resolveServerAgeStatus } from '$lib/server/age-access';
import {
  getReleaseRealtimeState,
  subscribeReleaseEvents,
  type ReleaseChangeEvent
} from '$lib/server/releases-realtime';

const KEEPALIVE_INTERVAL_MS = 25_000;

function formatSseEvent(eventName: string, payload: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

export const GET = async ({ url, locals, cookies, platform, request, setHeaders }: any) => {
  const mode = parseOptionalHomeMode(url.searchParams.get('mode')) === 'ADULT' ? 'ADULT' : 'NORMAL';

  if (mode === 'ADULT') {
    const ageStatus = await resolveServerAgeStatus(locals, cookies, platform?.env);
    if (!isAdultAccessAuthorized(ageStatus)) {
      const deniedHeaders = {
        'cache-control': 'private, no-store, no-cache, must-revalidate',
        vary: 'Cookie, Authorization'
      };
      if (setHeaders) setHeaders(deniedHeaders);
      return json(
        { error: 'Conteúdo restrito a maiores de 18 anos' },
        { status: 403, headers: deniedHeaders }
      );
    }
  }

  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
  };

  let testUnsub: (() => void) | null = null;
  let subscribed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const pushEvent = (event: ReleaseChangeEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(formatSseEvent('release', event)));
        } catch {
          cleanup();
        }
      };

      testUnsub = subscribeReleaseEvents(mode, pushEvent);
      if (!testUnsub) {
        cleanup();
        return;
      }
      subscribed = true;
      unsubscribe = testUnsub;

      const initial = getReleaseRealtimeState(mode);
      controller.enqueue(
        encoder.encode(
          formatSseEvent('ready', {
            mode,
            seq: initial.seq,
            latestPublishedAt: initial.latestPublishedAt
          })
        )
      );

      pingTimer = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(': ping\n\n'));
        } catch {
          cleanup();
        }
      }, KEEPALIVE_INTERVAL_MS);
      if (typeof pingTimer.unref === 'function') pingTimer.unref();

      request?.signal?.addEventListener?.(
        'abort',
        () => {
          cleanup();
          try {
            controller.close();
          } catch {
            // Already closed
          }
        },
        { once: true }
      );
    },
    cancel() {
      cleanup();
    }
  });

  if (!subscribed) {
    return json(
      { error: 'Limite temporário de conexões em tempo real atingido' },
      {
        status: 503,
        headers: {
          'retry-after': '5',
          'cache-control': 'no-store'
        }
      }
    );
  }

  const sseHeaders = {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-store, no-transform',
    'x-accel-buffering': 'no',
    'x-accel-expires': '0',
    ...(mode === 'ADULT' ? { vary: 'Cookie, Authorization' } : {})
  };
  if (setHeaders) setHeaders(sseHeaders);

  return new Response(stream, {
    status: 200,
    headers: sseHeaders
  });
};
