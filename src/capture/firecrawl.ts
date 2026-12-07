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
  if (!isHttpUrl(baseUrl)) throw new CaptureError('FIRECRAWL_API_URL must be an http(s) URL');
  const rawTimeout = env.FIRECRAWL_TIMEOUT_MS;
  const timeoutMs = rawTimeout ? Number(rawTimeout) : DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new CaptureError('FIRECRAWL_TIMEOUT_MS must be a positive integer');
  }
  const apiKey = env.FIRECRAWL_API_KEY || undefined;
  return apiKey ? { baseUrl, apiKey, timeoutMs } : { baseUrl, timeoutMs };
}

function clip(v: unknown): string {
  return typeof v === 'string' && v ? `: ${v.slice(0, MAX_ERROR_CHARS)}` : '';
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
  if (!isHttpUrl(url)) throw new CaptureError('url must be an absolute http(s) URL');

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  let text: string;
  let status: number;
  try {
    const res = await fetchFn(`${cfg.baseUrl}/v2/scrape`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url, formats: ['rawHtml'], onlyMainContent: false, timeout: cfg.timeoutMs }),
      signal: AbortSignal.timeout(cfg.timeoutMs + ABORT_GRACE_MS),
    });
    status = res.status;
    const len = Number(res.headers.get('content-length'));
    if (len > MAX_BODY_BYTES) throw new CaptureError('firecrawl response too large');
    text = await res.text();
  } catch (e) {
    if (e instanceof CaptureError) throw e;
    const name = (e as Error).name;
    const reason = name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : String((e as Error).message);
    const msg = `firecrawl unreachable at ${cfg.baseUrl}: ${reason}`;
    throw new CaptureError(cfg.apiKey ? msg.replaceAll(cfg.apiKey, '***') : msg);
  }
  if (text.length > MAX_BODY_BYTES) throw new CaptureError('firecrawl response too large');

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  const errText = isRecord(json) ? clip(json.error) : '';
  if (status !== 200) throw new CaptureError(`firecrawl returned HTTP ${status}${errText}`);
  if (!isRecord(json)) throw new CaptureError('firecrawl returned a non-JSON body');
  if (json.success !== true) throw new CaptureError(`firecrawl reported failure${errText}`);
  const data = json.data;
  if (!isRecord(data) || typeof data.rawHtml !== 'string') {
    throw new CaptureError('firecrawl response has no data.rawHtml');
  }
  const pageStatus = isRecord(data.metadata) ? data.metadata.statusCode : undefined;
  if (pageStatus !== undefined && !(typeof pageStatus === 'number' && pageStatus >= 200 && pageStatus < 300)) {
    throw new CaptureError(`target page returned status ${String(pageStatus).slice(0, 20)}`);
  }

  try {
    return validateCaptureInput({
      url, capturedAt: now().toISOString(), contentType: 'text/html', body: data.rawHtml,
    });
  } catch (e) {
    throw new CaptureError(`invalid capture: ${(e as Error).message}`);
  }
}
