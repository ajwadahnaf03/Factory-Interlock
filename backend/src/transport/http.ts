/**
 * REST + SSE transport on node:http (zero runtime dependencies). Thin: it parses/validates
 * request shapes, calls the service, and maps DomainError codes to HTTP statuses.
 * It never writes signal states — only intents/commands reach the domain.
 */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JunctionService } from '../app/junctionService.ts';
import { BEHAVIORS, type SimulatedController } from '../controller/simulatedController.ts';
import { DIRECTIONS, DomainError, type Direction, type OperatorCommand, type SignalMap } from '../domain/index.ts';

const STATUS: Record<string, number> = {
  VALIDATION_ERROR: 422,
  NOT_FOUND: 404,
  CONFLICT: 409,
  VERSION_CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  COMMAND_REJECTED: 409,
  INVARIANT_VIOLATION: 409,
  BAD_REQUEST: 400,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
};

class HttpError extends Error {
  readonly code: string;
  readonly details?: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

type Handler = (ctx: { req: IncomingMessage; params: Record<string, string>; query: URLSearchParams; body: () => Promise<any> }) =>
  | Promise<unknown>
  | unknown;

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
  status?: number;
}

export interface HttpDeps {
  service: JunctionService;
  controller: SimulatedController;
  staticDir?: string;
}

export function createHttpServer({ service, controller, staticDir }: HttpDeps): Server {
  const routes: Route[] = [];
  const route = (method: string, path: string, handler: Handler, status = 200) => {
    const keys: string[] = [];
    const pattern = new RegExp(
      '^' + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '/?$',
    );
    routes.push({ method, pattern, keys, handler, status });
  };

  route('GET', '/api/health', () => ({ ok: true, time: Date.now() }));

  route('GET', '/api/junctions', () => ({ items: service.list() }));
  route('POST', '/api/junctions', async ({ body }) => service.createJunction(await body()), 201);
  route('GET', '/api/junctions/:id', ({ params }) => service.view(params.id));

  route('POST', '/api/junctions/:id/commands', async ({ params, body }) => {
    const cmd = parseCommand(await body());
    const outcome = await service.command(params.id, cmd);
    return { outcome, junction: service.view(params.id) };
  });

  route('GET', '/api/junctions/:id/history', ({ params, query }) => {
    const n = (k: string) => {
      const v = query.get(k);
      if (v === null || v === '') return undefined;
      const parsed = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
      if (Number.isNaN(parsed)) throw new HttpError('BAD_REQUEST', `${k} must be epoch ms or ISO date`);
      return parsed;
    };
    const types = (query.get('type') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const page = service.history(params.id, {
      types,
      direction: query.get('direction') || undefined,
      mode: query.get('mode') || undefined,
      actor: query.get('actor') || undefined,
      since: n('since'),
      until: n('until'),
      beforeId: n('before_id'),
      limit: n('limit'),
    });
    return { ...page, availableTypes: service.auditTypes(params.id) };
  });

  route('POST', '/api/telemetry/events', async ({ body }) => service.ingestTelemetry(await body()), 202);

  route('POST', '/api/controller/ack', async ({ body }) => {
    const b = await body();
    if (!b || typeof b !== 'object') throw new HttpError('VALIDATION_ERROR', 'Body must be an object');
    const junctionId = String(b.junction_id ?? '');
    if (!service.has(junctionId)) throw new DomainError('NOT_FOUND', `Junction ${junctionId} not found`);
    const kinds = ['ACK', 'NACK', 'OFFLINE', 'DELAYED_ACK'] as const;
    if (!kinds.includes(b.response)) throw new HttpError('VALIDATION_ERROR', `response must be one of ${kinds.join(', ')}`);
    const delayMs = b.delay_ms === undefined ? undefined : Number(b.delay_ms);
    if (delayMs !== undefined && (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 60000)) {
      throw new HttpError('VALIDATION_ERROR', 'delay_ms must be 0..60000');
    }
    const reported = b.reported_signals === undefined ? undefined : parseSignals(b.reported_signals);
    controller.respond(junctionId, b.response, {
      commandId: typeof b.command_id === 'string' ? b.command_id : undefined,
      delayMs,
      reportedSignals: reported,
      reason: typeof b.reason === 'string' ? b.reason : undefined,
    });
    return { accepted: true, response: b.response, scheduledInMs: b.response === 'DELAYED_ACK' ? (delayMs ?? 4000) : 0 };
  }, 202);

  route('GET', '/api/controller/:id', ({ params }) => {
    service.view(params.id);
    return { junctionId: params.id, behavior: controller.getBehavior(params.id), behaviors: BEHAVIORS };
  });
  route('PUT', '/api/controller/:id/behavior', async ({ params, body }) => {
    service.view(params.id);
    const b = await body();
    if (b.mode !== undefined && !BEHAVIORS.includes(b.mode)) {
      throw new HttpError('VALIDATION_ERROR', `mode must be one of ${BEHAVIORS.join(', ')}`);
    }
    if (b.ack_delay_ms !== undefined && !(Number(b.ack_delay_ms) >= 0 && Number(b.ack_delay_ms) <= 60000)) {
      throw new HttpError('VALIDATION_ERROR', 'ack_delay_ms must be 0..60000');
    }
    const behavior = controller.setBehavior(params.id, {
      ...(b.mode ? { mode: b.mode } : {}),
      ...(b.ack_delay_ms !== undefined ? { ackDelayMs: Number(b.ack_delay_ms) } : {}),
    });
    return { junctionId: params.id, behavior };
  });

  const server = createServer(async (req, res) => {
    setCors(res);
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/api/stream') return sse(req, res, url, service, controller);
    if (req.method === 'GET' && url.pathname === '/api/openapi.json') return sendJson(res, 200, openApiSpec(req));
    if (req.method === 'GET' && (url.pathname === '/docs' || url.pathname === '/docs/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return void res.end(DOCS_HTML);
    }

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.pattern.exec(url.pathname);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      try {
        const data = await r.handler({ req, params, query: url.searchParams, body: () => readJson(req) });
        return sendJson(res, r.status ?? 200, data);
      } catch (err) {
        return sendError(res, err);
      }
    }
    if (url.pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `No route ${req.method} ${url.pathname}` } });
    }
    if (staticDir && req.method === 'GET') return serveStatic(res, staticDir, url.pathname);
    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  });
  return server;
}

