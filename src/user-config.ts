import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PreflightError } from './errors';

export interface StoredChromeOAuthConfig {
  auth: 'oauth';
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface StoredChromeServiceAccountConfig {
  auth: 'serviceAccount';
  serviceAccountKey: string;
}

export type StoredChromeConfig = StoredChromeOAuthConfig | StoredChromeServiceAccountConfig;

export interface StoredFirefoxConfig {
  apiKey: string;
  apiSecret: string;
}

export interface StoredUserConfig {
  chrome?: StoredChromeConfig;
  firefox?: StoredFirefoxConfig;
}

const TOP_LEVEL_KEYS = new Set(['chrome', 'firefox']);
const CHROME_KEYS = new Set(['auth', 'clientId', 'clientSecret', 'refreshToken', 'serviceAccountKey']);
const FIREFOX_KEYS = new Set(['apiKey', 'apiSecret']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function checkUnknownKeys(record: Record<string, unknown>, allowed: Set<string>, prefix: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new PreflightError(`${prefix}${key} は未知のキーです`);
    }
  }
}

function validateChromeConfig(raw: unknown): StoredChromeConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new PreflightError('chrome はオブジェクトで指定してください');
  }
  checkUnknownKeys(raw, CHROME_KEYS, 'chrome.');

  if (raw.auth === 'oauth') {
    if (!isNonEmptyString(raw.clientId)) {
      throw new PreflightError('chrome.clientId は空でない文字列で指定してください');
    }
    if (!isNonEmptyString(raw.clientSecret)) {
      throw new PreflightError('chrome.clientSecret は空でない文字列で指定してください');
    }
    if (!isNonEmptyString(raw.refreshToken)) {
      throw new PreflightError('chrome.refreshToken は空でない文字列で指定してください');
    }
    return {
      auth: 'oauth',
      clientId: raw.clientId.trim(),
      clientSecret: raw.clientSecret.trim(),
      refreshToken: raw.refreshToken.trim(),
    };
  }

  if (raw.auth === 'serviceAccount') {
    if (!isNonEmptyString(raw.serviceAccountKey)) {
      throw new PreflightError('chrome.serviceAccountKey は空でない文字列で指定してください');
    }
    return {
      auth: 'serviceAccount',
      serviceAccountKey: raw.serviceAccountKey.trim(),
    };
  }

  throw new PreflightError('chrome.auth は "oauth" または "serviceAccount" を指定してください');
}

function validateFirefoxConfig(raw: unknown): StoredFirefoxConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new PreflightError('firefox はオブジェクトで指定してください');
  }
  checkUnknownKeys(raw, FIREFOX_KEYS, 'firefox.');

  if (!isNonEmptyString(raw.apiKey)) {
    throw new PreflightError('firefox.apiKey は空でない文字列で指定してください');
  }
  if (!isNonEmptyString(raw.apiSecret)) {
    throw new PreflightError('firefox.apiSecret は空でない文字列で指定してください');
  }

  return {
    apiKey: raw.apiKey.trim(),
    apiSecret: raw.apiSecret.trim(),
  };
}

export function validateUserConfig(raw: unknown): StoredUserConfig {
  if (!isPlainObject(raw)) {
    throw new PreflightError('ユーザー設定ファイルの内容はJSONオブジェクトである必要があります');
  }
  checkUnknownKeys(raw, TOP_LEVEL_KEYS, '');

  const config: StoredUserConfig = {};
  const chrome = validateChromeConfig(raw.chrome);
  if (chrome !== undefined) config.chrome = chrome;
  const firefox = validateFirefoxConfig(raw.firefox);
  if (firefox !== undefined) config.firefox = firefox;
  return config;
}

/** ユーザー設定JSONのパスを返す（XDG_CONFIG_HOME または ~/.config） */
export function resolveUserConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome !== undefined && xdgConfigHome !== '') {
    return path.join(path.resolve(xdgConfigHome), 'webext-publisher', 'config.json');
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  return path.join(home, '.config', 'webext-publisher', 'config.json');
}

/** ユーザー設定JSONを読み込む。ファイルがなければ空の設定を返す */
export async function loadUserConfig(configPath: string): Promise<StoredUserConfig> {
  let text: string;
  try {
    text = await fs.readFile(configPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return {};
    throw new PreflightError(
      `ユーザー設定ファイルを読み込めません: ${configPath} (${(error as Error).message})`,
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new PreflightError(
      `ユーザー設定ファイルが有効なJSONではありません: ${configPath} (${(error as Error).message})`,
    );
  }

  try {
    return validateUserConfig(raw);
  } catch (error) {
    if (error instanceof PreflightError) {
      throw new PreflightError(`${configPath}: ${error.message}`);
    }
    throw error;
  }
}

/** ユーザー設定を環境変数へ変換する */
export function userConfigToEnv(config: StoredUserConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (config.chrome?.auth === 'oauth') {
    env.CWS_CLIENT_ID = config.chrome.clientId;
    env.CWS_CLIENT_SECRET = config.chrome.clientSecret;
    env.CWS_REFRESH_TOKEN = config.chrome.refreshToken;
  } else if (config.chrome?.auth === 'serviceAccount') {
    env.CWS_SERVICE_ACCOUNT_KEY = config.chrome.serviceAccountKey;
  }
  if (config.firefox !== undefined) {
    env.AMO_API_KEY = config.firefox.apiKey;
    env.AMO_API_SECRET = config.firefox.apiSecret;
  }
  return env;
}

/**
 * 既存の環境変数（環境変数・.env）を優先しつつ、未設定の項目だけユーザー設定で補う。
 */
export function mergeUserConfigIntoEnv(
  baseEnv: NodeJS.ProcessEnv,
  config: StoredUserConfig,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [key, value] of Object.entries(userConfigToEnv(config))) {
    if (value === undefined) continue;
    const current = merged[key];
    if (current === undefined || current.trim() === '') merged[key] = value;
  }
  return merged;
}

/** ユーザー設定JSONを保存する（ディレクトリ 0700 / ファイル 0600） */
export async function writeUserConfig(
  configPath: string,
  config: StoredUserConfig,
): Promise<void> {
  const normalized: StoredUserConfig = {};
  if (config.chrome !== undefined) normalized.chrome = config.chrome;
  if (config.firefox !== undefined) normalized.firefox = config.firefox;

  const json = `${JSON.stringify(normalized, null, 2)}\n`;
  const dir = path.dirname(configPath);
  try {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new PreflightError(
      `ユーザー設定ディレクトリを作成できません: ${dir} (${(error as Error).message})`,
    );
  }

  const tempPath = `${configPath}.${process.pid}.tmp`;
  try {
    await fs.writeFile(tempPath, json, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tempPath, configPath);
    await fs.chmod(configPath, 0o600).catch(() => {
      // Windowsなどchmod未対応の環境では無視する
    });
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw new PreflightError(
      `ユーザー設定ファイルを保存できません: ${configPath} (${(error as Error).message})`,
    );
  }
}
