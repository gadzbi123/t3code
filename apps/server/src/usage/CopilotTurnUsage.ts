import { TurnTokenUsage, type UsageReadError } from "@t3tools/contracts";
import { isGitHubCopilotAgent } from "@t3tools/provider-acp-registry/server";
import type { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import {
  parseTimestampMs,
  type ProviderUsageInstance,
  type ProviderUsageReader,
  type ProviderUsageScan,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

// Copilot CLI keeps no usage history of its own, so this reads the turns T3 Code recorded.
const SOURCE_MESSAGE =
  "GitHub Copilot usage counts turns run in T3 Code since it began recording them; sessions run outside T3 Code are not included.";

// Copilot names Claude versions with a dot (claude-sonnet-5.5); the rate table uses a dash.
const copilotRateModel = (model: string) =>
  model.startsWith("claude-") ? model.replaceAll(".", "-") : model;

const decodeTurnUsage = Schema.decodeUnknownOption(Schema.fromJsonString(TurnTokenUsage));
const encodeInstanceIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export class CopilotTurnUsage extends Context.Service<
  CopilotTurnUsage,
  {
    readonly scan: (input: {
      readonly instances: ReadonlyArray<ProviderUsageInstance<AcpRegistrySettings>>;
      readonly windowStartMs: number;
    }) => Effect.Effect<ReadonlyArray<ProviderUsageScan>, UsageReadError>;
  }
>()("t3/usage/CopilotTurnUsage") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { stateDir } = yield* ServerConfig.ServerConfig;

  const scan: CopilotTurnUsage["Service"]["scan"] = Effect.fn("CopilotTurnUsage.scan")(function* ({
    instances,
    windowStartMs,
  }) {
    const instanceIds = instances.flatMap((instance) =>
      instance.configured && instance.config !== undefined && isGitHubCopilotAgent(instance.config)
        ? [instance.instanceId]
        : [],
    );
    if (instanceIds.length === 0) return [];
    const windowStart = DateTime.formatIso(DateTime.makeUnsafe(windowStartMs));
    const rows = yield* sql<{
      readonly provider_turn_id: string;
      readonly provider_thread_id: string;
      readonly completed_at: string | null;
      readonly usage_json: string | null;
      readonly model: string | null;
    }>`
      SELECT turn.provider_turn_id AS provider_turn_id,
        turn.provider_thread_id AS provider_thread_id,
        turn.completed_at AS completed_at,
        json_extract(turn.payload_json, '$.turnTokenUsage') AS usage_json,
        json_extract(run.payload_json, '$.modelSelection.model') AS model
      FROM orchestration_v2_projection_provider_threads AS thread
      JOIN orchestration_v2_projection_provider_turns AS turn
        ON turn.provider_thread_id = thread.provider_thread_id
      LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
        ON attempt.attempt_id = turn.run_attempt_id
      LEFT JOIN orchestration_v2_projection_runs AS run
        ON run.run_id = attempt.run_id
      WHERE thread.provider IN (SELECT value FROM json_each(${encodeInstanceIds(instanceIds)}))
        AND turn.completed_at >= ${windowStart}
    `.pipe(NodeSqliteClient.readOnly, Effect.result);
    if (rows._tag === "Failure") {
      yield* Effect.logWarning("could not read recorded Copilot turn usage", {
        cause: rows.failure,
      });
      return [
        {
          dir: stateDir,
          files: [],
          status: "failed",
          message: "GitHub Copilot turns recorded by T3 Code could not be read.",
        },
      ];
    }
    const records = rows.success.flatMap((row): readonly UsageRecord[] => {
      const timestampMs = parseTimestampMs(row.completed_at);
      const usage = Option.getOrUndefined(decodeTurnUsage(row.usage_json));
      if (
        timestampMs === null ||
        usage === undefined ||
        usage.inputTokens === undefined ||
        usage.outputTokens === undefined
      ) {
        return [];
      }
      const cachedInputTokens = usage.cachedInputTokens ?? 0;
      const cacheCreationTokens = usage.cacheCreationTokens ?? 0;
      const model = row.model ?? "unknown";
      const rateModel = copilotRateModel(model);
      return [
        {
          provider: "copilot",
          timestampMs,
          model,
          ...(rateModel === model ? {} : { rateModel }),
          sessionId: row.provider_thread_id,
          totals: {
            uncachedInputTokens: Math.max(
              0,
              usage.inputTokens - cachedInputTokens - cacheCreationTokens,
            ),
            cachedInputTokens,
            cacheCreationTokens,
            outputTokens: usage.outputTokens,
            reasoningTokens: usage.reasoningTokens ?? 0,
          },
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: `copilot:${row.provider_turn_id}`,
        },
      ];
    });
    return [
      {
        dir: stateDir,
        files: [{ path: stateDir, records }],
        status: "ok",
        message: SOURCE_MESSAGE,
      },
    ];
  });

  return CopilotTurnUsage.of({ scan });
});

export const layer = Layer.effect(CopilotTurnUsage, make);

export const copilotTurnUsageReader: ProviderUsageReader<AcpRegistrySettings, CopilotTurnUsage> = {
  kind: "scan",
  provider: "copilot",
  rateModel: copilotRateModel,
  scan: ({ instances, windowStartMs }) =>
    CopilotTurnUsage.pipe(Effect.flatMap((usage) => usage.scan({ instances, windowStartMs }))),
};
