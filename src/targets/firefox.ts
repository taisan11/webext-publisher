import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FirefoxTargetConfig } from '../config';
import type { FirefoxCredentials } from '../env';
import { getJsonWithRetry, nowMs, requestJson, sleep, UPLOAD_REQUEST_TIMEOUT_MS } from '../http';
import type { Logger } from '../logger';
import type { ManifestInfo } from '../zip-resolver';
import type { PublishResult } from './chrome';

export const AMO_API_BASE = 'https://addons.mozilla.org/api/v5/addons';

export const FIREFOX_UPLOAD_POLL_INTERVAL_MS = 5_000;
export const FIREFOX_UPLOAD_POLL_TIMEOUT_MS = 10 * 60 * 1000;
export const FIREFOX_SIGN_POLL_INTERVAL_MS = 3_000;
export const FIREFOX_SIGN_POLL_TIMEOUT_MS = 15 * 60 * 1000;

export interface FirefoxUploadResponse {
  uuid?: unknown;
}

export interface FirefoxUploadDetail {
  uuid?: unknown;
  processed?: unknown;
  valid?: unknown;
  validation?: unknown;
  version?: unknown;
}

export interface FirefoxVersionInfo {
  id?: string | number;
  version?: string;
  editUrl?: string;
  channel?: string;
  fileStatus?: string;
  fileUrl?: string;
}

