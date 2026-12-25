import { PgTypes } from "@effect/sql-pg";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";

type RegistrationCheckResult = {
  allowed: boolean;
  reason: string;
  invitation?: {
    id: string;
    email: string;
    organizationId: string;
    organizationName: string;
    inviterName: string;
    expiresAt: Date;
    status: string;
  };
};

export async function checkRegistrationAllowed(
  email?: string,
  invitationId?: string,
  options?: { allowInvitationByEmail?: boolean },
): Promise<RegistrationCheckResult> {
  const isRegistrationDisabled = process.env.DISABLE_REGISTRATION === "true";

  if (!isRegistrationDisabled) {
    return {
      allowed: true,
      reason: "Registration is enabled",
    };
  }

  const canMatchByEmail = Boolean(options?.allowInvitationByEmail && email);

  if (!invitationId && !canMatchByEmail) {
    return {
      allowed: false,
      reason:
        "Registration is currently disabled. Please use a valid invitation link to create an account.",
    };
  }

  const invitation = await findValidInvitation(email, invitationId);

  if (!invitation) {
    return {
      allowed: false,
      reason:
        "Registration is currently disabled. You need a valid invitation to create an account.",
    };
  }

  return {
    allowed: true,
    reason: "Valid invitation found",
    invitation,
  };
}

export async function hasPendingInvitationForEmail(
  email: string,
): Promise<boolean> {
  const [invitation] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`SELECT id FROM invitation
        WHERE email = ${email.toLowerCase()} AND status = 'pending'
          AND expires_at > ${PgTypes.timestamp(new Date())}
        LIMIT 1`,
    ),
  );
  return Boolean(invitation);
}

async function findValidInvitation(
  email?: string,
  invitationId?: string,
): Promise<RegistrationCheckResult["invitation"] | null> {
  if (!invitationId && !email) {
    return null;
  }

  const [row] = await runSql(
    Effect.flatMap(SqlClient, (sql) => {
      const conditions = [
        sql`invitation.status = 'pending'`,
        sql`invitation.expires_at > ${PgTypes.timestamp(new Date())}`,
      ];
      if (invitationId) conditions.push(sql`invitation.id = ${invitationId}`);
      if (email) {
        conditions.push(sql`invitation.email = ${email.toLowerCase()}`);
      }
      return sql<NonNullable<RegistrationCheckResult["invitation"]>>`
        SELECT invitation.id, invitation.email,
          invitation.organization_id AS "organizationId",
          organization.name AS "organizationName",
          "user".name AS "inviterName",
          invitation.expires_at AS "expiresAt", invitation.status
        FROM invitation
          JOIN organization ON invitation.organization_id = organization.id
          JOIN "user" ON invitation.inviter_id = "user".id
        WHERE ${sql.and(conditions)}
        LIMIT 1`;
    }),
  );

  return row ?? null;
}

type InvitationDetails = {
  id: string;
  email: string;
  organizationName: string;
  inviterName: string;
  expiresAt: Date;
  status: string;
  expired: boolean;
};

type InvitationDetailsResult = {
  valid: boolean;
  invitation?: InvitationDetails;
  error?: string;
};

export async function getInvitationDetails(
  invitationId: string,
): Promise<InvitationDetailsResult> {
  const now = new Date();

  const [row] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<Omit<InvitationDetails, "expired">>`
        SELECT invitation.id, invitation.email,
          organization.name AS "organizationName",
          "user".name AS "inviterName",
          invitation.expires_at AS "expiresAt", invitation.status
        FROM invitation
          JOIN organization ON invitation.organization_id = organization.id
          JOIN "user" ON invitation.inviter_id = "user".id
        WHERE invitation.id = ${invitationId}
        LIMIT 1`,
    ),
  );

  if (!row) {
    return {
      valid: false,
      error: "Invitation not found",
    };
  }

  const expired = row.expiresAt < now;
  const isAccepted = row.status === "accepted";
  const isCanceled = row.status === "canceled";

  const baseInvitation: InvitationDetails = {
    id: row.id,
    email: row.email,
    organizationName: row.organizationName,
    inviterName: row.inviterName,
    expiresAt: row.expiresAt,
    status: row.status,
    expired,
  };

  if (isAccepted) {
    return {
      valid: false,
      error: "This invitation has already been accepted",
    };
  }

  if (isCanceled) {
    return {
      valid: false,
      error: "This invitation has been canceled",
    };
  }

  if (expired) {
    return {
      valid: false,
      invitation: baseInvitation,
      error: "This invitation has expired",
    };
  }

  return {
    valid: true,
    invitation: baseInvitation,
  };
}

export async function getUserPendingInvitations(userEmail: string) {
  return runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{
        id: string;
        email: string;
        organizationId: string;
        organizationName: string;
        inviterName: string;
        expiresAt: Date;
        createdAt: Date;
        status: string;
      }>`
        SELECT invitation.id, invitation.email,
          invitation.organization_id AS "organizationId",
          organization.name AS "organizationName",
          "user".name AS "inviterName",
          invitation.expires_at AS "expiresAt",
          invitation.created_at AS "createdAt", invitation.status
        FROM invitation
          JOIN organization ON invitation.organization_id = organization.id
          JOIN "user" ON invitation.inviter_id = "user".id
        WHERE invitation.email = ${userEmail.toLowerCase()}
          AND invitation.status = 'pending'
          AND invitation.expires_at > ${PgTypes.timestamp(new Date())}
        ORDER BY invitation.created_at`,
    ),
  );
}