/* ------------------------------------------------------------------ parsing */

function parseCommand(b: any): OperatorCommand {
  if (!b || typeof b !== 'object') throw new HttpError('VALIDATION_ERROR', 'Body must be an object');
  const operatorId = typeof b.operator_id === 'string' && b.operator_id.trim() ? b.operator_id.trim().slice(0, 64) : null;
  if (!operatorId) throw new HttpError('VALIDATION_ERROR', 'operator_id is required');
  if ('signals' in b || 'state' in b || 'desired_signals' in b) {
    throw new HttpError('VALIDATION_ERROR', 'Raw signal writes are not allowed; submit an intent (MANUAL_GREEN_REQUEST)');
  }
  const expectedVersion = b.expected_version === undefined ? undefined : Number(b.expected_version);
  if (expectedVersion !== undefined && !Number.isSafeInteger(expectedVersion)) {
    throw new HttpError('VALIDATION_ERROR', 'expected_version must be an integer');
  }
  if (b.type === 'RETURN_TO_AUTOMATIC') return { type: 'RETURN_TO_AUTOMATIC', operatorId, expectedVersion };
  if (b.type === 'MANUAL_GREEN_REQUEST') {
    if (b.direction !== undefined && !DIRECTIONS.includes(b.direction)) {
      throw new HttpError('VALIDATION_ERROR', `direction must be one of ${DIRECTIONS.join(', ')}`);
    }
    const ttlMs = b.ttl_ms === undefined ? undefined : Number(b.ttl_ms);
    if (ttlMs !== undefined && !Number.isFinite(ttlMs)) throw new HttpError('VALIDATION_ERROR', 'ttl_ms must be a number');
    return {
      type: 'MANUAL_GREEN_REQUEST',
      operatorId,
      phaseId: typeof b.phase_id === 'string' ? b.phase_id : undefined,
      direction: b.direction as Direction | undefined,
      ttlMs,
      expectedVersion,
    };
  }
  throw new HttpError('VALIDATION_ERROR', 'type must be MANUAL_GREEN_REQUEST or RETURN_TO_AUTOMATIC');
}

