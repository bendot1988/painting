import { Resend } from 'resend';
import { buildGenericFormEmailHtml, buildQuoteEmailHtml, escapeHtml } from './quote-email-template.mjs';
import { forwardToLeadInbox } from './lead-inbox.mjs';
import { assessSpam } from './spam-guard.mjs';
import {
  BACKUP_NOTICE,
  markLeadEmail,
  notifyPhone,
  saveLeadBackup,
  submitNetlifyForm,
} from '../../../src/utils/lead-backup.ts';

/**
 * @param {Record<string, string>} data
 * @param {{ ip?: string }} [meta]
 * @returns {Promise<{ ok: true, spam?: boolean, netlifyForm?: { name: string, fields: Record<string, unknown> } } | { ok: false, status: number, message: string }>}
 */
export async function sendQuoteEmail(data, meta = {}) {
  const formName = (data['form-name'] || 'quote').trim();
  const spamCheck = assessSpam(data);

  if (spamCheck.spam) {
    // Too fast: real rejection, no email. Honeypot: silent success, no email.
    // Other filters keep a review copy (not the normal quote) so a real lead is not lost.
    if (spamCheck.action === 'reject') {
      return { ok: false, status: 400, message: 'Please wait a moment and try again' };
    }
    if (spamCheck.action !== 'silent') {
      await notifySpamBlocked(data, formName, spamCheck.reason, meta.ip).catch((err) => {
        console.error('Spam notify failed:', err);
      });
    }
    return { ok: true, spam: true };
  }

  if (data.consent !== 'yes') {
    return { ok: false, status: 422, message: 'Consent required' };
  }

  const backup = await saveLeadBackup(formName, data);
  const leadInboxOk = await forwardToLeadInbox(data, formName);

  const isNamedForm = NAMED_FORM_TITLES[formName] !== undefined;
  const subject = isNamedForm
    ? `${NAMED_FORM_TITLES[formName]} — ${data.name?.trim() || 'A.S Painting website'}`
    : `Quote request — ${data.name || 'A.S Painting website'}`;

  let email;
  try {
    email = isNamedForm ? await sendNamedFormEmail(data, formName, subject) : await sendQuoteFormEmail(data, subject);
  } catch (err) {
    console.error('Resend threw:', err);
    email = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  let netlifyFormsOk = false;
  let netlifyForm;
  if (!email.ok) {
    netlifyForm = {
      name: isNamedForm ? formName : 'quote',
      fields: {
        subject: `Backup email: ${subject}`,
        notice: BACKUP_NOTICE,
        email_error: email.error,
        ...backupFormFields(data, isNamedForm),
      },
    };
    netlifyFormsOk = await submitNetlifyForm(netlifyForm.name, netlifyForm.fields);
  }

  await Promise.all([
    markLeadEmail(backup, email.ok ? 'sent' : 'failed', email.ok ? undefined : email.error),
    notifyPhone(formName, email.ok),
  ]);

  if (email.ok || netlifyFormsOk || leadInboxOk || backup) {
    // Netlify marks submissions from the function's data-centre IP as spam (no email),
    // so the browser re-posts the backup from the visitor's own connection.
    return netlifyForm ? { ok: true, netlifyForm } : { ok: true };
  }
  return { ok: false, status: 502, message: 'Failed to send enquiry' };
}

const NAMED_FORM_TITLES = {
  'survey-request': 'Site survey request',
  'contract-enquiry': 'Maintenance contract enquiry',
  'maintenance-enquiry': 'Maintenance plan enquiry',
  'maintenance-quick': 'Quick maintenance request',
};

/**
 * Fields declared for each form in public/netlify-forms.html.
 * @param {Record<string, string>} data
 * @param {boolean} isNamedForm
 */
function backupFormFields(data, isNamedForm) {
  if (!isNamedForm) {
    return {
      name: data.name,
      phone: data.phone,
      email: data.email,
      job_type: jobTypeLabel(data),
      message: data.message,
    };
  }
  return {
    name: data.name,
    company: data.company,
    email: data.email,
    phone: data.phone,
    property_type: data.property_type,
    properties_count: data.properties_count ?? data.units,
    preferred_plan: data.preferred_plan,
    message: data.message ?? data.situation,
  };
}

/** @param {Record<string, string>} data */
function jobTypeLabel(data) {
  const jobTypes = [];
  if (data.job_commercial === 'yes') jobTypes.push('Commercial');
  if (data.job_domestic === 'yes') jobTypes.push('Domestic');
  if (data.job_not_sure === 'yes') jobTypes.push('Not sure yet');
  return jobTypes.length ? jobTypes.join(', ') : 'Not specified';
}

/**
 * @param {Record<string, string>} data
 * @param {string} subject
 * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
 */
async function sendQuoteFormEmail(data, subject) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM;
  const to = process.env.RESEND_TO;
  if (!apiKey || !from || !to) {
    console.error('Missing RESEND_API_KEY, RESEND_FROM, or RESEND_TO');
    return { ok: false, error: 'Email not configured' };
  }

  const jobLabel = jobTypeLabel(data);

  const name = escapeHtml(data.name ?? '');
  const phone = escapeHtml(data.phone ?? '');
  const email = escapeHtml(data.email ?? '');
  const messageHtml = escapeHtml(data.message ?? '').replace(/\n/g, '<br />');

  const bcc = process.env.RESEND_BCC?.trim();
  const resend = new Resend(apiKey);

  const { error } = await resend.emails.send({
    from,
    to: [to],
    ...(bcc ? { bcc: [bcc] } : {}),
    replyTo: data.email || undefined,
    subject,
    html: buildQuoteEmailHtml({ name, phone, email, jobLabel: escapeHtml(jobLabel), messageHtml }),
  });

  if (error) {
    console.error('Resend error:', error);
    return { ok: false, error: error.message || 'Failed to send email' };
  }

  return { ok: true };
}

