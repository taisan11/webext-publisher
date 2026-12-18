import path from 'node:path';
import { loadConfig, TARGET_NAMES, type Config, type LoadedConfig, type TargetName } from '../config';
import { PreflightError } from '../errors';
import type { Logger } from '../logger';

export interface CommandContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  logger: Logger;
}

export async function loadConfigForCommand(
  configPathOption: string | undefined,
  cwd: string,
): Promise<LoadedConfig> {
  const configPath = path.resolve(cwd, configPathOption ?? '.webext-publisher.json');
  return loadConfig(configPath);
}

/** CLIで指定されたターゲットを検証して返す。未指定なら設定済みの全ターゲット（chrome → firefox の順） */
export function selectTargets(requested: string[] | undefined, config: Config): TargetName[] {
  if (requested === undefined || requested.length === 0) {
    const configured = TARGET_NAMES.filter((name) => config.targets[name] !== undefined);
    if (configured.length === 0) {
      throw new PreflightError('設定ファイルにターゲットがありません');
    }
    return configured;
  }

  const selected: TargetName[] = [];
  for (const name of requested) {
    if (name !== 'chrome' && name !== 'firefox') {
      throw new PreflightError(
        `不明なターゲットです: ${name}（chrome または firefox を指定してください）`,
      );
    }
    if (config.targets[name] === undefined) {
      throw new PreflightError(`ターゲット "${name}" は設定ファイルに定義されていません`);
    }
    if (!selected.includes(name)) selected.push(name);
  }
  return selected;
}

export function firstLine(message: string): string {
  return message.split('\n')[0] ?? message;
}

export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