function parseSignals(v: any): SignalMap {
  if (!v || typeof v !== 'object') throw new HttpError('VALIDATION_ERROR', 'reported_signals must be an object');
  const out: SignalMap = {};
  for (const [k, c] of Object.entries(v)) {
    if (!DIRECTIONS.includes(k as Direction) || !['GREEN', 'YELLOW', 'RED'].includes(c as string)) {
      throw new HttpError('VALIDATION_ERROR', 'reported_signals must map directions to GREEN|YELLOW|RED');
    }
    out[k as Direction] = c as any;
  }
  return out;
}

async function readJson(req: IncomingMessage): Promise<any> {
  const ct = req.headers['content-type'] ?? '';
  if (!ct.includes('application/json')) throw new HttpError('UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new HttpError('PAYLOAD_TOO_LARGE', 'Body exceeds 64KB');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
  } catch {
    throw new HttpError('BAD_REQUEST', 'Body is not valid JSON');
  }
}

/* ------------------------------------------------------------------ responses */

function setCors(res: ServerResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function sendError(res: ServerResponse, err: unknown) {
  if (err instanceof DomainError || err instanceof HttpError) {
    return sendJson(res, STATUS[err.code] ?? 400, { error: { code: err.code, message: err.message, details: err.details } });
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('UNIQUE constraint failed: processed_events')) {
    return sendJson(res, 409, { error: { code: 'IDEMPOTENCY_CONFLICT', message: 'event_id already processed' } });
  }
  console.error('[http] unhandled', err);
  sendJson(res, 500, { error: { code: 'INTERNAL', message: 'Internal error' } });
}

/* ------------------------------------------------------------------ SSE */

function sse(req: IncomingMessage, res: ServerResponse, url: URL, service: JunctionService, controller: SimulatedController) {
  const junctionId = url.searchParams.get('junction_id');
  if (!junctionId || !service.has(junctionId)) {
    return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'junction_id query param must name an existing junction' } });
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  let pending = false;
  const push = () => {
    if (pending) return;
    pending = true;
    setImmediate(() => {
      pending = false;
      const payload = { ...service.view(junctionId), controllerBehavior: controller.getBehavior(junctionId) };
      res.write(`event: snapshot\ndata: ${JSON.stringify(payload)}\n\n`);
    });
  };
  const onChange = (id: string) => id === junctionId && push();
  service.on('change', onChange);
  const heartbeat = setInterval(push, 1000); // keeps countdowns live + detects dead connections
  push();
  req.on('close', () => {
    clearInterval(heartbeat);
    service.off('change', onChange);
  });
}

/* ------------------------------------------------------------------ API docs */

const SPEC_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../openapi.json');
let specCache: any = null;

/** Serves openapi.json with this server listed first, so "Try it out" hits the right host. */
function openApiSpec(req: IncomingMessage) {
  specCache ??= JSON.parse(readFileSync(SPEC_PATH, 'utf8'));
  const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0];
  const here = `${proto}://${req.headers['x-forwarded-host'] ?? req.headers.host}`;
  return { ...specCache, servers: [{ url: here, description: 'This server' }, ...specCache.servers.filter((s: any) => s.url !== here)] };
}

const DOCS_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Factory Interlock API</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="ui"></div><script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: '/api/openapi.json', dom_id: '#ui', tryItOutEnabled: true, docExpansion: 'list' });</script></body></html>`;

/* ------------------------------------------------------------------ static frontend */

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
};

function serveStatic(res: ServerResponse, dir: string, pathname: string) {
  const safe = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = join(dir, safe);
  if (!file.startsWith(dir) || !existsSync(file) || statSync(file).isDirectory()) file = join(dir, 'index.html');
  if (!existsSync(file)) return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Frontend not built' } });
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
}
