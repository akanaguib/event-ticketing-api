import {
  generateQrBuffer,
  generateQrDataUrl,
  signTicketCode,
  verifyQrToken,
} from './ticket-qr.util';

describe('ticket-qr.util', () => {
  const secret = 'test_qr_hmac_secret';

  it('should sign and verify a ticket code round-trip', () => {
    const token = signTicketCode('TKT-1234ABCD-M1', secret);
    expect(verifyQrToken(token, secret)).toBe('TKT-1234ABCD-M1');
  });

  it('should trim surrounding whitespace when verifying a token', () => {
    const token = signTicketCode('TKT-1234ABCD-M1', secret);
    expect(verifyQrToken(`  ${token}  `, secret)).toBe('TKT-1234ABCD-M1');
  });

  it('should reject tokens signed with a different secret or malformed formats', () => {
    const token = signTicketCode('TKT-1234ABCD-M1', secret);

    expect(verifyQrToken(token, 'wrong_secret')).toBeNull();
    expect(verifyQrToken('TKT-1234ABCD-M1', secret)).toBeNull();
    expect(verifyQrToken('TKT-1234ABCD-M1.', secret)).toBeNull();
    expect(verifyQrToken('.signature', secret)).toBeNull();
    expect(verifyQrToken(`${token}.extra`, secret)).toBeNull();
    expect(verifyQrToken(`${token}x`, secret)).toBeNull();
  });

  it('should generate a PNG data URL and PNG buffer for a QR token', async () => {
    const token = signTicketCode('TKT-1234ABCD-M1', secret);

    const dataUrl = await generateQrDataUrl(token);
    expect(dataUrl).toMatch(/^data:image\/png;base64,/);

    const buffer = await generateQrBuffer(token);
    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
  });
});
