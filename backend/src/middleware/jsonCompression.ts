import compression from 'compression';
import type { RequestHandler } from 'express';
import { constants as zlibConstants } from 'zlib';

/** `application/json`, and the `+json` types that carry one (`application/ld+json`). */
const JSON_TYPE = /^application\/(?:[a-z0-9.+-]+\+)?json\b/i;

/**
 * gzip/brotli for the orchestrator's JSON answers, mounted under `/api`.
 *
 * The reply this exists for is `GET /api/projects/:id/chat`: the whole recent
 * transcript, 2.1 MB at p50 and 18.6 MB at its largest, sent fresh on every
 * load and every poll (an investigation measured 95.5 GB of decoded bodies in a
 * week). JSON transcripts compress 5 to 10×, and the browser's transfer and
 * parse time is a large part of a slow chat open.
 *
 * Why here and not `mod_deflate` in `deploy/apache.conf`: there is no single
 * proxy to put it in. Production is a container behind the ALB (`server:
 * awselb/2.0`, and the ALB compresses nothing), a host runs the nginx gateway
 * on :3040 with no `gzip`, and only some hosts use the Apache snippet at all.
 * One middleware is the one place that covers every deployment path.
 *
 * JSON only, deliberately. Static assets are immutable and cached by the
 * browser; a binary download, an image, a proxied box response and a
 * `text/event-stream` are not ours to touch, and compressing a stream buffers
 * it. The desktop relay and the port-forward routers are mounted ahead of this
 * in `index.ts`, so their responses never reach it.
 */
export function jsonCompression(): RequestHandler {
  return compression({
    // Multi-megabyte JSON: level 4 buys most of level 6's ratio for a fraction
    // of the CPU, and the CPU is spent on the hermetic side of the wire.
    // Gzip/zlib only — brotli reads its own options, set below.
    level: 4,
    // Brotli quality 4, the same trade. `compression` 1.8.2 happens to default
    // brotli to quality 4 too, but that is the module's default, not this
    // middleware's: spelled out so the value the PR measured is the one served,
    // and a dependency bump cannot quietly move it to Node's default of 11.
    brotli: { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } },
    // A 1 KB floor keeps a poll's `{}` and every small answer on the wire
    // unchanged; the default, spelled out because the chat reply's size is the
    // whole point of this middleware.
    threshold: 1024,
    filter(req, res) {
      const type = res.getHeader('Content-Type');
      if (typeof type !== 'string' || !JSON_TYPE.test(type)) return false;
      // compression.filter declines an `x-no-compression` request and a type it
      // cannot compress (an image of a chart, say). The module itself then skips
      // an existing Content-Encoding, `Cache-Control: no-transform`, a HEAD and
      // anything under the threshold; a 304 is already declined above, because
      // Express strips its Content-Type before the headers go out.
      return compression.filter(req, res);
    },
  });
}
