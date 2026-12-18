import type { ChromeTargetConfig, FirefoxTargetConfig, TargetName } from '../config';
import { resolveChromeCredentials, resolveFirefoxCredentials, type ChromeCredentials, type FirefoxCredentials } from '../env';
import { ApiError, PreflightError } from '../errors';
import { errorMessage } from '../logger';
import { fetchChromeStatus, formatChromeStatusLines } from '../targets/chrome';
import { fetchFirefoxStatus } from '../targets/firefox';
import { firstLine, loadConfigForCommand, safeJson, selectTargets, type CommandContext } from './shared';

export interface StatusCommandArgs {
  targets?: string[];
  configPath?: string;
}

interface ChromeStatusPlan {
  target: 'chrome';
  config: ChromeTargetConfig;
  credentials: ChromeCredentials;
}

interface FirefoxStatusPlan {
  target: 'firefox';
  config: FirefoxTargetConfig;
  credentials: FirefoxCredentials;
}

type StatusPlan = ChromeStatusPlan | FirefoxStatusPlan;

export async function runStatus(
  args: StatusCommandArgs,
  ctx: CommandContext,
): Promise<number> {
  const loaded = await loadConfigForCommand(args.configPath, ctx.cwd);
  const targets = selectTargets(args.targets, loaded.config);

  const plans: StatusPlan[] = [];
  const errors: string[] = [];

  for (const target of targets) {
    try {
      if (target === 'chrome') {
        plans.push({
          target,
          config: loaded.config.targets.chrome as ChromeTargetConfig,
          credentials: resolveChromeCredentials(ctx.env, ctx.cwd),
        });
      } else {
        plans.push({
          target,
          config: loaded.config.targets.firefox as FirefoxTargetConfig,
          credentials: resolveFirefoxCredentials(ctx.env),
        });
      }
    } catch (error) {
      if (error instanceof PreflightError) errors.push(`[${target}] ${error.message}`);
      else throw error;
    }
  }

  if (errors.length > 0) {
    throw new PreflightError(errors.join('\n'));
  }

  const outcomes: Array<{ target: TargetName; ok: boolean; detail: string }> = [];

  for (const plan of plans) {
    try {
      if (plan.target === 'chrome') {
        const status = await fetchChromeStatus({ config: plan.config, credentials: plan.credentials });
        for (const line of formatChromeStatusLines(status)) {
          ctx.logger.info(`[chrome] ${line}`);
        }
      } else {
        const lines = await fetchFirefoxStatus({
          config: plan.config,
          credentials: plan.credentials,
          logger: ctx.logger,
        });
        for (const line of lines) {
          ctx.logger.info(`[firefox] ${line}`);
        }
      }
      outcomes.push({ target: plan.target, ok: true, detail: '' });
    } catch (error) {
      const message = errorMessage(error);
      ctx.logger.error(`[${plan.target}] 失敗: ${message}`);
      if (error instanceof ApiError && error.body !== undefined) {
        ctx.logger.verbose(`[${plan.target}] レスポンス詳細: ${safeJson(error.body)}`);
      }
      outcomes.push({ target: plan.target, ok: false, detail: firstLine(message) });
    }
  }

  ctx.logger.info('サマリー:');
  for (const outcome of outcomes) {
    if (outcome.ok) {
      ctx.logger.info(`  ${outcome.target}: 成功`);
    } else {
      ctx.logger.info(`  ${outcome.target}: 失敗 - ${outcome.detail}`);
    }
  }

  return outcomes.every((outcome) => outcome.ok) ? 0 : 1;
}
