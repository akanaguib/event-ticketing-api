import {
  escapeHtml,
  formatEventDate,
  type RenderedEmail,
} from './template.utils';

export interface BookingCancellationTemplateData {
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
  isRefunded: boolean;
  stripeRefundId?: string | null;
  refundedAt?: Date | null;
}

export function buildBookingCancellationEmail(
  data: BookingCancellationTemplateData,
): RenderedEmail {
  const subject = data.isRefunded
    ? `Booking Cancelled & Refunded — ${data.eventTitle} (${data.ticketCode})`
    : `Booking Reservation Cancelled — ${data.eventTitle} (${data.ticketCode})`;

  const heading = data.isRefunded
    ? 'Booking Cancelled & Refunded'
    : 'Booking Reservation Cancelled';

  const introMessage = data.isRefunded
    ? 'Your booking has been cancelled and a full refund has been issued to your original payment method. Funds typically appear within 5–10 business days depending on your card issuer.'
    : 'Your ticket reservation has been cancelled. No payment was captured for this reservation.';

  const formattedStart = formatEventDate(data.startDate);
  const formattedEnd = formatEventDate(data.endDate);
  const formattedTotal = `$${data.totalAmount.toFixed(2)}`;
  const formattedRefundDate = data.refundedAt
    ? formatEventDate(data.refundedAt)
    : null;

  const safeName = escapeHtml(data.attendeeName);
  const safeTitle = escapeHtml(data.eventTitle);
  const safeVenue = escapeHtml(data.venue);
  const safeCity = escapeHtml(data.city);
  const safeTier = escapeHtml(data.tierName);
  const safeTicketCode = escapeHtml(data.ticketCode);
  const safeRefundId = data.stripeRefundId
    ? escapeHtml(data.stripeRefundId)
    : null;

  const refundHtmlRows = data.isRefunded
    ? `
            <tr>
              <td style="font-size:13px;color:#6b7280;">Refund Amount</td>
              <td style="font-size:14px;font-weight:bold;color:#065f46;">${escapeHtml(formattedTotal)}</td>
            </tr>${
              safeRefundId
                ? `
            <tr>
              <td style="font-size:13px;color:#6b7280;">Refund Reference</td>
              <td style="font-size:14px;font-family:monospace;">${safeRefundId}</td>
            </tr>`
                : ''
            }${
              formattedRefundDate
                ? `
            <tr>
              <td style="font-size:13px;color:#6b7280;">Refunded At</td>
              <td style="font-size:14px;">${escapeHtml(formattedRefundDate)}</td>
            </tr>`
                : ''
            }`
    : `
            <tr>
              <td style="font-size:13px;color:#6b7280;">Payment Status</td>
              <td style="font-size:14px;">No charge captured</td>
            </tr>`;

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
        <td style="background-color:#7f1d1d;color:#ffffff;padding:24px;">
          <h1 style="margin:0;font-size:20px;">${escapeHtml(heading)}</h1>
          <p style="margin:6px 0 0;font-size:14px;color:#fee2e2;">${safeTitle}</p>
        </td>
      </tr>
      <tr>
        <td style="padding:24px;">
          <p style="margin:0 0 16px;font-size:15px;">Hi ${safeName},</p>
          <p style="margin:0 0 20px;font-size:15px;line-height:1.5;">
            ${escapeHtml(introMessage)}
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
              <td style="font-size:13px;color:#6b7280;">Ticket Code</td>
              <td style="font-size:14px;font-family:monospace;">${safeTicketCode}</td>
            </tr>${refundHtmlRows}
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  const textLines = [
    `${heading}: ${data.eventTitle}`,
    '',
    `Hi ${data.attendeeName},`,
    '',
    introMessage,
    '',
    `Event: ${data.eventTitle}`,
    `Venue: ${data.venue}, ${data.city}`,
    `Starts: ${formattedStart}`,
    `Ends: ${formattedEnd}`,
    `Ticket Tier: ${data.tierName}`,
    `Quantity: ${data.quantity}`,
    `Ticket Code: ${data.ticketCode}`,
    ...(data.isRefunded
      ? [
          `Refund Amount: ${formattedTotal}`,
          ...(data.stripeRefundId
            ? [`Refund Reference: ${data.stripeRefundId}`]
            : []),
          ...(formattedRefundDate
            ? [`Refunded At: ${formattedRefundDate}`]
            : []),
        ]
      : ['Payment Status: No charge captured']),
  ];

  return { subject, html, text: textLines.join('\n') };
}
