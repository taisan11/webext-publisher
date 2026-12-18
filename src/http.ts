import { AsyncLocalStorage } from 'node:async_hooks';
import { ApiError, NetworkError } from './errors';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface HttpOverrides {
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const httpContext = new AsyncLocalStorage<HttpOverrides>();

export function runWithHttp<T>(overrides: HttpOverrides, callback: () => Promise<T>): Promise<T> {
  return httpContext.run(overrides, callback);
}

function getFetch(): FetchLike {
  return (
    httpContext.getStore()?.fetch ?? ((input, init) => globalThis.fetch(input, init))
  );
}

export async function sleep(ms: number): Promise<void> {
  const override = httpContext.getStore()?.sleep;
  if (override) {
    await override(ms);
    return;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export function nowMs(): number {
  return httpContext.getStore()?.now?.() ?? Date.now();
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const UPLOAD_REQUEST_TIMEOUT_MS = 300_000;

const DEFAULT_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;

export interface JsonRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: RequestInit['body'];
  timeoutMs?: number;
  /** エラーメッセージの先頭に付ける操作名 */
  context: string;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** エラーレスポンスから人間が読める詳細を取り出す */
export function extractErrorDetail(parsed: unknown, rawText: string): string {
  const record = asRecord(parsed);
  if (record) {
    const errorField = record.error;
    const errorRecord = asRecord(errorField);
    if (errorRecord) {
      const parts = [errorRecord.message, errorRecord.status].filter(
        (part): part is string => typeof part === 'string' && part.length > 0,
      );
      if (parts.length > 0) return parts.join(' / ');
    }
    if (typeof errorField === 'string' && errorField.length > 0) {
      const description =
        typeof record.error_description === 'string' ? record.error_description : undefined;
      return description ? `${errorField}: ${description}` : errorField;
    }
    if (typeof record.detail === 'string' && record.detail.length > 0) return record.detail;
    if (typeof record.message === 'string' && record.message.length > 0) return record.message;
  }
  const compact = rawText.trim().replace(/\s+/g, ' ');
  return compact.length > 300 ? `${compact.slice(0, 297)}...` : compact;
}

/**
 * JSON APIを呼び出す。
 * 成功時はパース済みJSONを返し、HTTPエラー時は ApiError を投げる。
 */
export async function requestJson<T>(url: string, options: JsonRequestOptions): Promise<T> {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    context,
  } = options;

  let response: Response;
  try {
    response = await getFetch()(url, {
      method,
      headers: { Accept: 'application/json', ...headers },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new NetworkError(`${context}: ネットワークエラー (${describeError(error)})`);
  }

  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw new NetworkError(`${context}: レスポンスの読み込みに失敗しました (${describeError(error)})`);
  }

  let parsed: unknown;
  let parseOk = true;
  if (text.trim() === '') {
    parsed = undefined;
  } else {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
      parseOk = false;
    }
  }

  if (!response.ok) {
    const detail = extractErrorDetail(parsed, text);
    throw new ApiError(context, response.status, parsed, detail);
  }

  if (!parseOk) {
    throw new Error(`${context}: レスポンスをJSONとして解析できません`);
  }

  return parsed as T;
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 429 || error.status >= 500;
  }
  return error instanceof NetworkError;
}

/**
 * ポーリング用のGETリクエスト。
 * 一時的なネットワークエラー・429・5xx のみ指数バックオフで最大 retries 回再試行する。
 */
export async function getJsonWithRetry<T>(
  url: string,
  options: JsonRequestOptions,
  config: { retries?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const retries = config.retries ?? DEFAULT_RETRIES;
  const baseDelayMs = config.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  let attempt = 0;

  for (;;) {
    try {
      return await requestJson<T>(url, options);
    } catch (error) {
      if (!isRetryableError(error) || attempt >= retries) {
        throw error;
      }
      const delayMs = baseDelayMs * 2 ** attempt;
      attempt += 1;
      await sleep(delayMs);
    }
  }
}