/**
 * Quiet copy of blocked spam so nothing is lost if a real lead was filtered.
 * Goes to RESEND_BCC (or SPAM_NOTIFY_TO), not the main quotes inbox.
 * @param {Record<string, string>} data
 * @param {string} formName
 * @param {string} [reason]
 * @param {string} [ip]
 */
async function notifySpamBlocked(data, formName, reason, ip) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM;
  const notifyTo =
    process.env.SPAM_NOTIFY_TO?.trim() ||
    process.env.RESEND_BCC?.trim() ||
    process.env.RESEND_TO?.trim();

  if (!apiKey || !from || !notifyTo) return;

  const skipKeys = new Set(['form-name', 'bot-field', 'website', 'form_loaded_at', 'consent']);
  const rows = Object.entries(data)
    .filter(([key, value]) => !skipKeys.has(key) && String(value).trim())
    .map(([key, value]) => ({
      label: key.replace(/_/g, ' '),
      value: escapeHtml(String(value).slice(0, 2000)),
    }));

  if (reason) rows.unshift({ label: 'Blocked reason', value: escapeHtml(reason) });
  if (ip) rows.push({ label: 'IP', value: escapeHtml(ip) });

  const resend = new Resend(apiKey);
  const subjectName = data.name?.trim() || data.email?.trim() || 'unknown';

  await resend.emails.send({
    from,
    to: [notifyTo],
    subject: `[Spam blocked] ${formName} — ${subjectName}`,
    html: buildGenericFormEmailHtml({
      title: 'Spam blocked (review if this looks real)',
      intro:
        'This submission was blocked by the website spam filter and was not sent as a normal quote email. If it looks genuine, get in touch with the person below.',
      rows,
    }),
  });
}

/**
 * @param {Record<string, string>} data
 * @param {string} formName
 * @param {string} subject
 * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
 */
