import fs from 'node:fs/promises';
import path from 'node:path';
import { TARGET_NAMES, type TargetName } from '../config';
import { PreflightError } from '../errors';
import {
  createPrompter,
  SetupCancelledError,
  type Prompter,
  type SelectOption,
} from '../tui';
import {
  loadUserConfig,
  resolveUserConfigPath,
  writeUserConfig,
  type StoredChromeConfig,
  type StoredUserConfig,
} from '../user-config';
import type { CommandContext } from './shared';

export interface SetupCommandArgs {
  targets?: string[];
}

function parseTargets(requested: string[] | undefined): TargetName[] | undefined {
  if (requested === undefined || requested.length === 0) return undefined;
  const selected: TargetName[] = [];
  for (const name of requested) {
    if (name !== 'chrome' && name !== 'firefox') {
      throw new PreflightError(
        `不明なターゲットです: ${name}（chrome または firefox を指定してください）`,
      );
    }
    if (!selected.includes(name)) selected.push(name);
  }
  return selected;
}

function maskSecret(value: string): string {
  return '•'.repeat(Math.min([...value].length, 32));
}

async function validateServiceAccountKeyFile(
  inputPath: string,
  cwd: string,
): Promise<string | undefined> {
  const resolved = path.resolve(cwd, inputPath);
  let raw: string;
  try {
    raw = await fs.readFile(resolved, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return `キーファイルが見つかりません: ${resolved}`;
    }
    return `キーファイルを読み込めません: ${resolved} (${(error as Error).message})`;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return `キーファイルが有効なJSONではありません: ${resolved}`;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return `キーファイルの内容がJSONオブジェクトではありません: ${resolved}`;
  }
  const record = parsed as Record<string, unknown>;
  const hasEmail = typeof record.client_email === 'string' && record.client_email.trim() !== '';
  const hasKey = typeof record.private_key === 'string' && record.private_key.trim() !== '';
  if (!hasEmail || !hasKey) {
    return `キーファイルに client_email または private_key がありません: ${resolved}`;
  }
  return undefined;
}

function describeConfig(config: StoredUserConfig): string[] {
  const lines: string[] = [];
  if (config.chrome !== undefined) {
    if (config.chrome.auth === 'oauth') {
      lines.push(
        `  chrome: OAuth (clientId: ${config.chrome.clientId}, clientSecret: ${maskSecret(
          config.chrome.clientSecret,
        )}, refreshToken: ${maskSecret(config.chrome.refreshToken)})`,
      );
    } else {
      lines.push(`  chrome: サービスアカウント (${config.chrome.serviceAccountKey})`);
    }
  }
  if (config.firefox !== undefined) {
    lines.push(
      `  firefox: AMO (apiKey: ${config.firefox.apiKey}, apiSecret: ${maskSecret(
        config.firefox.apiSecret,
      )})`,
    );
  }
  return lines;
}