export interface FirefoxPublishParams {
  config: FirefoxTargetConfig;
  credentials: FirefoxCredentials;
  zipPath: string;
  manifest: ManifestInfo;
  logger: Logger;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Firefox (AMO) のAPI認証用HS256 JWTを生成する */
export function createFirefoxJwt(
  apiKey: string,
  apiSecret: string,
  nowMs: number,
  jti: string = randomUUID(),
): string {
  const iat = Math.floor(nowMs / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = { iss: apiKey, jti, iat, exp: iat + 60 };
  const signingInput = `${Buffer.from(JSON.stringify(header), 'utf8').toString('base64url')}.${Buffer.from(
    JSON.stringify(payload),
    'utf8',
  ).toString('base64url')}`;
  const signature = createHmac('sha256', apiSecret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

function firefoxAuthHeaders(credentials: FirefoxCredentials): Record<string, string> {
  return {
    Authorization: `JWT ${createFirefoxJwt(credentials.apiKey, credentials.apiSecret, nowMs())}`,
  };
}

/** バージョン作成レスポンス（ラップ形式・単体形式の両方）から必要な情報を取り出す */
export function extractFirefoxVersionInfo(response: unknown): FirefoxVersionInfo {
  const root = asRecord(response) ?? {};
  const nested = asRecord(root.version);
  const versionRecord = nested ?? root;

  const versionNumber =
    stringField(versionRecord, 'version') ?? stringField(root, 'version');
  const rawId = versionRecord.id !== undefined ? versionRecord.id : root.id;
  const id =
    typeof rawId === 'string' || typeof rawId === 'number' ? rawId : undefined;
  const editUrl = stringField(versionRecord, 'edit_url') ?? stringField(root, 'edit_url');
  const channel = stringField(versionRecord, 'channel') ?? stringField(root, 'channel');
  const file = asRecord(versionRecord.file) ?? asRecord(root.file);

  return {
    ...(id !== undefined ? { id } : {}),
    ...(versionNumber !== undefined ? { version: versionNumber } : {}),
    ...(editUrl !== undefined ? { editUrl } : {}),
    ...(channel !== undefined ? { channel } : {}),
    ...(stringField(file, 'status') !== undefined
      ? { fileStatus: stringField(file, 'status') }
      : {}),
    ...(stringField(file, 'url') !== undefined ? { fileUrl: stringField(file, 'url') } : {}),
  };
}

/** AMOの検証結果（validation）を人間が読めるメッセージ一覧に変換する */
export function formatFirefoxValidationMessages(validation: unknown): string[] {
  const record = asRecord(validation);
  const rawMessages = record?.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    if (validation === undefined || validation === null) return ['検証結果の詳細がありません'];
    return [typeof validation === 'string' ? validation : JSON.stringify(validation)];
  }

  return rawMessages.map((item) => {
    if (typeof item === 'string') return item;
    const messageRecord = asRecord(item);
    if (!messageRecord) return JSON.stringify(item);

    const rawId = messageRecord.id;
    const id = Array.isArray(rawId)
      ? rawId.map(String).join('/')
      : typeof rawId === 'string'
        ? rawId
        : '';
    const message = typeof messageRecord.message === 'string' ? messageRecord.message : '';
    const description =
      typeof messageRecord.description === 'string' && messageRecord.description !== message
        ? messageRecord.description
        : '';
    const text = [message, description].filter(Boolean).join(' — ') || JSON.stringify(item);

    const locationParts: string[] = [];
    if (typeof messageRecord.file === 'string' && messageRecord.file !== '') {
      locationParts.push(messageRecord.file);
    }
    if (typeof messageRecord.line === 'number') locationParts.push(`line ${messageRecord.line}`);
    if (typeof messageRecord.column === 'number') {
      locationParts.push(`col ${messageRecord.column}`);
    }

    const prefix = [id, locationParts.join(': ')].filter(Boolean).join(' ');
    return prefix !== '' ? `${prefix}: ${text}` : text;
  });
}

async function waitForFirefoxValidation(
  validationUrl: string,
  credentials: FirefoxCredentials,
  logger: Logger,
): Promise<FirefoxUploadDetail> {
  const deadline = nowMs() + FIREFOX_UPLOAD_POLL_TIMEOUT_MS;

  for (;;) {
    const detail = await getJsonWithRetry<FirefoxUploadDetail>(validationUrl, {
      headers: firefoxAuthHeaders(credentials),
      context: 'AMOアップロード検証結果の取得',
    });

    if (detail?.processed === true) {
      if (detail.valid === true) return detail;
      logger.verbose(`[firefox] 検証詳細: ${JSON.stringify(detail.validation ?? null)}`);
      const messages = formatFirefoxValidationMessages(detail.validation);
      throw new Error(
        `AMOの検証に失敗しました:\n${messages.map((message) => `  - ${message}`).join('\n')}`,
      );
    }

    logger.verbose(`[firefox] 検証待ち... (processed=${String(detail?.processed)})`);
    if (nowMs() >= deadline) {
      throw new Error('AMOの検証がタイムアウトしました（10分）');
    }
    await sleep(FIREFOX_UPLOAD_POLL_INTERVAL_MS);
  }
}

/** AMOにアップロード・検証・バージョン作成を行い、チャネルに応じた結果を返す */
export async function publishFirefox(params: FirefoxPublishParams): Promise<PublishResult> {
  const { config, credentials, zipPath, manifest, logger } = params;

  logger.info(
    `[firefox] アップロード開始: ${manifest.name} ${manifest.version} (channel: ${config.channel})`,
  );

  let buffer: Buffer;
  try {
    buffer = await fs.readFile(zipPath);
  } catch (error) {
    throw new Error(`zipを読み込めません: ${zipPath} (${(error as Error).message})`);
  }

  const form = new FormData();
  form.set('channel', config.channel);
  form.append(
    'upload',
    new Blob([buffer as Uint8Array<ArrayBuffer>], { type: 'application/zip' }),
    path.basename(zipPath),
  );

  const upload = await requestJson<FirefoxUploadResponse>(`${AMO_API_BASE}/upload/`, {
    method: 'POST',
    headers: firefoxAuthHeaders(credentials),
    body: form,
    timeoutMs: UPLOAD_REQUEST_TIMEOUT_MS,
    context: 'Firefoxアドオンのアップロード (AMO)',
  });

  const uuid = stringField(asRecord(upload), 'uuid');
  if (uuid === undefined) {
    throw new Error('Firefoxアドオンのアップロード (AMO): レスポンスに uuid がありません');
  }
  logger.verbose(`[firefox] アップロード受付: uuid=${uuid}`);

  const validationUrl = `${AMO_API_BASE}/upload/${encodeURIComponent(
    uuid,
  )}/?full_check=true&addon=${encodeURIComponent(config.addonId)}`;
  const detail = await waitForFirefoxValidation(validationUrl, credentials, logger);
  const validatedVersion =
    stringField(asRecord(detail), 'version') ?? manifest.version;
  logger.info(`[firefox] 検証に成功しました: ${manifest.name} ${validatedVersion}`);

  const createResponse = await requestJson<unknown>(
    `${AMO_API_BASE}/addon/${encodeURIComponent(config.addonId)}/versions/`,
    {
      method: 'POST',
      headers: {
        ...firefoxAuthHeaders(credentials),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ upload: uuid }),
      context: 'Firefoxバージョンの作成 (AMO)',
    },
  );

  const info = extractFirefoxVersionInfo(createResponse);
  const version = info.version ?? validatedVersion;
  logger.info(`[firefox] バージョンを作成しました: ${manifest.name} ${version}`);

  if (config.channel === 'listed') {
    logger.info(
      `[firefox] レビューを申請しました: ${manifest.name} ${version}${info.editUrl ? ` (${info.editUrl})` : ''}`,
    );
    return { state: 'SUBMITTED', version, url: info.editUrl };
  }

  if (info.fileStatus === 'public' && info.fileUrl !== undefined) {
    logger.info(`[firefox] 署名済みXPI: ${info.fileUrl}`);
    return { state: 'SIGNED', version, url: info.fileUrl };
  }

  const versionRef =
    info.id !== undefined
      ? String(info.id)
      : info.version !== undefined
        ? info.version.includes('.')
          ? info.version
          : `v${info.version}`
        : undefined;

  if (versionRef === undefined) {
    logger.warn(
      '[firefox] 署名済みXPIの確認に必要なバージョンIDがレスポンスにありません。AMOの管理画面で確認してください。',
    );
    return { state: 'SUBMITTED', version, url: info.editUrl };
  }

  const versionUrl = `${AMO_API_BASE}/addon/${encodeURIComponent(
    config.addonId,
  )}/versions/${encodeURIComponent(versionRef)}/`;
  logger.info('[firefox] 署名済みXPIの作成を待っています...');

  const deadline = nowMs() + FIREFOX_SIGN_POLL_TIMEOUT_MS;
  for (;;) {
    const versionDetail = await getJsonWithRetry<unknown>(versionUrl, {
      headers: firefoxAuthHeaders(credentials),
      context: 'Firefoxバージョン詳細の取得 (AMO)',
    });
    const record = asRecord(versionDetail);
    const file = asRecord(record?.file);
    const status = stringField(file, 'status');
    const fileUrl = stringField(file, 'url');
    logger.verbose(`[firefox] 署名状態: ${status ?? 'unknown'}`);

    if (status === 'public' && fileUrl !== undefined) {
      logger.info(`[firefox] 署名済みXPI: ${fileUrl}`);
      return { state: 'SIGNED', version, url: fileUrl };
    }

    if (nowMs() >= deadline) {
      logger.warn(
        `[firefox] 署名待ちがタイムアウトしました（15分）。バージョンの作成自体は完了しています。${info.editUrl ? ` 確認URL: ${info.editUrl}` : ''}`,
      );
      return { state: 'SIGNING_PENDING', version, url: info.editUrl };
    }
    await sleep(FIREFOX_SIGN_POLL_INTERVAL_MS);
  }
}

/** file.status の値を日本語ラベルに変換する */
export function formatFirefoxFileStatus(status: string | undefined): string {
  switch (status) {
    case 'public':
      return '承認済み';
    case 'unreviewed':
      return 'レビュー待ち';
    case 'disabled':
      return '却下・無効';
    default:
      return status ?? '不明';
  }
}

/** AMOのバージョン一覧からチャネルごとの最新状態を取得し、表示用の行を返す */
export async function fetchFirefoxStatus(params: {
  config: FirefoxTargetConfig;
  credentials: FirefoxCredentials;
  logger: Logger;
}): Promise<string[]> {
  const { config, credentials, logger } = params;
  const listUrl = `${AMO_API_BASE}/addon/${encodeURIComponent(
    config.addonId,
  )}/versions/?filter=all_with_unlisted&page_size=5`;

  const list = await requestJson<{ results?: unknown }>(listUrl, {
    headers: firefoxAuthHeaders(credentials),
    context: 'Firefoxのバージョン一覧取得 (AMO)',
  });
  const results = Array.isArray(list?.results) ? (list.results as unknown[]) : [];

  const lines: string[] = [];
  for (const channel of ['listed', 'unlisted'] as const) {
    const latest = results.find((item) => asRecord(item)?.channel === channel);
    if (latest === undefined) {
      lines.push(`${channel}: バージョンなし`);
      continue;
    }

    const record = asRecord(latest) ?? {};
    const version = stringField(record, 'version') ?? '(不明)';
    const file = asRecord(record.file);
    const rawStatus = stringField(file, 'status');
    const statusLabel = formatFirefoxFileStatus(rawStatus);

    let editUrl = stringField(record, 'edit_url');
    if (editUrl === undefined) {
      const rawId = record.id;
      if (typeof rawId === 'number' || typeof rawId === 'string') {
        try {
          const detail = await requestJson<unknown>(
            `${AMO_API_BASE}/addon/${encodeURIComponent(config.addonId)}/versions/${encodeURIComponent(
              String(rawId),
            )}/`,
            {
              headers: firefoxAuthHeaders(credentials),
              context: 'Firefoxバージョン詳細の取得 (AMO)',
            },
          );
          editUrl = stringField(asRecord(detail), 'edit_url');
        } catch (error) {
          logger.verbose(
            `[firefox] バージョン詳細を取得できませんでした: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    lines.push(
      `${channel}: ${version} / ${rawStatus ?? 'unknown'} (${statusLabel})${editUrl ? ` / ${editUrl}` : ''}`,
    );
  }
  return lines;
}
