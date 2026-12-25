import { PgTypes } from "@effect/sql-pg";
import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { HTTPException } from "hono/http-exception";
import { runSql } from "../database/effect-sql";
import { assertPublicWebhookDestination } from "../plugins/generic-webhook/config";
import { PREFERENCE, type PreferenceRow } from "./rows";
import { decryptSecret, encryptSecret } from "./secrets";

export type NotificationPreferenceBoardMode = "all" | "selected";

type RuleRow = {
  id: string;
  organizationId: string;
  organizationName: string;
  isActive: boolean;
  emailEnabled: boolean;
  ntfyEnabled: boolean;
  gotifyEnabled: boolean;
  webhookEnabled: boolean;
  boardMode: NotificationPreferenceBoardMode;
  selectedBoardIds: string[];
  createdAt: Date;
  updatedAt: Date;
};

export type NotificationPreferenceResponse = {
  emailAddress: string | null;
  emailEnabled: boolean;
  ntfyEnabled: boolean;
  ntfyConfigured: boolean;
  ntfyServerUrl: string | null;
  ntfyTopic: string | null;
  ntfyTokenConfigured: boolean;
  maskedNtfyToken: string | null;
  gotifyEnabled: boolean;
  gotifyConfigured: boolean;
  gotifyServerUrl: string | null;
  gotifyTokenConfigured: boolean;
  maskedGotifyToken: string | null;
  webhookEnabled: boolean;
  webhookConfigured: boolean;
  webhookUrl: string | null;
  webhookSecretConfigured: boolean;
  maskedWebhookSecret: string | null;
  taskAssignmentEnabled: boolean;
  taskCommentEnabled: boolean;
  taskStatusChangeEnabled: boolean;
  dueDateReminderEnabled: boolean;
  dueDateReminderLeadTimeMinutes: number;
  organizations: RuleRow[];
  createdAt: Date | null;
  updatedAt: Date | null;
};

export type UpdateNotificationPreferenceInput = {
  emailEnabled?: boolean;
  ntfyEnabled?: boolean;
  ntfyServerUrl?: string | null;
  ntfyTopic?: string | null;
  ntfyToken?: string | null;
  gotifyEnabled?: boolean;
  gotifyServerUrl?: string | null;
  gotifyToken?: string | null;
  webhookEnabled?: boolean;
  webhookUrl?: string | null;
  webhookSecret?: string | null;
  taskAssignmentEnabled?: boolean;
  taskCommentEnabled?: boolean;
  taskStatusChangeEnabled?: boolean;
  dueDateReminderEnabled?: boolean;
  dueDateReminderLeadTimeMinutes?: number;
};

export type UpsertOrganizationRuleInput = {
  isActive: boolean;
  emailEnabled: boolean;
  ntfyEnabled: boolean;
  gotifyEnabled: boolean;
  webhookEnabled: boolean;
  boardMode: NotificationPreferenceBoardMode;
  selectedBoardIds?: string[];
};

/** What saving a preference does to one channel of the user's rules. */
function cascade(
  column:
    | "email_enabled"
    | "ntfy_enabled"
    | "gotify_enabled"
    | "webhook_enabled",
  usable: boolean,
  before: boolean | undefined,
) {
  if (!usable) return { [column]: false };
  return before ? {} : { [column]: true };
}

