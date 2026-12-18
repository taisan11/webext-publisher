import type { ChromeTargetConfig, FirefoxTargetConfig, TargetName } from '../config';
import { resolveChromeCredentials, resolveFirefoxCredentials, type ChromeCredentials, type FirefoxCredentials } from '../env';
import { ApiError, PreflightError } from '../errors';
import { errorMessage, type Logger } from '../logger';
import { publishChrome } from '../targets/chrome';
import { publishFirefox } from '../targets/firefox';
import { inspectZipManifest, resolveZipForTarget, toDisplayPath, type ManifestInfo, type ResolvedZip } from '../zip-resolver';
import { firstLine, loadConfigForCommand, safeJson, selectTargets, type CommandContext } from './shared';

export interface PublishCommandArgs {
  targets?: string[];
  configPath?: string;
  zip?: string;
  dryRun?: boolean;
}

interface BasePlan {
  zip: ResolvedZip;
  manifest: ManifestInfo;
}

interface ChromePlan extends BasePlan {
  target: 'chrome';
  config: ChromeTargetConfig;
  credentials: ChromeCredentials;
}

interface FirefoxPlan extends BasePlan {
  target: 'firefox';
  config: FirefoxTargetConfig;
  credentials: FirefoxCredentials;
}

type PublishPlan = ChromePlan | FirefoxPlan;

function logZipPlan(plan: PublishPlan, projectRoot: string, logger: Logger): void {
  const displayPath = toDisplayPath(projectRoot, plan.zip.path);
  logger.info(`[zip] ${plan.target}: ${displayPath} (${plan.zip.label})`);
  if (plan.zip.candidates !== undefined && plan.zip.candidates.length > 1) {
    const candidates = plan.zip.candidates
      .map((candidate) => toDisplayPath(projectRoot, candidate))
      .join(', ');
    logger.verbose(`[zip] ${plan.target}: 検出候補: ${candidates}`);
  }
}

export async function runPublish(
  args: PublishCommandArgs,
  ctx: CommandContext,
): Promise<number> {
  const loaded = await loadConfigForCommand(args.configPath, ctx.cwd);
  const targets = selectTargets(args.targets, loaded.config);

  const plans: PublishPlan[] = [];
  const errors: string[] = [];

  for (const target of targets) {
    const targetErrors: string[] = [];
    let credentials: ChromeCredentials | FirefoxCredentials | undefined;
    let zip: ResolvedZip | undefined;
    let manifest: ManifestInfo | undefined;

    try {
      credentials =
        target === 'chrome'
          ? resolveChromeCredentials(ctx.env, ctx.cwd)
          : resolveFirefoxCredentials(ctx.env);
    } catch (error) {
      if (error instanceof PreflightError) targetErrors.push(error.message);
      else throw error;
    }

    try {
      zip = await resolveZipForTarget({
        target,
        ...(args.zip !== undefined ? { cliZip: args.zip } : {}),
        config: loaded.config,
        projectRoot: loaded.projectRoot,
        cwd: ctx.cwd,
      });
    } catch (error) {
      if (error instanceof PreflightError) targetErrors.push(error.message);
      else throw error;
    }

    if (zip !== undefined) {
      try {
        manifest = await inspectZipManifest(zip.path, toDisplayPath(loaded.projectRoot, zip.path));
      } catch (error) {
        if (error instanceof PreflightError) targetErrors.push(error.message);
        else throw error;
      }
    }

    if (targetErrors.length > 0) {
      errors.push(...targetErrors.map((message) => `[${target}] ${message}`));
      continue;
    }

    if (target === 'chrome') {
      plans.push({
        target,
        config: loaded.config.targets.chrome as ChromeTargetConfig,
        credentials: credentials as ChromeCredentials,
        zip: zip as ResolvedZip,
        manifest: manifest as ManifestInfo,
      });
    } else {
      plans.push({
        target,
        config: loaded.config.targets.firefox as FirefoxTargetConfig,
        credentials: credentials as FirefoxCredentials,
        zip: zip as ResolvedZip,
        manifest: manifest as ManifestInfo,
      });
    }
  }

  if (errors.length > 0) {
    throw new PreflightError([...new Set(errors)].join('\n'));
  }

  if (args.dryRun === true) {
    for (const plan of plans) {
      logZipPlan(plan, loaded.projectRoot, ctx.logger);
      if (plan.target === 'chrome') {
        ctx.logger.info(
          `[dry-run] chrome: ${plan.manifest.name} ${plan.manifest.version} → アップロード、公開申請`,
        );
      } else {
        ctx.logger.info(
          `[dry-run] firefox: ${plan.manifest.name} ${plan.manifest.version} → アップロード、検証、バージョン作成 (channel=${plan.config.channel})`,
        );
      }
    }
    ctx.logger.info('[dry-run] 事前チェックに成功しました。ネットワークアクセスは行っていません。');
    return 0;
  }

  const outcomes: Array<{ target: TargetName; ok: boolean; label: string; detail: string }> = [];

  for (const plan of plans) {
    logZipPlan(plan, loaded.projectRoot, ctx.logger);
    try {
      const result =
        plan.target === 'chrome'
          ? await publishChrome({
              config: plan.config,
              credentials: plan.credentials,
              zipPath: plan.zip.path,
              manifest: plan.manifest,
              logger: ctx.logger,
            })
          : await publishFirefox({
              config: plan.config,
              credentials: plan.credentials,
              zipPath: plan.zip.path,
              manifest: plan.manifest,
              logger: ctx.logger,
            });

      outcomes.push({
        target: plan.target,
        ok: true,
        label: `${plan.manifest.name} ${result.version}`,
        detail: `state=${result.state}${result.url ? ` ${result.url}` : ''}`,
      });
    } catch (error) {
      const message = errorMessage(error);
      ctx.logger.error(`[${plan.target}] 失敗: ${message}`);
      if (error instanceof ApiError && error.body !== undefined) {
        ctx.logger.verbose(`[${plan.target}] レスポンス詳細: ${safeJson(error.body)}`);
      }
      outcomes.push({
        target: plan.target,
        ok: false,
        label: `${plan.manifest.name} ${plan.manifest.version}`,
        detail: firstLine(message),
      });
    }
  }

  ctx.logger.info('サマリー:');
  for (const outcome of outcomes) {
    if (outcome.ok) {
      ctx.logger.info(`  ${outcome.target}: 成功 (${outcome.label}, ${outcome.detail})`);
    } else {
      ctx.logger.info(`  ${outcome.target}: 失敗 - ${outcome.detail}`);
    }
  }

  return outcomes.every((outcome) => outcome.ok) ? 0 : 1;
}
