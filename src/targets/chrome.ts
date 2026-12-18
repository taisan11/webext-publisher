import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { ChromeTargetConfig } from '../config';
import type { ChromeCredentials, ServiceAccountKey } from '../env';
import { getJsonWithRetry, nowMs, requestJson, sleep, UPLOAD_REQUEST_TIMEOUT_MS } from '../http';
import type { Logger } from '../logger';
import type { ManifestInfo } from '../zip-resolver';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CWS_API_BASE = 'https://chromewebstore.googleapis.com';
const CWS_UPLOAD_BASE = 'https://chromewebstore.googleapis.com/upload';
const CHROME_SCOPE = 'https://www.googleapis.com/auth/chromewebstore';
export const CHROME_DASHBOARD_URL = 'https://chrome.google.com/webstore/devconsole/';

export const CHROME_UPLOAD_POLL_INTERVAL_MS = 3_000;
export const CHROME_UPLOAD_POLL_TIMEOUT_MS = 5 * 60 * 1000;

export interface ChromeDistributionChannel {
  deployPercentage?: number;
  crxVersion?: string;
}

export interface ChromeRevisionStatus {
  state?: string;
  distributionChannels?: ChromeDistributionChannel[];
}

export interface ChromeFetchStatusResponse {
  name?: string;
  itemId?: string;
  publicKey?: string;
  publishedItemRevisionStatus?: ChromeRevisionStatus;
  submittedItemRevisionStatus?: ChromeRevisionStatus;
  lastAsyncUploadState?: string;
  takenDown?: boolean;
  warned?: boolean;
}

interface ChromeUploadResponse {
  crxVersion?: string;
  uploadState?: string;
}

interface ChromePublishResponse {
  state?: string;
  warningInfo?: {
    warnings?: Array<{ reason?: string; description?: string }>;
  };
}

export interface ChromePublishParams {
  config: ChromeTargetConfig;
  credentials: ChromeCredentials;
  zipPath: string;
  manifest: ManifestInfo;
  logger: Logger;
}

export interface PublishResult {
  state: string;
  version: string;
  url?: string;
}