function normalizeOptionalString(value: string | null | undefined) {
  if (typeof value !== "string") {
    return value === null ? null : undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function maskValue(value: string | undefined | null): string | null {
  if (!value) return null;
  return value.length > 8 ? `${value.slice(0, 4)}…${value.slice(-4)}` : "••••";
}

function normalizeSecretInput(
  inputValue: string | null | undefined,
  existingValue: string | null | undefined,
) {
  if (inputValue === undefined) {
    return normalizeOptionalString(existingValue ?? undefined);
  }

  return normalizeOptionalString(inputValue);
}

async function assertOrganizationMembership(
  userId: string,
  organizationId: string,
) {
  const [membership] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM organization_member
        WHERE user_id = ${userId} AND organization_id = ${organizationId}
        LIMIT 1`,
    ),
  );

  if (!membership) {
    throw new HTTPException(403, {
      message: "You don't have access to this organization",
    });
  }
}

async function findPreference(userId: string) {
  const [preference] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<PreferenceRow>`SELECT ${sql.literal(PREFERENCE)}
        FROM user_notification_preference WHERE user_id = ${userId}`,
    ),
  );
  return preference;
}

async function findRuleId(userId: string, organizationId: string) {
  const [rule] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string }>`SELECT id FROM user_notification_org_rule
        WHERE user_id = ${userId} AND organization_id = ${organizationId}`,
    ),
  );
  return rule?.id;
}

export async function validateBoardSelection(
  organizationId: string,
  selectedBoardIds: string[],
) {
  if (selectedBoardIds.length === 0) {
    throw new HTTPException(400, {
      message: "Select at least one board for selected board mode",
    });
  }

  const boards = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM board
        WHERE organization_id = ${organizationId}
          AND id IN ${sql.in(selectedBoardIds)}`,
    ),
  );

  if (boards.length !== selectedBoardIds.length) {
    throw new HTTPException(400, {
      message: "One or more selected boards are invalid",
    });
  }
}

export async function getNotificationPreferences(
  userId: string,
  emailAddress: string | null,
): Promise<NotificationPreferenceResponse> {
  const preference = await findPreference(userId);

  const decryptedPreference = preference
    ? {
        ...preference,
        ntfyToken: decryptSecret(preference.ntfyToken),
        gotifyToken: decryptSecret(preference.gotifyToken),
        webhookSecret: decryptSecret(preference.webhookSecret),
      }
    : null;

  const rules = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<RuleRow>`SELECT rule.id,
          rule.organization_id AS "organizationId",
          organization.name AS "organizationName",
          rule.is_active AS "isActive", rule.email_enabled AS "emailEnabled",
          rule.ntfy_enabled AS "ntfyEnabled",
          rule.gotify_enabled AS "gotifyEnabled",
          rule.webhook_enabled AS "webhookEnabled",
          CASE rule.board_mode WHEN 'selected' THEN 'selected' ELSE 'all' END
            AS "boardMode",
          ARRAY(SELECT board_id FROM user_notification_org_board
            WHERE org_rule_id = rule.id) AS "selectedBoardIds",
          rule.created_at AS "createdAt", rule.updated_at AS "updatedAt"
        FROM user_notification_org_rule rule
          JOIN organization ON rule.organization_id = organization.id
        WHERE rule.user_id = ${userId}
        ORDER BY rule.created_at`,
    ),
  );

  return {
    emailAddress,
    emailEnabled: decryptedPreference?.emailEnabled ?? false,
    ntfyEnabled: decryptedPreference?.ntfyEnabled ?? false,
    ntfyConfigured: Boolean(
      decryptedPreference?.ntfyServerUrl && decryptedPreference?.ntfyTopic,
    ),
    ntfyServerUrl: decryptedPreference?.ntfyServerUrl ?? null,
    ntfyTopic: decryptedPreference?.ntfyTopic ?? null,
    ntfyTokenConfigured: Boolean(decryptedPreference?.ntfyToken),
    maskedNtfyToken: maskValue(decryptedPreference?.ntfyToken),
    gotifyEnabled: decryptedPreference?.gotifyEnabled ?? false,
    gotifyConfigured: Boolean(
      decryptedPreference?.gotifyServerUrl && decryptedPreference?.gotifyToken,
    ),
    gotifyServerUrl: decryptedPreference?.gotifyServerUrl ?? null,
    gotifyTokenConfigured: Boolean(decryptedPreference?.gotifyToken),
    maskedGotifyToken: maskValue(decryptedPreference?.gotifyToken),
    webhookEnabled: decryptedPreference?.webhookEnabled ?? false,
    webhookConfigured: Boolean(decryptedPreference?.webhookUrl),
    webhookUrl: decryptedPreference?.webhookUrl ?? null,
    webhookSecretConfigured: Boolean(decryptedPreference?.webhookSecret),
    maskedWebhookSecret: maskValue(decryptedPreference?.webhookSecret),
    taskAssignmentEnabled: preference?.taskAssignmentEnabled ?? true,
    taskCommentEnabled: preference?.taskCommentEnabled ?? true,
    taskStatusChangeEnabled: preference?.taskStatusChangeEnabled ?? true,
    dueDateReminderEnabled: preference?.dueDateReminderEnabled ?? true,
    dueDateReminderLeadTimeMinutes:
      preference?.dueDateReminderLeadTimeMinutes ?? 1440,
    organizations: [...rules],
    createdAt: preference?.createdAt ?? null,
    updatedAt: preference?.updatedAt ?? null,
  };
}

