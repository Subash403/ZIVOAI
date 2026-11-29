import { prisma } from './prisma';
import { Resend } from 'resend';
import { BRAND_ASSETS } from './brand';

export const DEFAULT_EMAIL_FROM = 'Zivo AI <notifications@zivoai.in>';

const EMAIL_ADDRESS_PATTERN = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

export interface ResendSendPayload {
  from: string;
  to: string | string[];
  subject: string;
  html: string;
  text: string;
}

export interface ResendSendResponse {
  data: { id: string } | null;
  error: { message: string; name?: string; statusCode?: number | null } | null;
}

export interface ResendClientLike {
  emails: {
    send: (payload: ResendSendPayload) => Promise<ResendSendResponse>;
  };
}

let cachedResendClient: { apiKey: string; client: Resend } | null = null;
let resendClientOverride: ResendClientLike | null = null;

/**
 * Allows automated unit tests to inject a mocked Resend client without network calls.
 */
export function setResendClientForTesting(client: ResendClientLike | null): void {
  resendClientOverride = client;
}

export function resetResendClient(): void {
  cachedResendClient = null;
  resendClientOverride = null;
}

export function isValidEmailAddress(value?: string | null): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254 || /[\r\n]/.test(trimmed)) return false;
  return EMAIL_ADDRESS_PATTERN.test(trimmed);
}

export function isResendConfigured(): boolean {
  return Boolean(resendClientOverride || process.env.RESEND_API_KEY?.trim());
}

export function getConfiguredSenderAddress(): { from: string; isExplicit: boolean } {
  const configured = process.env.EMAIL_FROM?.trim();
  if (configured && !/[\r\n]/.test(configured)) {
    return { from: configured, isExplicit: true };
  }
  return { from: DEFAULT_EMAIL_FROM, isExplicit: false };
}

/**
 * Returns the validated administrator notification email from NOTIFICATION_EMAIL.
 * Never falls back to ADMIN_EMAIL (which is reserved exclusively for admin auth).
 */
export function getNotificationEmailRecipient(): string | null {
  const configured = process.env.NOTIFICATION_EMAIL?.trim();
  if (!configured || !isValidEmailAddress(configured)) {
    return null;
  }
  return configured;
}

/**
 * Lazily initializes and returns the reusable Resend SDK client.
 */
export function getResendClient(): ResendClientLike | null {
  if (resendClientOverride) return resendClientOverride;

  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) return null;

  if (cachedResendClient && cachedResendClient.apiKey === apiKey) {
    return cachedResendClient.client;
  }

  const client = new Resend(apiKey);
  cachedResendClient = { apiKey, client };
  return client;
}

function getAppBaseUrl(): string {
  return (
    process.env.APP_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.NEXTAUTH_URL ||
    'https://zivoai.in'
  ).replace(/\/$/, '');
}

function getEmailBrandLogoUrl(): string {
  return `${getAppBaseUrl()}${BRAND_ASSETS.horizontalDark}`;
}

function sanitizeProviderError(message: string): string {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  let safe = message.replace(/re_[A-Za-z0-9_]{8,}/g, '[REDACTED_RESEND_KEY]');
  if (apiKey) {
    safe = safe.split(apiKey).join('[REDACTED_RESEND_KEY]');
  }
  return safe.slice(0, 500);
}

