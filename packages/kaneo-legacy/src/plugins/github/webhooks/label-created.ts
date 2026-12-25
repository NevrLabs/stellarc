import { createId } from "@paralleldrive/cuid2";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../../../database/effect-sql";
import {
  organizationsOfWebhook,
  type WebhookSource,
} from "../services/connections";
import { findIntegrationsForWebhook } from "../services/task-service";

type LabelCreatedPayload = WebhookSource & {
  action: string;
  label: {
    name: string;
    color: string;
    description?: string | null;
  };
};

export async function handleLabelCreated(payload: LabelCreatedPayload) {
  const { label } = payload;
  const color = label.color ? `#${label.color}` : "#6B7280";

  const integrations = await findIntegrationsForWebhook(
    payload,
    await organizationsOfWebhook(payload),
  );
  for (const { organizationId } of integrations) {
    await runSql(
      Effect.flatMap(
        SqlClient,
        (sql) => sql`INSERT INTO label
            (id, name, color, organization_id, source)
          SELECT ${createId()}, ${label.name}, ${color}, ${organizationId},
            'repo'
          WHERE NOT EXISTS (SELECT 1 FROM label
            WHERE organization_id = ${organizationId}
              AND name = ${label.name})
          ON CONFLICT (organization_id, name) WHERE task_id IS NULL DO NOTHING`,
      ),
    );
  }
}
