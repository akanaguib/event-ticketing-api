export interface BookingConfirmationTemplateData {
  attendeeName: string;
  eventTitle: string;
  venue: string;
  city: string;
  startDate: Date;
  endDate: Date;
  tierName: string;
  quantity: number;
  totalAmount: number;
  ticketCode: string;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatEventDate(date: Date): string {
  return new Date(date).toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }) + ' UTC';
}

export function buildBookingConfirmationEmail(
  data: BookingConfirmationTemplateData,
): RenderedEmail {
  const subject = `Your Tickets for ${data.eventTitle} — ${data.ticketCode}`;
  const formattedStart = formatEventDate(data.startDate);
  const formattedEnd = formatEventDate(data.endDate);
  const formattedTotal = `$${data.totalAmount.toFixed(2)}`;

  const safeName = escapeHtml(data.attendeeName);
  const safeTitle = escapeHtml(data.eventTitle);
  const safeVenue = escapeHtml(data.venue);
  const safeCity = escapeHtml(data.city);
  const safeTier = escapeHtml(data.tierName);
  const safeTicketCode = escapeHtml(data.ticketCode);

  const html = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin:0;padding:24px;background-color:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#111827;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;background-color:#ffffff;border-radius:8px;overflow:hidden;border:1px solid #e5e7eb;">
      <tr>
        <td style="background-color:#111827;color:#ffffff;padding:24px;">
          <h1 style="margin:0;font-size:20px;">Booking Confirmed</h1>
          <p style="margin:6px 0 0;font-size:14px;color:#d1d5db;">${safeTitle}</p>
        </td>
      </tr>
      <tr>
        <td style="padding:24px;">
          <p style="margin:0 0 16px;font-size:15px;">Hi ${safeName},</p>
          <p style="margin:0 0 20px;font-size:15px;line-height:1.5;">
            Your booking is confirmed! Present the QR code below at the venue entrance for check-in.
          </p>

          <table role="presentation" width="100%" cellspacing="0" cellpadding="8" style="border-collapse:collapse;margin-bottom:20px;background-color:#f9fafb;border-radius:6px;">
            <tr>
              <td style="font-size:13px;color:#6b7280;width:140px;">Event</td>
              <td style="font-size:14px;font-weight:bold;">${safeTitle}</td>
            </tr>
            <tr>
              <td style="font-size:13px;color:#6b7280;">Venue</td>
              <td style="font-size:14px;">${safeVenue}, ${safeCity}</td>
            </tr>
            <tr>
              <td style="font-size:13px;color:#6b7280;">Starts</td>
              <td style="font-size:14px;">${escapeHtml(formattedStart)}</td>
            </tr>
            <tr>
              <td style="font-size:13px;color:#6b7280;">Ends</td>
              <td style="font-size:14px;">${escapeHtml(formattedEnd)}</td>
            </tr>
            <tr>
              <td style="font-size:13px;color:#6b7280;">Ticket Tier</td>
              <td style="font-size:14px;">${safeTier}</td>
            </tr>
            <tr>
              <td style="font-size:13px;color:#6b7280;">Quantity</td>
              <td style="font-size:14px;">${data.quantity}</td>
            </tr>
            <tr>
              <td style="font-size:13px;color:#6b7280;">Total Paid</td>
              <td style="font-size:14px;font-weight:bold;">${escapeHtml(formattedTotal)}</td>
            </tr>
            <tr>
              <td style="font-size:13px;color:#6b7280;">Ticket Code</td>
              <td style="font-size:14px;font-family:monospace;font-weight:bold;">${safeTicketCode}</td>
            </tr>
          </table>

          <div style="text-align:center;padding:16px;border:1px dashed #d1d5db;border-radius:8px;">
            <img src="cid:ticket-qr" alt="Ticket QR Code" width="240" height="240" style="display:block;margin:0 auto 12px;" />
            <p style="margin:0;font-size:12px;color:#6b7280;">
              Manual entry code: <strong style="color:#111827;font-family:monospace;">${safeTicketCode}</strong>
            </p>
          </div>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  const text = [
    `Booking Confirmed: ${data.eventTitle}`,
    '',
    `Hi ${data.attendeeName},`,
    '',
    'Your booking is confirmed! Present the attached QR code at the venue entrance for check-in.',
    '',
    `Event: ${data.eventTitle}`,
    `Venue: ${data.venue}, ${data.city}`,
    `Starts: ${formattedStart}`,
    `Ends: ${formattedEnd}`,
    `Ticket Tier: ${data.tierName}`,
    `Quantity: ${data.quantity}`,
    `Total Paid: ${formattedTotal}`,
    `Ticket Code: ${data.ticketCode}`,
  ].join('\n');

  return { subject, html, text };
}