async function promptChromeConfig(
  prompter: Prompter,
  current: StoredChromeConfig | undefined,
  cwd: string,
): Promise<StoredChromeConfig> {
  const method = await prompter.select<'oauth' | 'serviceAccount'>({
    title: 'Chrome の認証方式を選択',
    description: 'Chrome Web Store API で使用する認証情報の種類',
    options: [
      {
        value: 'oauth',
        label: 'OAuth（リフレッシュトークン）',
        description: 'CWS_CLIENT_ID / CWS_CLIENT_SECRET / CWS_REFRESH_TOKEN',
      },
      {
        value: 'serviceAccount',
        label: 'サービスアカウント',
        description: 'JSONキーファイルのパス (CWS_SERVICE_ACCOUNT_KEY)',
      },
    ],
    initialIndex: current?.auth === 'serviceAccount' ? 1 : 0,
  });

  if (method === 'oauth') {
    const previous = current?.auth === 'oauth' ? current : undefined;
    const clientId = await prompter.text({
      title: 'Chrome Client ID',
      description: 'Google Cloud の OAuth クライアントID',
      ...(previous !== undefined
        ? { currentValue: previous.clientId, initialValue: previous.clientId }
        : {}),
    });
    const clientSecret = await prompter.text({
      title: 'Chrome Client Secret',
      description: 'OAuth クライアントシークレット（入力は画面に表示されません）',
      secret: true,
      ...(previous !== undefined ? { currentValue: previous.clientSecret } : {}),
    });
    const refreshToken = await prompter.text({
      title: 'Chrome Refresh Token',
      description: 'OAuth リフレッシュトークン（入力は画面に表示されません）',
      secret: true,
      ...(previous !== undefined ? { currentValue: previous.refreshToken } : {}),
    });
    return { auth: 'oauth', clientId, clientSecret, refreshToken };
  }

  const previous = current?.auth === 'serviceAccount' ? current : undefined;
  const keyPath = await prompter.text({
    title: 'サービスアカウント JSONキーのパス',
    description: 'client_email と private_key を含むJSONファイル（相対パスはカレントディレクトリ基準）',
    ...(previous !== undefined
      ? { currentValue: previous.serviceAccountKey, initialValue: previous.serviceAccountKey }
      : {}),
    validate: (value) => validateServiceAccountKeyFile(value, cwd),
  });
  return { auth: 'serviceAccount', serviceAccountKey: path.resolve(cwd, keyPath) };
}

export async function runSetup(args: SetupCommandArgs, ctx: CommandContext): Promise<number> {
  const configPath = resolveUserConfigPath(ctx.env);
  const requestedTargets = parseTargets(args.targets);
  const existing = await loadUserConfig(configPath);

  let prompter: Prompter | undefined;
  try {
    prompter = createPrompter({
      header: ['webextpub setup', `設定ファイル: ${configPath}`],
    });

    let selected: TargetName[];
    if (requestedTargets !== undefined) {
      selected = requestedTargets;
    } else {
      const defaultSelected = TARGET_NAMES.filter((name) => existing[name] !== undefined);
      const options: Array<SelectOption<TargetName>> = [
        {
          value: 'chrome',
          label: 'Chrome Web Store',
          description: existing.chrome !== undefined ? '設定済み' : '未設定',
        },
        {
          value: 'firefox',
          label: 'Firefox (AMO)',
          description: existing.firefox !== undefined ? '設定済み' : '未設定',
        },
      ];
      selected = await prompter.multiSelect({
        title: '設定するターゲットを選択',
        description: 'Space で選択/解除して Enter で次へ進みます',
        options,
        initialSelected:
          defaultSelected.length > 0 ? defaultSelected : [...TARGET_NAMES],
      });
    }

    const next: StoredUserConfig = { ...existing };

    if (selected.includes('chrome')) {
      next.chrome = await promptChromeConfig(prompter, existing.chrome, ctx.cwd);
    }

    if (selected.includes('firefox')) {
      const current = existing.firefox;
      const apiKey = await prompter.text({
        title: 'Firefox (AMO) API Key',
        description: 'AMO の JWT issuer（例: user:12345:678）',
        ...(current !== undefined ? { currentValue: current.apiKey, initialValue: current.apiKey } : {}),
      });
      const apiSecret = await prompter.text({
        title: 'Firefox (AMO) API Secret',
        description: 'AMO の API シークレット（入力は画面に表示されません）',
        secret: true,
        ...(current !== undefined ? { currentValue: current.apiSecret } : {}),
      });
      next.firefox = { apiKey, apiSecret };
    }

    prompter.close();
    prompter = undefined;

    await writeUserConfig(configPath, next);

    ctx.logger.info(`ユーザー設定を保存しました: ${configPath}`);
    for (const line of describeConfig(next)) {
      ctx.logger.info(line);
    }
    ctx.logger.info('環境変数または .env に同じ変数がある場合は、そちらが優先されます。');
    ctx.logger.info('確認するには: webextpub publish --dry-run');
    return 0;
  } catch (error) {
    if (error instanceof SetupCancelledError) {
      ctx.logger.info('セットアップをキャンセルしました。');
      return 130;
    }
    throw error;
  } finally {
    prompter?.close();
  }
}