function encodeJsonBase64Url(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** サービスアカウント用のRS256 JWTアサーションを生成する */
export function createServiceAccountAssertion(key: ServiceAccountKey, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: key.client_email,
    scope: CHROME_SCOPE,
    aud: TOKEN_URL,
    iat,
    exp: iat + 3600,
  };
  const signingInput = `${encodeJsonBase64Url(header)}.${encodeJsonBase64Url(payload)}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(key.private_key).toString('base64url');
  return `${signingInput}.${signature}`;
}

/** Chrome Web Store API のアクセストークンを取得する */
export async function getChromeAccessToken(credentials: ChromeCredentials): Promise<string> {
  let body: URLSearchParams;
  if (credentials.kind === 'refreshToken') {
    body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      refresh_token: credentials.refreshToken,
    });
  } else {
    const assertion = createServiceAccountAssertion(credentials.key, nowMs());
    body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });
  }

  const response = await requestJson<{ access_token?: unknown }>(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    context: 'Chromeのアクセストークン取得',
  });

  if (typeof response?.access_token !== 'string' || response.access_token === '') {
    throw new Error('Chromeのアクセストークン取得: レスポンスに access_token がありません');
  }
  return response.access_token;
}

function chromeItemPath(config: ChromeTargetConfig): string {
  return `publishers/${encodeURIComponent(config.publisherId)}/items/${encodeURIComponent(config.extensionId)}`;
}

async function waitForChromeUpload(
  config: ChromeTargetConfig,
  accessToken: string,
  logger: Logger,
): Promise<void> {
  const url = `${CWS_API_BASE}/v2/${chromeItemPath(config)}:fetchStatus`;
  const headers = { Authorization: `Bearer ${accessToken}` };
  const deadline = nowMs() + CHROME_UPLOAD_POLL_TIMEOUT_MS;

  for (;;) {
    const status = await getJsonWithRetry<ChromeFetchStatusResponse>(url, {
      headers,
      context: 'Chromeのアップロード状態取得',
    });
    const state = status?.lastAsyncUploadState;
    logger.verbose(`[chrome] アップロード状態: ${state ?? 'unknown'}`);

    if (state === 'SUCCEEDED') return;
    if (state === 'FAILED') {
      throw new Error('Chromeへのアップロード処理に失敗しました (lastAsyncUploadState=FAILED)');
    }
    if (nowMs() >= deadline) {
      throw new Error('Chromeのアップロード処理がタイムアウトしました（5分）');
    }
    await sleep(CHROME_UPLOAD_POLL_INTERVAL_MS);
  }
}

/** Chrome Web Store にアップロードして公開を申請する */
export async function publishChrome(params: ChromePublishParams): Promise<PublishResult> {
  const { config, credentials, zipPath, manifest, logger } = params;
  const accessToken = await getChromeAccessToken(credentials);

  logger.info(`[chrome] アップロード開始: ${manifest.name} ${manifest.version}`);

  let buffer: Buffer;
  try {
    buffer = await fs.readFile(zipPath);
  } catch (error) {
    throw new Error(`zipを読み込めません: ${zipPath} (${(error as Error).message})`);
  }

  const upload = await requestJson<ChromeUploadResponse>(
    `${CWS_UPLOAD_BASE}/v2/${chromeItemPath(config)}:upload`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/zip',
      },
      body: new Blob([buffer as Uint8Array<ArrayBuffer>], { type: 'application/zip' }),
      timeoutMs: UPLOAD_REQUEST_TIMEOUT_MS,
      context: 'Chromeへのアップロード',
    },
  );

  const uploadState = upload?.uploadState;
  logger.verbose(
    `[chrome] アップロードレスポンス: uploadState=${String(uploadState)} crxVersion=${String(upload?.crxVersion ?? '')}`,
  );

  if (uploadState === 'IN_PROGRESS') {
    logger.info('[chrome] アップロード処理の完了を待っています...');
    await waitForChromeUpload(config, accessToken, logger);
  } else if (uploadState === 'FAILED') {
    throw new Error('Chromeへのアップロードに失敗しました (uploadState=FAILED)');
  } else if (uploadState !== 'SUCCEEDED') {
    throw new Error(
      `Chromeへのアップロードで予期しない状態が返されました: ${uploadState === undefined ? '(なし)' : String(uploadState)}`,
    );
  }

  const version =
    typeof upload?.crxVersion === 'string' && upload.crxVersion !== ''
      ? upload.crxVersion
      : manifest.version;
  logger.info(`[chrome] アップロード完了: ${manifest.name} ${version}`);

  const publish = await requestJson<ChromePublishResponse>(
    `${CWS_API_BASE}/v2/${chromeItemPath(config)}:publish`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
      context: 'Chromeの公開申請',
    },
  );

  const state = typeof publish?.state === 'string' && publish.state !== '' ? publish.state : 'UNKNOWN';
  const warnings = publish?.warningInfo?.warnings;
  if (Array.isArray(warnings)) {
    for (const warning of warnings) {
      const text = [warning?.reason, warning?.description].filter(Boolean).join(': ');
      if (text !== '') logger.warn(`[chrome] 警告: ${text}`);
    }
  }

  logger.info(`[chrome] 公開を申請しました: ${manifest.name} ${version} (state: ${state})`);
  return { state, version, url: CHROME_DASHBOARD_URL };
}

/** Chrome Web Store のアイテム状態を取得する */
export async function fetchChromeStatus(params: {
  config: ChromeTargetConfig;
  credentials: ChromeCredentials;
}): Promise<ChromeFetchStatusResponse> {
  const { config, credentials } = params;
  const accessToken = await getChromeAccessToken(credentials);
  return requestJson<ChromeFetchStatusResponse>(
    `${CWS_API_BASE}/v2/${chromeItemPath(config)}:fetchStatus`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      context: 'Chromeの状態取得',
    },
  );
}

function formatChromeRevision(label: string, revision?: ChromeRevisionStatus): string {
  if (!revision || typeof revision.state !== 'string' || revision.state === '') {
    return `${label}: なし`;
  }
  const channels = (revision.distributionChannels ?? [])
    .map((channel) => {
      const parts: string[] = [];
      if (typeof channel?.crxVersion === 'string' && channel.crxVersion !== '') {
        parts.push(channel.crxVersion);
      }
      if (typeof channel?.deployPercentage === 'number') {
        parts.push(`deploy=${channel.deployPercentage}%`);
      }
      return parts.join(' ');
    })
    .filter((part) => part !== '');
  return `${label}: ${revision.state}${channels.length > 0 ? ` [${channels.join(', ')}]` : ''}`;
}

/** fetchStatus のレスポンスを表示用の行に整形する */
export function formatChromeStatusLines(status: ChromeFetchStatusResponse | undefined): string[] {
  const record = status ?? {};
  const lines: string[] = [
    formatChromeRevision('公開中', record.publishedItemRevisionStatus),
    formatChromeRevision('申請中', record.submittedItemRevisionStatus),
  ];
  if (typeof record.lastAsyncUploadState === 'string') {
    lines.push(`最終アップロード: ${record.lastAsyncUploadState}`);
  }
  if (record.takenDown === true) {
    lines.push('警告: アイテムが停止されています (takenDown=true)');
  }
  if (record.warned === true) {
    lines.push('警告: ポリシー違反の警告があります (warned=true)');
  }
  return lines;
}
