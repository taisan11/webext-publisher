import fs from 'node:fs';
import path from 'node:path';
import { PreflightError } from './errors';

/**
 * cwd の .env を読み込み、既存の環境変数を上書きせずにマージする。
 * .env が存在しない場合は baseEnv をそのまま返す。
 */
export function loadDotEnv(cwd: string, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const envPath = path.join(cwd, '.env');
  let content: string;
  try {
    content = fs.readFileSync(envPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ...baseEnv };
    }
    throw new PreflightError(`.env を読み込めません: ${envPath} (${(error as Error).message})`);
  }

  const parsed: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice('export '.length).trim();

    const eq = line.indexOf('=');
    if (eq <= 0) continue;

    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }

  const merged: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [key, value] of Object.entries(parsed)) {
    if (merged[key] === undefined) merged[key] = value;
  }
  return merged;
}

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

export type ChromeCredentials =
  | {
      kind: 'refreshToken';
      clientId: string;
      clientSecret: string;
      refreshToken: string;
    }
  | {
      kind: 'serviceAccount';
      keyPath: string;
      key: ServiceAccountKey;
    };

export interface FirefoxCredentials {
  apiKey: string;
  apiSecret: string;
}

function isNonEmpty(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function missingVariables(env: NodeJS.ProcessEnv, names: string[]): string[] {
  return names.filter((name) => !isNonEmpty(env[name]));
}

/**
 * Chrome用の認証情報を環境変数から解決する。
 * CWS_SERVICE_ACCOUNT_KEY があればサービスアカウント方式を優先し、なければOAuth3点セットを要求する。
 */
export function resolveChromeCredentials(env: NodeJS.ProcessEnv, cwd: string): ChromeCredentials {
  const rawKeyPath = env.CWS_SERVICE_ACCOUNT_KEY;
  if (isNonEmpty(rawKeyPath)) {
    const keyPath = path.resolve(cwd, rawKeyPath.trim());
    let raw: string;
    try {
      raw = fs.readFileSync(keyPath, 'utf8');
    } catch (error) {
      throw new PreflightError(
        `CWS_SERVICE_ACCOUNT_KEY のキーファイルを読み込めません: ${keyPath} (${(error as Error).message})`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new PreflightError(
        `CWS_SERVICE_ACCOUNT_KEY のキーファイルが有効なJSONではありません: ${keyPath}`,
      );
    }

    const record =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    const clientEmail = record?.client_email;
    const privateKey = record?.private_key;
    if (!isNonEmpty(clientEmail as string | undefined) || !isNonEmpty(privateKey as string | undefined)) {
      throw new PreflightError(
        `CWS_SERVICE_ACCOUNT_KEY のキーファイルに client_email または private_key がありません: ${keyPath}`,
      );
    }

    return {
      kind: 'serviceAccount',
      keyPath,
      key: {
        client_email: clientEmail as string,
        private_key: privateKey as string,
      },
    };
  }

  const missing = missingVariables(env, ['CWS_CLIENT_ID', 'CWS_CLIENT_SECRET', 'CWS_REFRESH_TOKEN']);
  if (missing.length > 0) {
    throw new PreflightError(`Chromeの認証情報が不足しています: ${missing.join(', ')}`);
  }

  return {
    kind: 'refreshToken',
    clientId: env.CWS_CLIENT_ID as string,
    clientSecret: env.CWS_CLIENT_SECRET as string,
    refreshToken: env.CWS_REFRESH_TOKEN as string,
  };
}

/** Firefox (AMO) 用の認証情報を環境変数から解決する */
export function resolveFirefoxCredentials(env: NodeJS.ProcessEnv): FirefoxCredentials {
  const missing = missingVariables(env, ['AMO_API_KEY', 'AMO_API_SECRET']);
  if (missing.length > 0) {
    throw new PreflightError(`Firefoxの認証情報が不足しています: ${missing.join(', ')}`);
  }
  return {
    apiKey: env.AMO_API_KEY as string,
    apiSecret: env.AMO_API_SECRET as string,
  };
}
