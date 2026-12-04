import { createHmac, timingSafeEqual } from 'crypto';
import * as QRCode from 'qrcode';

/**
 * Signs a ticket code with HMAC-SHA256 using the configured QR signing secret.
 * Format: `${ticketCode}.${base64urlSignature}`
 */
export function signTicketCode(ticketCode: string, secret: string): string {
  const signature = createHmac('sha256', secret)
    .update(ticketCode)
    .digest('base64url');
  return `${ticketCode}.${signature}`;
}

/**
 * Verifies an HMAC-signed QR token using constant-time comparison.
 * Returns the extracted ticketCode if authentic, or null if invalid/tampered.
 */
export function verifyQrToken(qrToken: string, secret: string): string | null {
  const trimmed = qrToken.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 2) {
    return null;
  }

  const [ticketCode, providedSignature] = parts;
  if (!ticketCode || !providedSignature) {
    return null;
  }

  const expectedSignature = createHmac('sha256', secret)
    .update(ticketCode)
    .digest('base64url');

  const providedBuffer = Buffer.from(providedSignature, 'utf8');
  const expectedBuffer = Buffer.from(expectedSignature, 'utf8');

  if (providedBuffer.length !== expectedBuffer.length) {
    return null;
  }

  return timingSafeEqual(providedBuffer, expectedBuffer) ? ticketCode : null;
}

/**
 * Generates a PNG data URL (base64) for an authentic QR token.
 */
export async function generateQrDataUrl(qrToken: string): Promise<string> {
  return QRCode.toDataURL(qrToken, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 320,
  });
}

/**
 * Generates a PNG Buffer for an authentic QR token (used for email attachments).
 */
export async function generateQrBuffer(qrToken: string): Promise<Buffer> {
  return QRCode.toBuffer(qrToken, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 320,
  });
}