export async function updateNotificationPreferences(
  userId: string,
  emailAddress: string | null,
  input: UpdateNotificationPreferenceInput,
): Promise<NotificationPreferenceResponse> {
  const existing = await findPreference(userId);

  const decryptedExisting = existing
    ? {
        ...existing,
        ntfyToken: decryptSecret(existing.ntfyToken),
        gotifyToken: decryptSecret(existing.gotifyToken),
        webhookSecret: decryptSecret(existing.webhookSecret),
      }
    : null;

  const ntfyServerUrl = normalizeOptionalString(
    input.ntfyServerUrl ?? decryptedExisting?.ntfyServerUrl,
  );
  const ntfyTopic = normalizeOptionalString(
    input.ntfyTopic ?? decryptedExisting?.ntfyTopic,
  );
  const ntfyToken = normalizeSecretInput(
    input.ntfyToken,
    decryptedExisting?.ntfyToken,
  );
  const gotifyServerUrl = normalizeOptionalString(
    input.gotifyServerUrl ?? decryptedExisting?.gotifyServerUrl,
  );
  const gotifyToken = normalizeSecretInput(
    input.gotifyToken,
    decryptedExisting?.gotifyToken,
  );
  const webhookUrl = normalizeOptionalString(
    input.webhookUrl ?? decryptedExisting?.webhookUrl,
  );
  const webhookSecret = normalizeSecretInput(
    input.webhookSecret,
    decryptedExisting?.webhookSecret,
  );

  const emailEnabled =
    input.emailEnabled ?? decryptedExisting?.emailEnabled ?? false;
  const ntfyEnabled =
    input.ntfyEnabled ?? decryptedExisting?.ntfyEnabled ?? false;
  const gotifyEnabled =
    input.gotifyEnabled ?? decryptedExisting?.gotifyEnabled ?? false;
  const webhookEnabled =
    input.webhookEnabled ?? decryptedExisting?.webhookEnabled ?? false;

  const shouldValidateNtfy =
    ntfyEnabled ||
    input.ntfyServerUrl !== undefined ||
    input.ntfyTopic !== undefined ||
    input.ntfyToken !== undefined;

  const shouldValidateGotify =
    gotifyEnabled ||
    input.gotifyServerUrl !== undefined ||
    input.gotifyToken !== undefined;

  const shouldValidateWebhook =
    webhookEnabled ||
    input.webhookUrl !== undefined ||
    input.webhookSecret !== undefined;

  if (emailEnabled && !emailAddress) {
    throw new HTTPException(400, {
      message: "Email notifications require an account email address",
    });
  }

  if (shouldValidateNtfy) {
    if (!ntfyServerUrl || !ntfyTopic) {
      throw new HTTPException(400, {
        message: "ntfy requires a server URL and topic",
      });
    }

    try {
      new URL(ntfyServerUrl);
      await assertPublicWebhookDestination(ntfyServerUrl);
    } catch (error) {
      throw new HTTPException(400, {
        message:
          error instanceof Error ? error.message : "Invalid ntfy server URL",
      });
    }
  }

  if (shouldValidateGotify) {
    if (!gotifyServerUrl || !gotifyToken) {
      throw new HTTPException(400, {
        message: "Gotify requires a server URL and app token",
      });
    }

    try {
      new URL(gotifyServerUrl);
      await assertPublicWebhookDestination(gotifyServerUrl);
    } catch (error) {
      throw new HTTPException(400, {
        message:
          error instanceof Error ? error.message : "Invalid Gotify server URL",
      });
    }
  }

  if (shouldValidateWebhook) {
    if (!webhookUrl) {
      throw new HTTPException(400, {
        message: "Webhook notifications require an endpoint URL",
      });
    }

    try {
      new URL(webhookUrl);
      await assertPublicWebhookDestination(webhookUrl);
    } catch (error) {
      throw new HTTPException(400, {
        message: error instanceof Error ? error.message : "Invalid webhook URL",
      });
    }
  }

  const storedGotifyToken =
    input.gotifyToken === undefined
      ? (existing?.gotifyToken ?? null)
      : (encryptSecret(gotifyToken) ?? null);
  const data = {
    email_enabled: emailEnabled,
    ntfy_enabled: ntfyEnabled,
    ntfy_server_url: ntfyServerUrl ?? null,
    ntfy_topic: ntfyTopic ?? null,
    ntfy_token:
      input.ntfyToken === undefined
        ? (existing?.ntfyToken ?? null)
        : (encryptSecret(ntfyToken) ?? null),
    gotify_enabled: gotifyEnabled,
    gotify_server_url: gotifyServerUrl ?? null,
    gotify_token: storedGotifyToken,
    webhook_enabled: webhookEnabled,
    webhook_url: webhookUrl ?? null,
    webhook_secret:
      input.webhookSecret === undefined
        ? (existing?.webhookSecret ?? null)
        : (encryptSecret(webhookSecret) ?? null),
    task_assignment_enabled:
      input.taskAssignmentEnabled ?? existing?.taskAssignmentEnabled ?? true,
    task_comment_enabled:
      input.taskCommentEnabled ?? existing?.taskCommentEnabled ?? true,
    task_status_change_enabled:
      input.taskStatusChangeEnabled ??
      existing?.taskStatusChangeEnabled ??
      true,
    due_date_reminder_enabled:
      input.dueDateReminderEnabled ?? existing?.dueDateReminderEnabled ?? true,
    due_date_reminder_lead_time_minutes: PgTypes.int4(
      input.dueDateReminderLeadTimeMinutes ??
        existing?.dueDateReminderLeadTimeMinutes ??
        1440,
    ),
  };

  await runSql(
    Effect.flatMap(SqlClient, (sql) =>
      existing
        ? sql`UPDATE user_notification_preference SET ${sql.update({
            ...data,
            updated_at: PgTypes.timestamp(new Date()),
          })} WHERE user_id = ${userId}`
        : sql`INSERT INTO user_notification_preference ${sql.insert({
            id: createId(),
            user_id: userId,
            ...data,
          })}`,
    ),
  );

  // A channel that is off, or not complete, is off in every rule; one that was
  // just turned on is on in every rule. Otherwise the rules keep what they have.
  const rules = {
    ...cascade("email_enabled", emailEnabled, existing?.emailEnabled),
    ...cascade(
      "ntfy_enabled",
      ntfyEnabled && Boolean(ntfyServerUrl && ntfyTopic),
      existing?.ntfyEnabled,
    ),
    ...cascade(
      "gotify_enabled",
      gotifyEnabled && Boolean(gotifyServerUrl && storedGotifyToken),
      existing?.gotifyEnabled,
    ),
    ...cascade(
      "webhook_enabled",
      webhookEnabled && Boolean(webhookUrl),
      existing?.webhookEnabled,
    ),
  };

  if (Object.keys(rules).length > 0) {
    await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql`UPDATE user_notification_org_rule SET ${sql.update({
          ...rules,
          updated_at: PgTypes.timestamp(new Date()),
        })} WHERE user_id = ${userId} AND is_active
          AND (email_enabled OR ntfy_enabled OR gotify_enabled
            OR webhook_enabled)`,
      ),
    );
  }

  return getNotificationPreferences(userId, emailAddress);
}

