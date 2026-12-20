import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { runPublish } from './commands/publish';
import { runSetup } from './commands/setup';
import { runStatus } from './commands/status';
import type { CommandContext } from './commands/shared';
import { loadDotEnv } from './env';
import { PreflightError } from './errors';
import { runWithHttp, type FetchLike } from './http';
import { createLogger, errorMessage } from './logger';
import { loadUserConfig, mergeUserConfigIntoEnv, resolveUserConfigPath } from './user-config';

export interface CliDeps {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

const USAGE = `webextpub - Chrome拡張 / Firefoxアドオンの公開CLI

使い方:
  webextpub publish [chrome|firefox]... [options]
  webextpub status  [chrome|firefox]... [options]
  webextpub setup   [chrome|firefox]...

コマンド:
  publish   アップロードして公開を申請する（Firefoxは channel に従う）
  status    公開中・申請中のバージョン状態を表示する
  setup     APIキーなどの認証情報を対話的に設定する

オプション:
  -c, --config <path>   設定ファイル (デフォルト: ./.webext-publisher.json)
  -z, --zip <file>      publish: 使用するzip/xpiを全ターゲット共通で指定
      --dry-run         publish: 通信せず事前チェックのみ行う
      --verbose         詳細ログを表示する
  -h, --help            ヘルプを表示する
  -V, --version         バージョンを表示する

環境変数（環境変数 > .env > ユーザー設定JSON）:
  Chrome (OAuth):  CWS_CLIENT_ID, CWS_CLIENT_SECRET, CWS_REFRESH_TOKEN
  Chrome (SA):     CWS_SERVICE_ACCOUNT_KEY
  Firefox (AMO):   AMO_API_KEY, AMO_API_SECRET
ユーザー設定JSON: ~/.config/webext-publisher/config.json
`;

function readCliVersion(): string {
  try {
    const packageJsonUrl = new URL('../package.json', import.meta.url);
    const parsed = JSON.parse(readFileSync(packageJsonUrl, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const stdout =
    deps.stdout ??
    ((chunk: string) => {
      process.stdout.write(chunk);
    });
  const stderr =
    deps.stderr ??
    ((chunk: string) => {
      process.stderr.write(chunk);
    });

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        config: { type: 'string', short: 'c' },
        zip: { type: 'string', short: 'z' },
        'dry-run': { type: 'boolean' },
        verbose: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'V' },
      },
    });
  } catch (error) {
    stderr(`${errorMessage(error)}\n\n${USAGE}`);
    return 2;
  }

  const values = parsed.values as {
    config?: string;
    zip?: string;
    'dry-run'?: boolean;
    verbose?: boolean;
    help?: boolean;
    version?: boolean;
  };

  if (values.help === true) {
    stdout(USAGE);
    return 0;
  }
  if (values.version === true) {
    stdout(`${readCliVersion()}\n`);
    return 0;
  }

  const [command, ...targets] = parsed.positionals;
  if (command === undefined) {
    stderr(`コマンドを指定してください（publish、status、または setup）。\n\n${USAGE}`);
    return 2;
  }
  if (command !== 'publish' && command !== 'status' && command !== 'setup') {
    stderr(`不明なコマンドです: ${command}\n\n${USAGE}`);
    return 2;
  }

  const verbose = values.verbose === true;
  const logger = createLogger({ verbose, stdout, stderr });

  if (command === 'status' && (values.zip !== undefined || values['dry-run'] === true)) {
    logger.error('status コマンドでは --zip と --dry-run は使用できません。');
    return 2;
  }
  if (command === 'setup') {
    if (values.zip !== undefined || values['dry-run'] === true) {
      logger.error('setup コマンドでは --zip と --dry-run は使用できません。');
      return 2;
    }
    if (values.config !== undefined) {
      logger.error('setup コマンドでは --config は使用できません。');
      return 2;
    }
  }

  try {
    const baseEnv = deps.env ?? process.env;
    if (command === 'setup') {
      const ctx: CommandContext = { cwd, env: baseEnv, logger };
      return await runSetup({ targets }, ctx);
    }

    const dotEnv = loadDotEnv(cwd, baseEnv);
    const storedConfig = await loadUserConfig(resolveUserConfigPath(baseEnv));
    const env = mergeUserConfigIntoEnv(dotEnv, storedConfig);
    const ctx: CommandContext = { cwd, env, logger };

    return await runWithHttp(deps, async () => {
      if (command === 'publish') {
        return await runPublish(
          {
            targets,
            ...(values.config !== undefined ? { configPath: values.config } : {}),
            ...(values.zip !== undefined ? { zip: values.zip } : {}),
            dryRun: values['dry-run'] === true,
          },
          ctx,
        );
      }
      return await runStatus(
        {
          targets,
          ...(values.config !== undefined ? { configPath: values.config } : {}),
        },
        ctx,
      );
    });
  } catch (error) {
    if (error instanceof PreflightError) {
      logger.error(error.message);
      return 2;
    }
    const detail =
      verbose && error instanceof Error && error.stack ? error.stack : errorMessage(error);
    logger.error(`予期しないエラー: ${detail}`);
    return 1;
  }
}
