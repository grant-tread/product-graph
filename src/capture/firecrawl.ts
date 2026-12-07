import type { CaptureInput } from '../types.ts';
import { validateCaptureInput } from '../validate.ts';

export interface FirecrawlConfig {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly timeoutMs: number;
}

/** Every live-capture failure. The message never contains the api key. */
export class CaptureError extends Error {}

const DEFAULT_BASE_URL = 'http://127.0.0.1:3002';
const DEFAULT_TIMEOUT_MS = 60000;
const ABORT_GRACE_MS = 5000;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_ERROR_CHARS = 200;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 600000;

/** The one place an error is built: the api key is redacted from every message. */
function fail(cfg: Pick<FirecrawlConfig, 'apiKey'>, msg: string): CaptureError {
  return new CaptureError(cfg.apiKey ? msg.replaceAll(cfg.apiKey, '***') : msg);
}

/** Read the body as text, cancelling the stream once it passes the cap. */
async function readCapped(res: Response, cfg: FirecrawlConfig): Promise<string> {
  const tooBig = () => fail(cfg, 'firecrawl response too large');
  if (Number(res.headers.get('content-length')) > MAX_BODY_BYTES) throw tooBig();
  if (!res.body) {
    const t = await res.text();
    if (t.length > MAX_BODY_BYTES) throw tooBig();
    return t;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw tooBig();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isHttpUrl(s: string): boolean {
  try {
    const p = new URL(s).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
}

export function firecrawlConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): FirecrawlConfig {
  const baseUrl = (env.FIRECRAWL_API_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  if (!isHttpUrl(baseUrl) || /[?#]/.test(baseUrl)) {
    throw new CaptureError('FIRECRAWL_API_URL must be an http(s) URL without query or fragment');
  }
  const rawTimeout = env.FIRECRAWL_TIMEOUT_MS;
  const timeoutMs = rawTimeout ? Number(rawTimeout) : DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new CaptureError(`FIRECRAWL_TIMEOUT_MS must be an integer from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}`);
  }
  const apiKey = env.FIRECRAWL_API_KEY || undefined;
  return apiKey ? { baseUrl, apiKey, timeoutMs } : { baseUrl, timeoutMs };
}

function clip(v: unknown): string {
  const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_CHARS) : '';
  return t ? `: ${t}` : '';
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** POST /v2/scrape on a self-hosted Firecrawl, rawHtml only; our extractor does the parsing. */
export async function captureLive(
  url: string,
  cfg: FirecrawlConfig,
  fetchFn: typeof fetch = fetch,
  now: () => Date = () => new Date(),
): Promise<CaptureInput> {
  if (!isHttpUrl(url)) throw fail(cfg, 'url must be an absolute http(s) URL');

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  let text: string;
  let status: number;
  let statusText: string;
  try {
    const res = await fetchFn(`${cfg.baseUrl}/v2/scrape`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url, formats: ['rawHtml'], onlyMainContent: false, timeout: cfg.timeoutMs }),
      signal: AbortSignal.timeout(cfg.timeoutMs + ABORT_GRACE_MS),
    });
    status = res.status;
    statusText = res.statusText;
    text = await readCapped(res, cfg);
  } catch (e) {
    if (e instanceof CaptureError) throw e;
    const name = (e as Error).name;
    const reason = name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : String((e as Error).message);
    throw fail(cfg, `firecrawl unreachable at ${cfg.baseUrl}: ${reason}`);
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  const errText = isRecord(json) ? clip(json.error) : '';
  if (status !== 200) {
    const st = statusText ? ` ${statusText.replace(/\s+/g, ' ').slice(0, 50)}` : '';
    throw fail(cfg, `firecrawl returned HTTP ${status}${st}${errText}`);
  }
  if (!isRecord(json)) throw fail(cfg, 'firecrawl returned a non-JSON body');
  if (json.success !== true) throw fail(cfg, `firecrawl reported failure${errText}`);
  const data = json.data;
  if (!isRecord(data) || typeof data.rawHtml !== 'string') {
    throw fail(cfg, 'firecrawl response has no data.rawHtml');
  }
  const pageStatus = isRecord(data.metadata) ? data.metadata.statusCode : undefined;
  if (pageStatus !== undefined && !(typeof pageStatus === 'number' && pageStatus >= 200 && pageStatus < 300)) {
    throw fail(cfg, `target page returned status ${String(pageStatus).slice(0, 20)}`);
  }

  try {
    return validateCaptureInput({
      url, capturedAt: now().toISOString(), contentType: 'text/html', body: data.rawHtml,
    });
  } catch (e) {
    throw fail(cfg, `invalid capture: ${(e as Error).message}`);
  }
}
