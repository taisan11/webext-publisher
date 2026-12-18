import fs from 'node:fs/promises';
import path from 'node:path';
import { PreflightError } from './errors';

export type TargetName = 'chrome' | 'firefox';
export const TARGET_NAMES: readonly TargetName[] = ['chrome', 'firefox'];

export interface ChromeTargetConfig {
  publisherId: string;
  extensionId: string;
  zip?: string;
}

export interface FirefoxTargetConfig {
  addonId: string;
  channel: 'listed' | 'unlisted';
  zip?: string;
}

export interface TargetsConfig {
  chrome?: ChromeTargetConfig;
  firefox?: FirefoxTargetConfig;
}

export interface Config {
  zip?: string;
  targets: TargetsConfig;
}

export interface LoadedConfig {
  config: Config;
  configPath: string;
  projectRoot: string;
}

const TOP_LEVEL_KEYS = new Set(['zip', 'targets']);
const CHROME_KEYS = new Set(['publisherId', 'extensionId', 'zip']);
const FIREFOX_KEYS = new Set(['addonId', 'channel', 'zip']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function checkUnknownKeys(record: Record<string, unknown>, allowed: Set<string>, prefix: string): string[] {
  const errors: string[] = [];
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      errors.push(`${prefix}${key} は未知のキーです`);
    }
  }
  return errors;
}

function validateChromeTarget(raw: unknown, prefix: string): { value?: ChromeTargetConfig; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { errors: [`${prefix} はオブジェクトで指定してください`] };
  }
  errors.push(...checkUnknownKeys(raw, CHROME_KEYS, `${prefix}.`));

  if (!isNonEmptyString(raw.publisherId)) errors.push(`${prefix}.publisherId は空でない文字列で指定してください`);
  if (!isNonEmptyString(raw.extensionId)) errors.push(`${prefix}.extensionId は空でない文字列で指定してください`);
  if (raw.zip !== undefined && !isNonEmptyString(raw.zip)) {
    errors.push(`${prefix}.zip は空でない文字列で指定してください`);
  }

  if (errors.length > 0) return { errors };
  return {
    errors,
    value: {
      publisherId: raw.publisherId as string,
      extensionId: raw.extensionId as string,
      ...(raw.zip !== undefined ? { zip: raw.zip as string } : {}),
    },
  };
}

function validateFirefoxTarget(raw: unknown, prefix: string): { value?: FirefoxTargetConfig; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { errors: [`${prefix} はオブジェクトで指定してください`] };
  }
  errors.push(...checkUnknownKeys(raw, FIREFOX_KEYS, `${prefix}.`));

  if (!isNonEmptyString(raw.addonId)) errors.push(`${prefix}.addonId は空でない文字列で指定してください`);
  if (raw.channel !== 'listed' && raw.channel !== 'unlisted') {
    errors.push(`${prefix}.channel は "listed" または "unlisted" を指定してください`);
  }
  if (raw.zip !== undefined && !isNonEmptyString(raw.zip)) {
    errors.push(`${prefix}.zip は空でない文字列で指定してください`);
  }

  if (errors.length > 0) return { errors };
  return {
    errors,
    value: {
      addonId: raw.addonId as string,
      channel: raw.channel as 'listed' | 'unlisted',
      ...(raw.zip !== undefined ? { zip: raw.zip as string } : {}),
    },
  };
}

/** 設定JSONを検証して Config に変換する。問題があれば全エラーをまとめて PreflightError にする */
export function validateConfig(raw: unknown): Config {
  if (!isPlainObject(raw)) {
    throw new PreflightError('設定ファイルの内容はJSONオブジェクトである必要があります');
  }

  const errors: string[] = [];
  errors.push(...checkUnknownKeys(raw, TOP_LEVEL_KEYS, ''));

  if (raw.zip !== undefined && !isNonEmptyString(raw.zip)) {
    errors.push('zip は空でない文字列で指定してください');
  }

  const targets: TargetsConfig = {};
  if (raw.targets === undefined) {
    errors.push('targets を指定してください');
  } else if (!isPlainObject(raw.targets)) {
    errors.push('targets はオブジェクトで指定してください');
  } else {
    const rawTargets = raw.targets;
    errors.push(...checkUnknownKeys(rawTargets, new Set(TARGET_NAMES), 'targets.'));

    if (rawTargets.chrome !== undefined) {
      const result = validateChromeTarget(rawTargets.chrome, 'targets.chrome');
      errors.push(...result.errors);
      if (result.value) targets.chrome = result.value;
    }
    if (rawTargets.firefox !== undefined) {
      const result = validateFirefoxTarget(rawTargets.firefox, 'targets.firefox');
      errors.push(...result.errors);
      if (result.value) targets.firefox = result.value;
    }
    if (rawTargets.chrome === undefined && rawTargets.firefox === undefined) {
      errors.push('targets に chrome または firefox を1つ以上指定してください');
    }
  }

  if (errors.length > 0) {
    throw new PreflightError(errors.join('\n'));
  }

  return {
    ...(raw.zip !== undefined ? { zip: raw.zip as string } : {}),
    targets,
  };
}

/** 設定ファイルを読み込む。configPath は絶対パスを想定 */
export async function loadConfig(configPath: string): Promise<LoadedConfig> {
  let text: string;
  try {
    text = await fs.readFile(configPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new PreflightError(`設定ファイルが見つかりません: ${configPath}`);
    }
    throw new PreflightError(`設定ファイルを読み込めません: ${configPath} (${(error as Error).message})`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new PreflightError(
      `設定ファイルが有効なJSONではありません: ${configPath} (${(error as Error).message})`,
    );
  }

  let config: Config;
  try {
    config = validateConfig(raw);
  } catch (error) {
    if (error instanceof PreflightError) {
      throw new PreflightError(`${configPath}: ${error.message.replace(/\n/g, `\n${configPath}: `)}`);
    }
    throw error;
  }

  return {
    config,
    configPath,
    projectRoot: path.dirname(configPath),
  };
}