export async function upsertOrganizationRule(
  userId: string,
  organizationId: string,
  emailAddress: string | null,
  input: UpsertOrganizationRuleInput,
): Promise<NotificationPreferenceResponse> {
  await assertOrganizationMembership(userId, organizationId);

  if (input.boardMode === "selected") {
    await validateBoardSelection(organizationId, input.selectedBoardIds ?? []);
  }

  const preference = await findPreference(userId);

  if (input.emailEnabled && (!preference?.emailEnabled || !emailAddress)) {
    throw new HTTPException(400, {
      message: "Enable email notifications globally before using them here",
    });
  }

  if (
    input.ntfyEnabled &&
    (!preference?.ntfyEnabled ||
      !preference.ntfyServerUrl ||
      !preference.ntfyTopic)
  ) {
    throw new HTTPException(400, {
      message: "Enable ntfy notifications globally before using them here",
    });
  }

  if (
    input.webhookEnabled &&
    (!preference?.webhookEnabled || !preference.webhookUrl)
  ) {
    throw new HTTPException(400, {
      message: "Enable webhook notifications globally before using them here",
    });
  }

  if (
    input.gotifyEnabled &&
    (!preference?.gotifyEnabled ||
      !preference.gotifyServerUrl ||
      !preference.gotifyToken)
  ) {
    throw new HTTPException(400, {
      message: "Enable Gotify notifications globally before using them here",
    });
  }

  const existingId = await findRuleId(userId, organizationId);
  const orgRuleId = existingId ?? createId();
  const rule = {
    is_active: input.isActive,
    email_enabled: input.emailEnabled,
    ntfy_enabled: input.ntfyEnabled,
    gotify_enabled: input.gotifyEnabled,
    webhook_enabled: input.webhookEnabled,
    board_mode: input.boardMode,
  };
  const [first, ...rest] =
    input.boardMode === "selected"
      ? (input.selectedBoardIds ?? []).map((boardId) => ({
          id: createId(),
          organization_id: organizationId,
          org_rule_id: orgRuleId,
          board_id: boardId,
        }))
      : [];

  await runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      if (existingId) {
        yield* sql`UPDATE user_notification_org_rule SET ${sql.update({
          ...rule,
          updated_at: PgTypes.timestamp(new Date()),
        })} WHERE id = ${existingId}`;
      } else {
        yield* sql`INSERT INTO user_notification_org_rule ${sql.insert({
          id: orgRuleId,
          user_id: userId,
          organization_id: organizationId,
          ...rule,
        })}`;
      }
      yield* sql`
        DELETE FROM user_notification_org_board WHERE org_rule_id = ${orgRuleId}`;
      if (first) {
        yield* sql`INSERT INTO user_notification_org_board ${sql.insert([first, ...rest])}`;
      }
    }),
  );

  return getNotificationPreferences(userId, emailAddress);
}

export async function deleteOrganizationRule(
  userId: string,
  organizationId: string,
  emailAddress: string | null,
): Promise<NotificationPreferenceResponse> {
  await assertOrganizationMembership(userId, organizationId);

  const existingId = await findRuleId(userId, organizationId);

  if (!existingId) {
    throw new HTTPException(404, {
      message: "Organization notification rule not found",
    });
  }

  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`
        DELETE FROM user_notification_org_rule WHERE id = ${existingId}`,
    ),
  );

  return getNotificationPreferences(userId, emailAddress);
}
