import { render } from "@react-email/components";
import { config } from "dotenv-mono";
import * as nodemailer from "nodemailer";
import type { MagicLinkEmailProps } from "./templates/magic-link";
import MagicLinkEmail from "./templates/magic-link";
import NotificationEmail, {
  type NotificationEmailProps,
} from "./templates/notification";
import OrganizationInvitationEmail, {
  type OrganizationInvitationEmailProps,
} from "./templates/organization-invitation";
import type { OtpEmailProps } from "./templates/otp";
import OtpEmail from "./templates/otp";
import PasswordResetEmail, {
  type PasswordResetEmailProps,
} from "./templates/password-reset";
import { parseBoolEnv } from "./env";

config();

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  // E4 (env-honesty): the inverted read routes through the same helper as
  // every other boolean env read — `ture` no longer silently enables implicit
  // TLS. Unset keeps this seam's historical default (implicit TLS on).
  secure: parseBoolEnv("SMTP_SECURE", process.env.SMTP_SECURE) ?? true,
  port: Number(process.env.SMTP_PORT),
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASSWORD,
  },
  // E3 (env-honesty): a typo on a REQUIRE/TLS-intent variable fails at
  // transport construction naming the variable, never silently drops
  // required TLS (the Paseo #13069 defect).
  requireTLS:
    parseBoolEnv("SMTP_REQUIRE_TLS", process.env.SMTP_REQUIRE_TLS) ?? false,
  // Follow-up sweep (env-honesty E1): not one of this PR's three flagship
  // sites — converts with the remaining strict-equality reads.
  ignoreTLS: process.env.SMTP_IGNORE_TLS === "true",
});

export const sendMagicLinkEmail = async (
  to: string,
  subject: string,
  data: MagicLinkEmailProps,
) => {
  const emailTemplate = await render(MagicLinkEmail(data));
  try {
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html: emailTemplate,
    });
  } catch (error) {
    console.error("Error sending magic link email", error);
  }
};

export const sendOtpEmail = async (
  to: string,
  subject: string,
  data: OtpEmailProps,
) => {
  const emailTemplate = await render(OtpEmail(data));
  try {
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html: emailTemplate,
    });
  } catch (error) {
    console.error("Error sending OTP email", error);
  }
};

export const sendPasswordResetEmail = async (
  to: string,
  subject: string,
  data: PasswordResetEmailProps,
) => {
  const emailTemplate = await render(PasswordResetEmail(data));
  try {
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html: emailTemplate,
    });
  } catch (error) {
    console.error("Error sending password reset email", error);
  }
};

export type EmailResult = {
  success: boolean;
  reason?: "SMTP_NOT_CONFIGURED";
};

export const sendOrganizationInvitationEmail = async (
  to: string,
  subject: string,
  data: OrganizationInvitationEmailProps,
): Promise<EmailResult> => {
  if (!process.env.SMTP_HOST || !process.env.SMTP_FROM) {
    return { success: false, reason: "SMTP_NOT_CONFIGURED" };
  }

  try {
    const emailTemplate = await render(
      OrganizationInvitationEmail({ ...data, to }),
    );
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html: emailTemplate,
    });
    return { success: true };
  } catch (error) {
    console.error("Error sending organization invitation email", error);
    throw error;
  }
};

export const sendNotificationEmail = async (
  to: string,
  subject: string,
  data: NotificationEmailProps,
): Promise<EmailResult> => {
  if (!process.env.SMTP_HOST || !process.env.SMTP_FROM) {
    return { success: false, reason: "SMTP_NOT_CONFIGURED" };
  }

  try {
    const emailTemplate = await render(NotificationEmail(data));
    await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject,
      html: emailTemplate,
    });
    return { success: true };
  } catch (error) {
    console.error("Error sending notification email", error);
    throw error;
  }
};