function renderBrandedEmailShell(subtitle: string, bodyHtml: string): string {
  const logoSrc = getEmailBrandLogoUrl();
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
    </head>
    <body style="margin:0; padding:24px; background-color:#F9FAFB; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; color:#0A0A0A;">
      <div style="max-width:600px; margin:0 auto; background:#FFFFFF; border-radius:14px; border:1px solid #E5E7EB; overflow:hidden;">
        <div style="background:#0A0A0A; padding:24px; text-align:center; color:#FFFFFF;">
          <img src="${logoSrc}" alt="Zivo AI" style="height:36px; width:auto; display:inline-block; object-fit:contain;" />
          <p style="margin:8px 0 0 0; color:#9CA3AF; font-size:12px; letter-spacing:0.04em;">${escapeHtml(subtitle)}</p>
        </div>
        <div style="height:3px; background:linear-gradient(90deg,#0089CF 0%,#0089CF 25%,#ED1C24 25%,#ED1C24 50%,#FDB913 50%,#FDB913 75%,#008C44 75%,#008C44 100%);"></div>
        <div style="padding:28px 24px;">
          ${bodyHtml}
        </div>
        <div style="padding:18px 24px; text-align:center; font-size:12px; color:#6B7280; border-top:1px solid #F3F4F6; background:#F9FAFB;">
          <p style="margin:0;">Technical Support: notifications@zivoai.in &bull; Zivo AI Technology Marketplace</p>
        </div>
      </div>
    </body>
    </html>
  `;
}

export interface SendOrderEmailParams {
  orderId: string;
  studentName: string;
  email: string;
  projectName: string;
  amount: number;
  downloadUrl?: string;
  receiptUrl: string;
  dashboardUrl?: string;
  assetAvailable?: boolean;
  downloadExpiresAt?: Date | string | null;
  downloadLimit?: number | null;
}

export interface SendLeadEmailParams {
  leadId: string;
  studentName: string;
  email: string;
  projectName?: string | null;
  phone: string;
}

export interface SendProgressNotificationParams {
  leadId: string;
  studentName: string;
  email: string;
  stage: string;
  customerMessage: string;
  estimatedCompletionDate?: string | null;
}

export interface SendTrackingOtpParams {
  lookupId: string;
  email: string;
  otp: string;
  expiresMinutes?: number;
}

export interface SendAdminOrderPaidParams {
  orderId: string;
  studentName: string;
  customerEmail: string;
  phone?: string | null;
  projectName: string;
  amount: number;
  deliveryStatus: string;
  reconciliationStatus?: string | null;
  razorpayPaymentId?: string | null;
}

export interface SendAdminNewEnquiryParams {
  leadId: string;
  studentName: string;
  customerEmail: string;
  phone: string;
  college?: string | null;
  projectName?: string | null;
  domain?: string | null;
  technology?: string | null;
  deadline?: string | null;
  requirements?: string | null;
}

export interface SendAdminDeliveryFailureParams {
  orderId: string;
  studentName: string;
  customerEmail: string;
  projectName: string;
  amount?: number;
  reason: string;
  failureCategory: 'ASSET_MISSING' | 'STOCK_CONFLICT' | 'EMAIL_DELIVERY_FAILED';
}

export interface SendAdminTestEmailParams {
  triggeredBy: string;
  appUrl?: string;
}

export type EmailDispatchStatus = 'SENT' | 'SIMULATED' | 'SKIPPED' | 'FAILED';

export interface EmailDispatchResult {
  ok: boolean;
  status: EmailDispatchStatus;
  messageId?: string;
  rejectedRecipients?: string[];
  error?: string;
}

export function sanitizeEmailSubject(subject: string): string {
  return subject
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 250);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function hasLoggedNotification(orderId: string, type: string): Promise<boolean> {
  try {
    const existing = await prisma.notificationLog.findFirst({
      where: {
        orderId,
        type,
        status: { in: ['SENT', 'SIMULATED'] },
      },
      select: { id: true },
    });
    return Boolean(existing);
  } catch {
    return false;
  }
}

async function dispatchEmail(params: {
  to: string;
  subject: string;
  html: string;
  text: string;
  type: string;
  orderId?: string;
}): Promise<EmailDispatchResult> {
  const recipient = params.to?.trim() || '';
  const safeSubject = sanitizeEmailSubject(params.subject || 'Zivo AI Notification');
  if (!isValidEmailAddress(recipient)) {
    const errMessage = 'Invalid recipient email address.';
    try {
      await prisma.notificationLog.create({
        data: {
          recipientEmail: recipient.slice(0, 254) || 'invalid',
          subject: safeSubject,
          type: params.type,
          status: 'FAILED',
          error: errMessage,
          orderId: params.orderId ?? null,
        },
      });
    } catch {
      // Ignore secondary logging failure
    }
    return { ok: false, status: 'FAILED', error: errMessage };
  }

  const { from } = getConfiguredSenderAddress();

  try {
    const resendClient = getResendClient();

    if (resendClient) {
      const response = await resendClient.emails.send({
        from,
        to: [recipient],
        subject: safeSubject,
        html: params.html,
        text: params.text,
      });

      if (response.error) {
        const errMessage = sanitizeProviderError(
          response.error.message || 'Resend rejected the email request.'
        );
        await prisma.notificationLog.create({
          data: {
            recipientEmail: recipient,
            subject: safeSubject,
            type: params.type,
            status: 'FAILED',
            error: errMessage,
            orderId: params.orderId ?? null,
          },
        });
        return { ok: false, status: 'FAILED', error: errMessage };
      }

      const messageId = response.data?.id || undefined;
      await prisma.notificationLog.create({
        data: {
          recipientEmail: recipient,
          subject: safeSubject,
          type: params.type,
          status: 'SENT',
          providerMessageId: messageId || null,
          orderId: params.orderId ?? null,
        },
      });

      return { ok: true, status: 'SENT', messageId };
    }

    if (process.env.NODE_ENV === 'production') {
      throw new Error('Resend email service is not configured in production (RESEND_API_KEY is missing).');
    }

    // Development/test simulation: NEVER mark as SENT and NEVER set Order.notificationSent = true
    console.log(
      `[Notification Simulated] Resend unconfigured in ${process.env.NODE_ENV || 'dev'}. Logged ${params.type} for ${params.orderId || 'general'}.`
    );
    await prisma.notificationLog.create({
      data: {
        recipientEmail: recipient,
        subject: safeSubject,
        type: params.type,
        status: 'SIMULATED',
        orderId: params.orderId ?? null,
      },
    });

    return { ok: true, status: 'SIMULATED' };
  } catch (error: unknown) {
    const rawMessage = error instanceof Error ? error.message : 'Unknown notification error';
    const errorMessage = sanitizeProviderError(rawMessage);
    console.error(`[Notification Failed:${params.type}]`, errorMessage);
    try {
      await prisma.notificationLog.create({
        data: {
          recipientEmail: recipient,
          subject: safeSubject,
          type: params.type,
          status: 'FAILED',
          error: errorMessage,
          orderId: params.orderId ?? null,
        },
      });
    } catch {
      // Ignore secondary logging failure
    }
    return { ok: false, status: 'FAILED', error: errorMessage };
  }
}

export const ORDER_DOWNLOAD_READY_SUBJECT = 'Your Zivo AI Project Is Ready – Download Now!';

function formatEmailExpiryDate(value?: Date | string | null): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }) + ' IST';
}

export async function dispatchOrderConfirmationEmail(params: SendOrderEmailParams): Promise<EmailDispatchResult> {
  const safeName = escapeHtml(params.studentName);
  const safeProject = escapeHtml(params.projectName);
  const safeOrderId = escapeHtml(params.orderId);
  const dashboardUrl = params.dashboardUrl || params.receiptUrl.replace(/\/orders\/confirmation\/.*/, '/account');
  const subject = params.downloadUrl
    ? ORDER_DOWNLOAD_READY_SUBJECT
    : `Payment Confirmed: ${params.projectName} (#${params.orderId}) - Zivo AI`;

  const assetStatusLabel = params.downloadUrl
    ? 'Payment Confirmed — Ready for Download'
    : params.assetAvailable === false
    ? 'Payment Confirmed — Deliverable Preparation In Progress'
    : 'Payment Confirmed — Order Recorded';

  const formattedExpiry = formatEmailExpiryDate(params.downloadExpiresAt);
  const safeFormattedExpiry = formattedExpiry ? escapeHtml(formattedExpiry) : null;
  const downloadLimit =
    typeof params.downloadLimit === 'number' && params.downloadLimit > 0 ? params.downloadLimit : null;
  const safeDownloadUrl = params.downloadUrl ? escapeHtml(params.downloadUrl) : null;
  const safeDashboardUrl = escapeHtml(dashboardUrl);
  const safeReceiptUrl = escapeHtml(params.receiptUrl);

  const html = renderBrandedEmailShell(
    'Verified Payment & Secure Digital Delivery',
    `
      <h2 style="font-size:20px; margin:0 0 12px 0; color:#0A0A0A;">${
        params.downloadUrl ? 'Your Project Is Ready to Download!' : 'Payment Confirmed'
      }</h2>
      <p style="font-size:14px; line-height:1.65; color:#374151; margin:0 0 16px 0;">
        Hi <strong>${safeName}</strong>, thank you for your order with <strong>Zivo AI</strong>. Your Razorpay payment has been verified on our server.
        ${
          params.downloadUrl
            ? 'Your project package is ready for immediate secure download using the button below.'
            : 'Your order is confirmed and our engineering team has been notified to prepare your deliverable package.'
        }
      </p>

      <div style="background:#F9FAFB; border:1px solid #E5E7EB; border-radius:10px; padding:16px 18px; margin:18px 0; font-size:13px; line-height:1.7;">
        <div><strong>Order ID:</strong> ${safeOrderId}</div>
        <div><strong>Project:</strong> ${safeProject}</div>
        <div><strong>Amount Paid:</strong> INR ${params.amount.toLocaleString('en-IN')}</div>
        <div><strong>Payment Status:</strong> <span style="color:#008C44; font-weight:700;">Verified &amp; Paid</span></div>
        <div><strong>Delivery Status:</strong> <span style="color:#0089CF; font-weight:700;">${assetStatusLabel}</span></div>
        ${safeFormattedExpiry ? `<div><strong>Link Expires:</strong> ${safeFormattedExpiry}</div>` : ''}
        ${downloadLimit ? `<div><strong>Download Allowance:</strong> Up to ${downloadLimit} downloads</div>` : ''}
      </div>

      ${
        safeDownloadUrl
          ? `<div style="text-align:center; margin:26px 0;">
              <a href="${safeDownloadUrl}" style="display:inline-block; background:#ED1C24; color:#FFFFFF; text-decoration:none; padding:14px 30px; border-radius:8px; font-weight:700; font-size:15px; letter-spacing:0.01em;">Download Your Project</a>
            </div>
            <div style="background:#F0F9FF; border:1px solid #BAE6FD; border-radius:10px; padding:14px 16px; font-size:12.5px; color:#0A0A0A; margin:18px 0; line-height:1.6;">
              <strong>Download Instructions:</strong>
              <ol style="margin:8px 0 0 18px; padding:0;">
                <li style="margin-bottom:4px;">Click <strong>Download Your Project</strong> above (no ZIP file is attached to this email).</li>
                <li style="margin-bottom:4px;">Our server validates your secure download token and immediately redirects your browser to a temporary <strong>1-hour</strong> private download link.</li>
                <li>Extract the downloaded archive and follow the included setup documentation to run your project.</li>
              </ol>
              <p style="margin:10px 0 0 0; color:#374151;">
                <strong>Expiry &amp; Access Policy:</strong> This secure download link remains valid for <strong>7 days</strong>${
                  safeFormattedExpiry ? ` (until <strong>${safeFormattedExpiry}</strong>)` : ''
                }${
                  downloadLimit ? ` with up to <strong>${downloadLimit}</strong> download attempts` : ''
                }. If your link expires, sign in anytime to your <a href="${safeDashboardUrl}" style="color:#0089CF; font-weight:600;">Customer Dashboard</a> to renew access.
              </p>
            </div>`
          : `<div style="text-align:center; margin:24px 0;">
              <a href="${safeDashboardUrl}" style="display:inline-block; background:#ED1C24; color:#FFFFFF; text-decoration:none; padding:13px 26px; border-radius:8px; font-weight:700; font-size:14px;">Open Customer Dashboard</a>
            </div>`
      }

      <p style="font-size:13px; color:#4B5563; line-height:1.6; margin:20px 0 0 0;">
        <strong>Order Receipt:</strong> <a href="${safeReceiptUrl}" style="color:#0089CF; font-weight:600;">View Order Confirmation</a><br />
        <strong>Customer Dashboard:</strong> <a href="${safeDashboardUrl}" style="color:#0089CF; font-weight:600;">${safeDashboardUrl}</a><br />
        <strong>Need Help?</strong> Reply to <a href="mailto:notifications@zivoai.in" style="color:#0089CF; font-weight:600;">notifications@zivoai.in</a> with your Order ID (<strong>${safeOrderId}</strong>) for guided setup support.
      </p>
    `
  );

  const text = [
    params.downloadUrl
      ? `Zivo AI — Your Project Is Ready to Download! (#${params.orderId})`
      : `Zivo AI — Payment Confirmed (#${params.orderId})`,
    `Hi ${params.studentName},`,
    `Your Razorpay payment of INR ${params.amount.toLocaleString('en-IN')} for "${params.projectName}" has been verified.`,
    `Order ID: ${params.orderId}`,
    `Status: ${assetStatusLabel}`,
    params.downloadUrl
      ? `Download Your Project (secure tokenized endpoint; generates a temporary 1-hour cloud download URL per click): ${params.downloadUrl}`
      : `Your deliverable is being prepared. You can track status in your dashboard: ${dashboardUrl}`,
    params.downloadUrl
      ? `Download Instructions: Open the link above in your browser to start downloading your project archive. ${
          formattedExpiry ? `Link expires on ${formattedExpiry}. ` : 'Link is valid for 7 days. '
        }${downloadLimit ? `Allowance: up to ${downloadLimit} downloads. ` : ''}If expired, sign in to your Customer Dashboard to renew access.`
      : '',
    `Order Receipt: ${params.receiptUrl}`,
    `Customer Dashboard: ${dashboardUrl}`,
    `Support: notifications@zivoai.in (include Order ID ${params.orderId})`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const result = await dispatchEmail({
    to: params.email,
    subject,
    html,
    text,
    type: 'ORDER_CONFIRMATION',
    orderId: params.orderId,
  });

  // ZAI-024: ONLY set notificationSent = true when an email was genuinely SENT via Resend!
  if (result.status === 'SENT') {
    await prisma.order
      .update({
        where: { orderId: params.orderId },
        data: { notificationSent: true },
      })
      .catch(() => {});
  }

  return result;
}

export async function sendOrderConfirmationNotification(params: SendOrderEmailParams): Promise<boolean> {
  const result = await dispatchOrderConfirmationEmail(params);
  return result.ok;
}

export async function sendLeadConfirmationNotification(params: SendLeadEmailParams): Promise<EmailDispatchResult> {
  const subject = `Custom Project Request Received (#${params.leadId}) - Zivo AI`;
  const safeName = escapeHtml(params.studentName);
  const safeLeadId = escapeHtml(params.leadId);
  const safeProject = escapeHtml(params.projectName || 'Custom Software Architecture');

  const html = renderBrandedEmailShell(
    'Custom Engineering & Scoping Desk',
    `
      <h2 style="color:#0A0A0A; margin-top:0; font-size:18px;">Custom Project Request Received</h2>
      <p style="font-size:14px; color:#4B5563;">Hi <strong>${safeName}</strong>,</p>
      <p style="font-size:14px; color:#4B5563;">We have received your custom project enquiry <strong>#${safeLeadId}</strong> (${safeProject}).</p>
      <div style="background:#F9FAFB; border:1px solid #E5E7EB; padding:14px 16px; border-radius:10px; margin:16px 0; font-size:13px; color:#374151; line-height:1.6;">
        <strong>What happens next:</strong><br/>
        Our engineering team reviews custom enquiries within <strong>1 business day</strong> and will reach out via phone/WhatsApp (${escapeHtml(params.phone)}) or email. You can view your 8-stage project milestone timeline anytime in your Zivo AI Customer Dashboard.
      </div>
    `
  );

  const text = `Hi ${params.studentName}, we received your custom project request #${params.leadId} (${params.projectName || 'Custom Architecture'}). Our team reviews enquiries within 1 business day. Track progress in your Zivo AI Customer Dashboard.`;

  return dispatchEmail({
    to: params.email,
    subject,
    html,
    text,
    type: 'LEAD_RECEIVED',
  });
}

export async function sendCustomProjectProgressNotification(
  params: SendProgressNotificationParams
): Promise<EmailDispatchResult> {
  const subject = `Progress Update: ${params.stage} for Project Ref #${params.leadId} - Zivo AI`;
  const safeName = escapeHtml(params.studentName);
  const safeLeadId = escapeHtml(params.leadId);
  const safeStage = escapeHtml(params.stage);
  const safeMessage = escapeHtml(params.customerMessage);
  const safeEta = params.estimatedCompletionDate ? escapeHtml(params.estimatedCompletionDate) : null;

  const html = renderBrandedEmailShell(
    '8-Stage Milestone Progress Update',
    `
      <h2 style="color:#0A0A0A; margin-top:0; font-size:18px;">Milestone Progress Update</h2>
      <p style="font-size:14px; color:#4B5563;">Hi <strong>${safeName}</strong>,</p>
      <p style="font-size:14px; color:#4B5563;">Your custom project <strong>#${safeLeadId}</strong> has moved to stage: <strong style="color:#0089CF;">${safeStage}</strong>.</p>
      <div style="background:#F9FAFB; border:1px solid #E5E7EB; padding:15px; border-radius:10px; margin:16px 0;">
        <p style="margin:0; font-size:14px; color:#0A0A0A;">${safeMessage}</p>
      </div>
      ${safeEta ? `<p style="font-size:13px; color:#374151;"><strong>Estimated Completion Date:</strong> ${safeEta}</p>` : ''}
      <p style="font-size:13px; color:#4B5563;">Sign in to your Customer Dashboard anytime to view your full 8-stage milestone timeline.</p>
    `
  );

  const text = `Hi ${params.studentName}, your custom project #${params.leadId} is now in stage "${params.stage}". Update: ${params.customerMessage}${params.estimatedCompletionDate ? ` Estimated completion: ${params.estimatedCompletionDate}.` : ''}`;

  return dispatchEmail({
    to: params.email,
    subject,
    html,
    text,
    type: 'STAGE_UPDATE',
  });
}

export async function sendTrackingOtpNotification(params: SendTrackingOtpParams): Promise<EmailDispatchResult> {
  const ttl = params.expiresMinutes ?? 10;
  const subject = `Your Zivo AI Verification Code (${params.otp}) for #${params.lookupId}`;
  const html = renderBrandedEmailShell(
    'One-Time Order Verification Code',
    `
      <h2 style="color:#0A0A0A; margin-top:0; font-size:18px;">Verify Your Email to Access Order Details</h2>
      <p style="font-size:14px; color:#4B5563;">Use this one-time verification code to access reference <strong>#${escapeHtml(params.lookupId)}</strong>:</p>
      <div style="font-size:28px; font-weight:800; letter-spacing:6px; background:#F0F9FF; color:#0073B0; border:1px solid #BAE6FD; padding:16px; border-radius:10px; text-align:center; margin:18px 0;">
        ${escapeHtml(params.otp)}
      </div>
      <p style="font-size:13px; color:#4B5563;">This code expires in ${ttl} minutes and can be used once. If you did not request this, you can safely ignore this email.</p>
    `
  );
  const text = `Your Zivo AI verification code for #${params.lookupId} is ${params.otp}. It expires in ${ttl} minutes.`;

  return dispatchEmail({
    to: params.email,
    subject,
    html,
    text,
    type: 'TRACKING_OTP',
    orderId: params.lookupId.startsWith('ORD-') ? params.lookupId : undefined,
  });
}

/**
 * Sends an administrator alert to NOTIFICATION_EMAIL after a verified Razorpay payment succeeds.
 * Deduplicated per orderId to prevent duplicate admin alerts on payment retries or webhook replays.
 */
export async function sendAdminOrderPaidNotification(
  params: SendAdminOrderPaidParams
): Promise<EmailDispatchResult> {
  const recipient = getNotificationEmailRecipient();
  if (!recipient) {
    return { ok: false, status: 'SKIPPED', error: 'NOTIFICATION_EMAIL is not configured.' };
  }

  if (await hasLoggedNotification(params.orderId, 'ADMIN_ORDER_PAID')) {
    return { ok: true, status: 'SKIPPED' };
  }

  const adminOrdersUrl = `${getAppBaseUrl()}/admin/orders`;
  const subject = `[Admin Alert] New Paid Order #${params.orderId} — INR ${params.amount.toLocaleString('en-IN')}`;
  const html = renderBrandedEmailShell(
    'Administrator Order Alert',
    `
      <h2 style="font-size:18px; margin-top:0; color:#0A0A0A;">New Verified Order Received</h2>
      <p style="font-size:14px; line-height:1.6; color:#4B5563;">
        A Razorpay payment has been verified on the server and fulfilled.
      </p>
      <div style="background:#F9FAFB; border:1px solid #E5E7EB; border-radius:10px; padding:16px; margin:18px 0; font-size:13px; line-height:1.7;">
        <div><strong>Order ID:</strong> ${escapeHtml(params.orderId)}</div>
        <div><strong>Project:</strong> ${escapeHtml(params.projectName)}</div>
        <div><strong>Amount Paid:</strong> INR ${params.amount.toLocaleString('en-IN')}</div>
        <div><strong>Customer:</strong> ${escapeHtml(params.studentName)} (${escapeHtml(params.customerEmail)})</div>
        ${params.phone ? `<div><strong>Phone:</strong> ${escapeHtml(params.phone)}</div>` : ''}
        <div><strong>Delivery Status:</strong> ${escapeHtml(params.deliveryStatus)}</div>
        ${
          params.reconciliationStatus && params.reconciliationStatus !== 'NONE'
            ? `<div><strong>Reconciliation:</strong> <span style="color:#ED1C24; font-weight:700;">${escapeHtml(params.reconciliationStatus)}</span></div>`
            : ''
        }
        ${params.razorpayPaymentId ? `<div><strong>Razorpay Payment ID:</strong> ${escapeHtml(params.razorpayPaymentId)}</div>` : ''}
      </div>
      <div style="text-align:center; margin:20px 0;">
        <a href="${adminOrdersUrl}" style="display:inline-block; background:#0A0A0A; color:#FFFFFF; text-decoration:none; padding:12px 24px; border-radius:8px; font-weight:700; font-size:13px;">View in Admin Orders</a>
      </div>
    `
  );

  const text = [
    `[Zivo AI Admin Alert] New Verified Paid Order #${params.orderId}`,
    `Project: ${params.projectName}`,
    `Amount: INR ${params.amount}`,
    `Customer: ${params.studentName} (${params.customerEmail})`,
    `Delivery Status: ${params.deliveryStatus}`,
    `Admin Panel: ${adminOrdersUrl}`,
  ].join('\n');

  return dispatchEmail({
    to: recipient,
    subject,
    html,
    text,
    type: 'ADMIN_ORDER_PAID',
    orderId: params.orderId,
  });
}

/**
 * Sends an administrator alert to NOTIFICATION_EMAIL when a new custom project enquiry is submitted.
 */
export async function sendAdminNewEnquiryNotification(
  params: SendAdminNewEnquiryParams
): Promise<EmailDispatchResult> {
  const recipient = getNotificationEmailRecipient();
  if (!recipient) {
    return { ok: false, status: 'SKIPPED', error: 'NOTIFICATION_EMAIL is not configured.' };
  }

  const adminEnquiriesUrl = `${getAppBaseUrl()}/admin/enquiries`;
  const subject = `[Admin Alert] New Custom Project Enquiry #${params.leadId} — ${params.studentName}`;
  const html = renderBrandedEmailShell(
    'Administrator Enquiry Alert',
    `
      <h2 style="font-size:18px; margin-top:0; color:#0A0A0A;">New Custom Project Enquiry</h2>
      <div style="background:#F9FAFB; border:1px solid #E5E7EB; border-radius:10px; padding:16px; margin:18px 0; font-size:13px; line-height:1.7;">
        <div><strong>Lead ID:</strong> ${escapeHtml(params.leadId)}</div>
        <div><strong>Customer:</strong> ${escapeHtml(params.studentName)} (${escapeHtml(params.customerEmail)})</div>
        <div><strong>Phone:</strong> ${escapeHtml(params.phone)}</div>
        ${params.college ? `<div><strong>Organization / College:</strong> ${escapeHtml(params.college)}</div>` : ''}
        ${params.projectName ? `<div><strong>Project:</strong> ${escapeHtml(params.projectName)}</div>` : ''}
        ${params.domain ? `<div><strong>Domain:</strong> ${escapeHtml(params.domain)}</div>` : ''}
        ${params.technology ? `<div><strong>Technology:</strong> ${escapeHtml(params.technology)}</div>` : ''}
        ${params.deadline ? `<div><strong>Target Deadline:</strong> ${escapeHtml(params.deadline)}</div>` : ''}
      </div>
      ${
        params.requirements
          ? `<div style="background:#FFFFFF; border:1px solid #E5E7EB; border-radius:10px; padding:14px; font-size:13px; color:#374151; line-height:1.6;">
              <strong>Requirements Summary:</strong><br/>
              ${escapeHtml(params.requirements.slice(0, 1000))}
            </div>`
          : ''
      }
      <div style="text-align:center; margin:20px 0;">
        <a href="${adminEnquiriesUrl}" style="display:inline-block; background:#0A0A0A; color:#FFFFFF; text-decoration:none; padding:12px 24px; border-radius:8px; font-weight:700; font-size:13px;">Review in Admin Enquiries</a>
      </div>
    `
  );

  const text = [
    `[Zivo AI Admin Alert] New Custom Project Enquiry #${params.leadId}`,
    `Customer: ${params.studentName} (${params.customerEmail})`,
    `Phone: ${params.phone}`,
    params.projectName ? `Project: ${params.projectName}` : '',
    params.domain ? `Domain: ${params.domain}` : '',
    params.requirements ? `Requirements: ${params.requirements.slice(0, 500)}` : '',
    `Admin Panel: ${adminEnquiriesUrl}`,
  ]
    .filter(Boolean)
    .join('\n');

  return dispatchEmail({
    to: recipient,
    subject,
    html,
    text,
    type: 'ADMIN_NEW_ENQUIRY',
  });
}

/**
 * Sends an administrator alert to NOTIFICATION_EMAIL when a paid order faces a delivery or reconciliation failure.
 * Deduplicated per orderId + failure category so retry loops never spam administrators.
 */
export async function sendAdminDeliveryFailureNotification(
  params: SendAdminDeliveryFailureParams
): Promise<EmailDispatchResult> {
  const recipient = getNotificationEmailRecipient();
  if (!recipient) {
    return { ok: false, status: 'SKIPPED', error: 'NOTIFICATION_EMAIL is not configured.' };
  }

  const logType = `ADMIN_DELIVERY_FAILURE_${params.failureCategory}`;
  if (await hasLoggedNotification(params.orderId, logType)) {
    return { ok: true, status: 'SKIPPED' };
  }

  const adminOrdersUrl = `${getAppBaseUrl()}/admin/orders`;
  const subject = `[Action Required] Delivery Failure (${params.failureCategory}) for Order #${params.orderId}`;
  const html = renderBrandedEmailShell(
    'Administrator Delivery Incident Alert',
    `
      <h2 style="font-size:18px; margin-top:0; color:#ED1C24;">Delivery Attention Required</h2>
      <p style="font-size:14px; line-height:1.6; color:#4B5563;">
        An operational delivery issue was detected for a verified order and requires administrator review.
      </p>
      <div style="background:#FEF2F2; border:1px solid #FECACA; border-radius:10px; padding:16px; margin:18px 0; font-size:13px; line-height:1.7;">
        <div><strong>Order ID:</strong> ${escapeHtml(params.orderId)}</div>
        <div><strong>Issue Category:</strong> ${escapeHtml(params.failureCategory)}</div>
        <div><strong>Project:</strong> ${escapeHtml(params.projectName)}</div>
        ${typeof params.amount === 'number' ? `<div><strong>Amount:</strong> INR ${params.amount.toLocaleString('en-IN')}</div>` : ''}
        <div><strong>Customer:</strong> ${escapeHtml(params.studentName)} (${escapeHtml(params.customerEmail)})</div>
        <div><strong>Details:</strong> ${escapeHtml(params.reason)}</div>
      </div>
      <div style="text-align:center; margin:20px 0;">
        <a href="${adminOrdersUrl}" style="display:inline-block; background:#ED1C24; color:#FFFFFF; text-decoration:none; padding:12px 24px; border-radius:8px; font-weight:700; font-size:13px;">Resolve in Admin Orders</a>
      </div>
    `
  );

  const text = [
    `[Zivo AI Action Required] Delivery Failure (${params.failureCategory})`,
    `Order ID: ${params.orderId}`,
    `Project: ${params.projectName}`,
    `Customer: ${params.studentName} (${params.customerEmail})`,
    `Details: ${params.reason}`,
    `Admin Panel: ${adminOrdersUrl}`,
  ].join('\n');

  return dispatchEmail({
    to: recipient,
    subject,
    html,
    text,
    type: logType,
    orderId: params.orderId,
  });
}

/**
 * Sends a diagnostic test email exclusively to process.env.NOTIFICATION_EMAIL.
 */
export async function sendAdminTestEmailNotification(
  params: SendAdminTestEmailParams
): Promise<EmailDispatchResult> {
  const recipient = getNotificationEmailRecipient();
  if (!recipient) {
    return {
      ok: false,
      status: 'FAILED',
      error: 'NOTIFICATION_EMAIL is not configured or is not a valid email address.',
    };
  }

  const timestamp = new Date().toISOString();
  const { from } = getConfiguredSenderAddress();
  const appUrl = (params.appUrl || getAppBaseUrl()).replace(/\/$/, '');
  const subject = `Zivo AI Resend Email Configuration Test (${timestamp})`;

  const html = renderBrandedEmailShell(
    'Resend Diagnostic Test Email',
    `
      <h2 style="font-size:18px; margin-top:0; color:#008C44;">Resend Email Integration Verified</h2>
      <p style="font-size:14px; line-height:1.6; color:#4B5563;">
        This is a safe administrator diagnostic email confirming that Zivo AI can dispatch transactional notifications via Resend.
      </p>
      <div style="background:#F9FAFB; border:1px solid #E5E7EB; border-radius:10px; padding:16px; margin:18px 0; font-size:13px; line-height:1.7;">
        <div><strong>Sender:</strong> ${escapeHtml(from)}</div>
        <div><strong>Recipient (NOTIFICATION_EMAIL):</strong> ${escapeHtml(recipient)}</div>
        <div><strong>Triggered By:</strong> ${escapeHtml(params.triggeredBy)}</div>
        <div><strong>Application URL:</strong> ${escapeHtml(appUrl)}</div>
        <div><strong>Timestamp (UTC):</strong> ${escapeHtml(timestamp)}</div>
      </div>
    `
  );

  const text = [
    'Zivo AI — Resend Email Integration Diagnostic Test',
    `Sender: ${from}`,
    `Recipient: ${recipient}`,
    `Triggered By: ${params.triggeredBy}`,
    `App URL: ${appUrl}`,
    `Timestamp (UTC): ${timestamp}`,
  ].join('\n');

  return dispatchEmail({
    to: recipient,
    subject,
    html,
    text,
    type: 'ADMIN_EMAIL_TEST',
  });
}
