// Section 16: one project's settings document, stored in projects.config and edited in Settings.
import { isFactorySecretName } from '@factory/harness';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

/**
 * ADR 0108: a cost reference in USD, or null when unspecified. Legacy `unlimited` remains readable.
 */
export const costLimit = (fallback: number | null) =>
  z
    .union([z.number().min(0), z.literal('unlimited'), z.null()])
    .default(fallback)
    .transform((v): number | null => (v === 'unlimited' ? null : v));

const nullableString = z.string().nullable().default(null);
export const MAX_CLAUDE_CODE_SLOTS = 10;

/**
 * Docs/decisions/0071: model tiers. A role names a tier, not a model; each harness maps the tiers to models. `deep`
 * plans and designs, `standard` writes, tests and reviews, `light` answers short questions.
 */
export const MODEL_TIERS = ['deep', 'standard', 'light'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
/** Reasoning effort a run asks for (Claude Code `--effort`; Codex `model_reasoning_effort`). */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

const tierModels = (defaults: Record<ModelTier, string | null>) =>
  z
    .object({
      deep: z.string().nullable().default(defaults.deep),
      standard: z.string().nullable().default(defaults.standard),
      light: z.string().nullable().default(defaults.light),
    })
    .prefault({});
const workStates = [
  'received',
  'triaging',
  'needs_info',
  'awaiting_human',
  'planning',
  'in_progress',
  'replanning',
  'accepting',
  'awaiting_approval',
  'done',
  'rejected',
  'escalated',
  'paused',
  'cancelled',
  'failed',
] as const;
const statusMap = z.partialRecord(z.enum(workStates), z.string());

export const FactoryConfigSchema = z.object({
  project: z.object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    name: z.string(),
    timezone: z.string().default('UTC'),
    default_branch: z.string().default('main'),
  }),
  bindings: z
    .object({
      github: z
        .object({
          owner: z.string(),
          repo: z.string(),
          project_number: z.number().int().nullable().optional(),
        })
        .optional(),
      linear: z.object({ team_key: z.string(), team_id: z.string().optional() }).optional(),
      status_source: z.enum(['github', 'linear']).default('github'),
      internal: z.enum(['github', 'linear']).default('github'),
      /** Clone URL override (tests point this at a local bare repository). */
      repo_url: z.string().optional(),
    })
    .default({ status_source: 'github', internal: 'github' }),
  triggers: z
    .object({
      label: z.string().default('factory'),
      allow_bot_assignment: z.boolean().default(true),
      require_write_access: z.boolean().default(true),
      ignore_bots: z.boolean().default(true),
    })
    .prefault({}),
  status_mapping: z.object({ github: statusMap.default({}), linear: statusMap.default({}) }).prefault({}),
  sync: z
    .object({
      subissues_for_tasks: z.boolean().default(true),
      mirror_status: z.boolean().default(true),
      /** The plan on the issue as a checklist, edited in place as tasks move (edits notify nobody). */
      plan_comment: z.boolean().default(true),
      /** Docs/decisions/0060: a comment per task, cycle and phase; off by default, the plan comment shows progress. */
      phase_comments: z.boolean().default(false),
      schedules_to_milestones: z.boolean().default(true),
      scheduled_jobs_as_issues: z.boolean().default(true),
      internal_work_as_issues: z.boolean().default(true),
      comment_commands: z.boolean().default(true),
    })
    .prefault({}),
  /**
   * Where worker agents run (docs/decisions/0010): `local` is a git worktree on this host with the operator's own
   * claude/codex login and config; `docker` runs the same CLIs in the runner image with copies of that config.
   */
  sandbox: z
    .object({
      mode: z.enum(['local', 'docker']).default('local'),
      /** Runner image; null uses FACTORY_RUNNER_IMAGE, else factory-runner:local (pnpm runner:build). */
      image: nullableString,
      /** Docker network; `factory-egress` (docker compose --profile runner) limits egress to an allowlist. */
      network: z.string().default('bridge'),
      proxy: nullableString,
    })
    .prefault({}),
  harnesses: z
    .object({
      claude_code: z
        .object({
          pinned_version: nullableString,
          slots: z
            .number()
            .int()
            .min(0)
            .default(MAX_CLAUDE_CODE_SLOTS)
            .transform((slots) => Math.min(slots, MAX_CLAUDE_CODE_SLOTS)),
          // Docs/decisions/0071: set, every role without a model of its own runs on it, whatever its tier.
          model: nullableString,
          tiers: tierModels({ deep: 'opus', standard: 'sonnet', light: 'haiku' }),
        })
        .prefault({}),
      codex: z
        .object({
          pinned_version: nullableString,
          slots: z.number().int().min(0).default(4),
          model: nullableString,
          // Null: the operator's own Codex model (~/.codex/config.toml).
          tiers: tierModels({ deep: null, standard: null, light: null }),
        })
        .prefault({}),
      allow_unpinned: z.boolean().default(false),
      /**
       * Host variables both CLIs also see (docs/decisions/0035), on top of the built-in list (process basics,
       * model-provider settings, the operator's `gh` login). Factory secrets are refused.
       */
      env_passthrough: z
        .array(
          z
            .string()
            .regex(/^[A-Za-z_][A-Za-z0-9_()]*$/, 'not an environment variable name')
            .refine(
              (n) => !isFactorySecretName(n),
              'factory settings and secrets are never passed to agents',
            ),
        )
        .default([]),
    })
    .prefault({}),
  jev: z
    .object({
      base_url: z.string().default('https://api.typesafe.ai'),
      model: z.string().default('jev-1.13.0'),
      thresholds: z
        .object({
          auto: z.number().min(0).max(1).default(0.8),
          supervisor: z.number().min(0).max(1).default(0.5),
        })
        .prefault({}),
      checkpoint_thresholds: z
        .record(z.string(), z.object({ auto: z.number(), supervisor: z.number() }))
        .default({}),
      fallback_to_supervisor: z.boolean().default(true),
    })
    .prefault({}),
  policies: z
    .object({
      // Docs/decisions/0063: no counts end the work (max_cycles_per_task, escalate_on_repeated_failure,
      // auto_recoveries and max_reopens are gone; older files that set them still load). The budgets do.
      max_parallel_tasks: z.number().int().min(1).default(3),
      /** The work item's Check phase runs the checker on the merged work (docs/decisions/0029). */
      checker: z.boolean().default(true),
      preview_deploy: z.boolean().default(true),
      merge_on_approve: z.boolean().default(false),
      /** Squash-merge the PR once every task is accepted and the full checks pass (docs/decisions/0024). */
      auto_merge: z.boolean().default(false),
      allowed_paths_default: z.array(z.string()).default(['src/**', 'tests/**', 'docs/**']),
      forbidden_paths: z.array(z.string()).default(['.github/workflows/**', 'infra/prod/**', '**/.env*']),
      intake_paused: z.boolean().default(false),
      /**
       * Docs/decisions/0050: kinds of work whose pull requests merge without a person once people approved the last
       * `earn_after` of them unchanged; only within `max_size`, without risk flags, and with the checker on.
       */
      autonomy: z
        .object({
          kinds: z
            .array(z.enum(['feature', 'bug', 'refactor', 'docs', 'ops', 'idea', 'question']))
            .default([]),
          max_size: z.enum(['XS', 'S', 'M', 'L', 'XL']).default('S'),
          earn_after: z.number().int().min(1).default(3),
        })
        .prefault({}),
      /**
       * Docs/decisions/0051: run the required check commands on each new head of the default branch, and open a bug
       * issue for the factory when one fails.
       */
      watch_default_branch: z.boolean().default(false),
      /** Docs/decisions/0048: replies and replan notes from people with write access become project preferences. */
      learn_preferences: z.boolean().default(true),
      /**
       * Docs/decisions/0060: the factory's open pull request is watched: failing CI replans it, and a branch behind or
       * conflicting with the default branch is brought up to date.
       */
      watch_pull_requests: z.boolean().default(true),
      /**
       * Docs/decisions/0060: an item waiting on a person is reminded after `after_hours` in that state, at most `max`
       * times (0 hours turns reminders off); a `needs_info` item then goes ahead with stated assumptions.
       */
      reminders: z
        .object({
          after_hours: z.number().min(0).default(24),
          max: z.number().int().min(0).default(2),
          proceed_without_answer: z.boolean().default(true),
        })
        .prefault({}),
      /** Docs/decisions/0060: follow-ups that workers report become one proposed issue per item, without the trigger label. */
      propose_follow_ups: z.boolean().default(false),
    })
    .prefault({}),
  budgets: z
    .object({
      // Docs/decisions/0064: the totals, for every agent together; `unlimited` (or null) switches one off. An issue's
      // default is two agents' quotas ($20 each), the day's a few issues.
      daily_usd: costLimit(150),
      per_work_item_usd: costLimit(40),
      task_wall_clock_minutes: z.number().min(1).default(30),
      /** Section 11.1 "work item budget in minutes"; not in the section 16 example (docs/decisions/0004). */
      per_work_item_minutes: z.number().min(1).default(480),
    })
    .prefault({}),
  checks: z
    .object({
      build: nullableString,
      test: nullableString,
      lint: nullableString,
      typecheck: nullableString,
      // Docs/decisions/0066: no change-size limit. An older `max_diff_lines` in factory.yaml or the stored settings
      // still loads; the key is dropped.
      custom: z
        .array(
          z.object({
            id: z.string(),
            command: z.string(),
            required: z.boolean().default(true),
            // Docs/decisions/0074: false for a check whose result depends on where it runs, not only on the files.
            cache: z.boolean().default(true),
          }),
        )
        .default([]),
    })
    .prefault({}),
  pricing: z
    .object({
      codex: z
        .object({ input: z.number().nullable().default(null), output: z.number().nullable().default(null) })
        .prefault({}),
      jev: z.object({ input: z.number().nullable().default(null) }).prefault({}),
    })
    .prefault({}),
  schedules: z
    .array(
      z.object({ name: z.string(), cron: z.string(), playbook: z.string(), timezone: z.string().optional() }),
    )
    .default([]),
  notifications: z
    .object({
      email_on_escalation: z.boolean().default(true),
      notify_on_approval_waiting: z.boolean().default(true),
    })
    .prefault({}),
  /**
   * Docs/decisions/0054: chat channels. Feishu: what the factory asks or reports on an issue also goes to this chat, one
   * thread per work item; replies there from the allowed people answer, approve and command as on the issue, and
   * `@bot <request>` opens an issue. The bot's lark-cli is FACTORY_FEISHU_CLI.
   */
  channels: z
    .object({
      feishu: z
        .object({
          enabled: z.boolean().default(false),
          chat_id: z
            .string()
            .regex(/^(oc_[A-Za-z0-9]+)?$/)
            .default(''),
          /** Feishu users (open_id) who may answer, approve, command and request work, as people with write access. */
          allowed: z
            .array(
              z.object({ id: z.string().regex(/^ou_[A-Za-z0-9]+$/), name: z.string().optional() }).strict(),
            )
            .default([]),
          /**
           * The bot's own open_id. When set, only a mention of the bot is a request; when empty, any mention is (fine
           * while the bot receives only messages that mention it, the default Feishu permission).
           */
          bot_open_id: z
            .string()
            .regex(/^(ou_[A-Za-z0-9]+)?$/)
            .default(''),
          /**
           * A top-level message to the bot (a mention in the chat, or a direct message) may open an issue: the liaison
           * reads it first, and opens one when it asks for work (docs/decisions/0060). Off, it only answers.
           */
          intake: z.boolean().default(true),
          /** `attention`: what needs a person and how items end; `all`: plans too. */
          forward: z.enum(['attention', 'all']).default('attention'),
        })
        .prefault({}),
    })
    .prefault({}),
  /**
   * Docs/decisions/0060: one person, every channel. Links a person's GitHub login, Linear display name and Feishu
   * open_id, so the conversation, briefings and the liaison show one name whichever channel they wrote on. It grants
   * nothing: write access and `channels.feishu.allowed` still decide who may command the factory.
   */
  people: z
    .array(
      z
        .object({
          name: z.string().min(1),
          github: z.string().optional(),
          linear: z.string().optional(),
          feishu: z
            .string()
            .regex(/^ou_[A-Za-z0-9]+$/)
            .optional(),
        })
        .strict(),
    )
    .default([]),
});

export type FactoryConfig = z.infer<typeof FactoryConfigSchema>;
export type FactoryConfigInput = z.input<typeof FactoryConfigSchema>;

export function parseFactoryConfig(input: string | unknown): FactoryConfig {
  const raw = typeof input === 'string' ? parseYaml(input) : input;
  const parsed = FactoryConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `Invalid factory config: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  return parsed.data;
}

/** Thresholds for one checkpoint: the per-checkpoint override, else the project default (section 10.4). */
export function thresholdsFor(
  config: FactoryConfig,
  checkpoint: string,
): { auto: number; supervisor: number } {
  return config.jev.checkpoint_thresholds[checkpoint] ?? config.jev.thresholds;
}

/**
 * Docs/decisions/0071: the model a role without one of its own runs on: the harness's project-wide model when set,
 * else its tier's model, else the CLI's default (null).
 */
export function tierModel(
  config: Pick<FactoryConfig, 'harnesses'>,
): (h: 'claude_code' | 'codex', tier: ModelTier) => string | null {
  return (h, tier) => config.harnesses[h].model ?? config.harnesses[h].tiers[tier] ?? null;
}