async function sendNamedFormEmail(data, formName, subject) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM;
  const to = process.env.RESEND_TO;
  if (!apiKey || !from || !to) {
    console.error('Missing RESEND_API_KEY, RESEND_FROM, or RESEND_TO');
    return { ok: false, error: 'Email not configured' };
  }

  const fieldLabels = {
    name: 'Name',
    company: 'Company name',
    property_type: 'Property type',
    units: 'Number of properties / sites',
    properties_count: 'Number of properties / sites',
    phone: 'Phone number',
    email: 'Email',
    situation: 'Message / details',
    message: 'Message / details',
    preferred_plan: 'Preferred package',
  };

  const skipKeys = new Set(['form-name', 'bot-field', 'website', 'form_loaded_at', 'consent']);
  const rows = Object.entries(data)
    .filter(([key, value]) => !skipKeys.has(key) && !key.startsWith('lv_') && String(value).trim())
    .map(([key, value]) => ({
      label: fieldLabels[key] || key.replace(/_/g, ' '),
      value: escapeHtml(String(value)),
    }));

  const replyTo = data.email?.trim() || undefined;
  const bcc = process.env.RESEND_BCC?.trim();
  const resend = new Resend(apiKey);

  const { error } = await resend.emails.send({
    from,
    to: [to],
    ...(bcc ? { bcc: [bcc] } : {}),
    replyTo,
    subject,
    html: buildGenericFormEmailHtml({
      title: NAMED_FORM_TITLES[formName] || 'Website enquiry',
      intro: `Submitted via the maintenance plans page on as-painting.co.uk`,
      rows,
    }),
  });

  if (error) {
    console.error('Resend error:', error);
    return { ok: false, error: error.message || 'Failed to send email' };
  }

  if (replyTo) {
    await sendCustomerConfirmation({
      resend,
      from,
      to: replyTo,
      name: data.name?.trim() || 'there',
      formName,
    }).catch((err) => {
      console.error('Customer confirmation email failed:', err);
    });
  }

  return { ok: true };
}

/**
 * @param {{ resend: Resend, from: string, to: string, name: string, formName: string }} args
 */
async function sendCustomerConfirmation({ resend, from, to, name, formName }) {
  const greetingName = escapeHtml(name);
  const subject =
    formName === 'maintenance-quick' || formName === 'maintenance-enquiry' || formName === 'survey-request'
      ? "Thanks — we've got your maintenance request"
      : "Thanks — we've got your enquiry";

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 32px 24px; color: #0E0E10;">
      <h1 style="margin: 0 0 12px; font-size: 24px; color: #0E0E10;">Thanks, ${greetingName}!</h1>
      <p style="margin: 0 0 16px; font-size: 16px; line-height: 1.55; color: #555;">
        We've received your request and a member of the A.S Painting Contractors team will be in touch
        within one working day to arrange a site survey or answer any questions about our
        maintenance plans.
      </p>
      <div style="background: #FFF8DC; border-left: 4px solid #FFD60A; padding: 16px 20px; border-radius: 8px; margin: 20px 0;">
        <strong style="color: #0E0E10;">What happens next?</strong>
        <ol style="margin: 8px 0 0; padding-left: 18px; color: #555; line-height: 1.6;">
          <li>We'll review your details and call or email you back.</li>
          <li>We'll arrange a site survey if needed.</li>
          <li>You'll receive a tailored maintenance agreement to review.</li>
        </ol>
      </div>
      <p style="margin: 20px 0 8px; font-size: 14.5px; color: #555;">
        Need to speak sooner? Call us on
        <a href="tel:01162914746" style="color: #D4262C; font-weight: 600; text-decoration: none;">0116 291 4746</a>
        or
        <a href="tel:07394758177" style="color: #D4262C; font-weight: 600; text-decoration: none;">07394 758 177</a>.
      </p>
      <p style="margin: 24px 0 4px; font-size: 14.5px; color: #555;">Warm regards,</p>
      <p style="margin: 0; font-weight: 700; color: #0E0E10;">A.S Painting Contractors Group Limited</p>
      <p style="margin: 16px 0 0; font-size: 12px; color: #999;">
        24 Naver Road, Leicester, LE19 4DG · Company Registration No. 15292374 · VAT 512 6050 35
      </p>
    </div>
  `;

  await resend.emails.send({
    from,
    to: [to],
    subject,
    html,
  });
}
