const { sendMail } = require('../../src/utils/mailer');
const { getEmailBranding } = require('../../src/utils/emailBranding');
const { getAdminRecipient } = require('../../src/services/email/transactionalEmailService');
const { escapeHtml } = require('../../src/utils/orderStatusEmailDynamicHtml');

const clean = (v) => String(v == null ? '' : v).trim();
const oneLine = (v) => clean(v).replace(/\s+/g, ' ');

function adminMessagesUrl() {
    const base = clean(process.env.ADMINPANEL_URL).replace(/\/+$/, '');
    return /^https?:\/\//i.test(base) ? `${base}/admin/order-messages` : '';
}

/**
 * Admin alert for a message sent from the customer account area.
 * @param {{ user: object, message?: string, attachmentCount?: number, orderNumber?: string, isReturn?: boolean }} data
 * @param {{ primaryHex?: string }} branding
 */
function buildAdminMessageEmail({ user, message, attachmentCount = 0, orderNumber, isReturn = false }, branding = {}) {
    const email = clean(user?.email);
    const phone = clean(user?.phoneNumber);
    const name = oneLine(`${clean(user?.firstname)} ${clean(user?.lastname)}`) || email || phone || 'a customer';
    const number = oneLine(orderNumber);
    const about = isReturn
        ? `Return${number ? ` for order ${number}` : ''}`
        : number ? `Order ${number}` : 'General enquiry';
    const accent = /^#[0-9a-f]{6}$/i.test(clean(branding.primaryHex)) ? branding.primaryHex : '#16a34a';
    const url = adminMessagesUrl();

    const rows = [
        ['From', name],
        ['Email', email],
        ['Phone', phone],
        ['About', about],
        ['Attachments', attachmentCount ? `${attachmentCount} file${attachmentCount === 1 ? '' : 's'}` : ''],
    ]
        .filter(([, v]) => v)
        .map(([k, v]) => `<tr><td style="padding:6px 0;color:#6b7280;width:110px;vertical-align:top;">${k}</td><td style="padding:6px 0;color:#111827;">${escapeHtml(v)}</td></tr>`)
        .join('');

    const text = clean(message);
    const messageBlock = text
        ? `<div style="margin:20px 0 0;padding:16px;background:#f8f9fa;border-left:4px solid ${accent};border-radius:4px;color:#111827;line-height:1.6;word-break:break-word;">${escapeHtml(text).replace(/\r?\n/g, '<br>')}</div>`
        : '';
    const action = url
        ? `<p style="margin:24px 0 0;"><a href="${escapeHtml(url)}" style="display:inline-block;background:${accent};color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:6px;font-weight:bold;">Open messages</a></p>`
        : '';

    return {
        subject: `New customer message from ${name}${number ? ` (order ${number})` : ''}`.slice(0, 200),
        html: `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>New customer message</title></head>
<body style="margin:0;padding:24px 12px;background:#f7f7f7;font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#333;">
<div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:8px;overflow:hidden;">
<div style="background:${accent};color:#ffffff;padding:20px 24px;"><h1 style="margin:0;font-size:20px;">New customer message</h1></div>
<div style="padding:24px;">
<table width="100%" cellpadding="0" cellspacing="0" style="font-size:15px;">${rows}</table>
${messageBlock}
${action}
<p style="margin:20px 0 0;color:#6b7280;font-size:13px;">Reply from the Messages page in the admin panel so the customer sees it in their account.</p>
</div>
</div>
</body>
</html>`,
    };
}

/** Never throws: an email problem must not make the customer's message fail. */
async function sendMessageNotificationToAdmin(data) {
    try {
        // Same inbox as the new-order alert (Admin → Settings → SMTP).
        const to = await getAdminRecipient();
        if (!to) {
            console.warn('[message-admin-email] no admin address set in SMTP settings, skipped');
            return false;
        }
        const branding = await getEmailBranding().catch(() => ({}));
        await sendMail({ to, ...buildAdminMessageEmail(data, branding) });
        return true;
    } catch (error) {
        console.error('[message-admin-email] failed:', error?.message || error);
        return false;
    }
}

module.exports = { buildAdminMessageEmail, sendMessageNotificationToAdmin };
