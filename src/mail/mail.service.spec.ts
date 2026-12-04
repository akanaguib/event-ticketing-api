import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import nodemailer from 'nodemailer';
import {
  MAIL_QUEUE,
  MailService,
  SEND_BOOKING_CANCELLATION_JOB,
  SEND_BOOKING_CONFIRMATION_JOB,
} from './mail.service';

const mockTransporter = {
  sendMail: jest.fn().mockResolvedValue({ messageId: 'msg-1' }),
};

jest.mock('nodemailer', () => ({
  __esModule: true,
  default: {
    createTransport: jest.fn(() => mockTransporter),
  },
}));

describe('MailService', () => {
  let mailService: MailService;
  let mailQueue: jest.Mocked<Queue>;

  const createTestingModule = async (env: Record<string, string>) => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MailService,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              return key in env ? env[key] : defaultValue;
            }),
          },
        },
        {
          provide: getQueueToken(MAIL_QUEUE),
          useValue: {
            add: jest.fn(),
          },
        },
      ],
    }).compile();

    mailService = module.get(MailService);
    mailQueue = module.get(getQueueToken(MAIL_QUEUE));
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should configure SMTP transport without auth when MAIL_USER/MAIL_PASS are empty (Mailpit)', async () => {
    await createTestingModule({
      MAIL_HOST: 'localhost',
      MAIL_PORT: '1025',
      MAIL_SECURE: 'false',
      MAIL_USER: '',
      MAIL_PASS: '',
      MAIL_FROM: 'Event Ticketing <noreply@eventticketing.local>',
    });

    expect(nodemailer.createTransport).toHaveBeenCalledWith({
      host: 'localhost',
      port: 1025,
      secure: false,
    });
  });

  it('should configure SMTP transport with auth when MAIL_USER and MAIL_PASS are provided', async () => {
    await createTestingModule({
      MAIL_HOST: 'smtp.example.com',
      MAIL_PORT: '465',
      MAIL_SECURE: 'true',
      MAIL_USER: 'mailer',
      MAIL_PASS: 'secret',
      MAIL_FROM: 'Event Ticketing <noreply@example.com>',
    });

    expect(nodemailer.createTransport).toHaveBeenCalledWith({
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      auth: {
        user: 'mailer',
        pass: 'secret',
      },
    });
  });

  it('should enqueue booking confirmation mail job with deterministic jobId and retry policy', async () => {
    await createTestingModule({});

    await mailService.enqueueBookingConfirmation('booking-1');

    expect(mailQueue.add).toHaveBeenCalledWith(
      SEND_BOOKING_CONFIRMATION_JOB,
      { bookingId: 'booking-1' },
      {
        jobId: 'booking-confirmation-booking-1',
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 5000,
        },
        removeOnComplete: true,
        removeOnFail: false,
      },
    );
  });

  it('should enqueue unpaid and refunded cancellation jobs with distinct deterministic jobIds', async () => {
    await createTestingModule({});

    await mailService.enqueueBookingCancellation('booking-1', {
      isRefunded: false,
    });
    expect(mailQueue.add).toHaveBeenCalledWith(
      SEND_BOOKING_CANCELLATION_JOB,
      { bookingId: 'booking-1' },
      expect.objectContaining({
        jobId: 'booking-cancellation-booking-1',
        attempts: 3,
      }),
    );

    await mailService.enqueueBookingCancellation('booking-1', {
      isRefunded: true,
    });
    expect(mailQueue.add).toHaveBeenCalledWith(
      SEND_BOOKING_CANCELLATION_JOB,
      { bookingId: 'booking-1' },
      expect.objectContaining({
        jobId: 'booking-refund-booking-1',
        attempts: 3,
      }),
    );
  });

  it('should send confirmation email with inline CID QR attachment', async () => {
    await createTestingModule({
      MAIL_FROM: 'Tickets <tickets@example.com>',
    });

    const qrBuffer = Buffer.from('png-bytes');
    await mailService.sendBookingConfirmationEmail({
      to: 'attendee@example.com',
      subject: 'Your Tickets for Summit — TKT-123',
      html: '<img src="cid:ticket-qr" />',
      text: 'Ticket Code: TKT-123',
      qrBuffer,
    });

    expect(mockTransporter.sendMail).toHaveBeenCalledWith({
      from: 'Tickets <tickets@example.com>',
      to: 'attendee@example.com',
      subject: 'Your Tickets for Summit — TKT-123',
      html: '<img src="cid:ticket-qr" />',
      text: 'Ticket Code: TKT-123',
      attachments: [
        {
          filename: 'ticket-qr.png',
          content: qrBuffer,
          cid: 'ticket-qr',
          contentType: 'image/png',
          contentDisposition: 'inline',
        },
      ],
    });
  });

  it('should send cancellation email without attachments', async () => {
    await createTestingModule({
      MAIL_FROM: 'Tickets <tickets@example.com>',
    });

    await mailService.sendBookingCancellationEmail({
      to: 'attendee@example.com',
      subject: 'Booking Cancelled & Refunded — Summit (TKT-123)',
      html: '<p>Cancelled</p>',
      text: 'Cancelled',
    });

    expect(mockTransporter.sendMail).toHaveBeenCalledWith({
      from: 'Tickets <tickets@example.com>',
      to: 'attendee@example.com',
      subject: 'Booking Cancelled & Refunded — Summit (TKT-123)',
      html: '<p>Cancelled</p>',
      text: 'Cancelled',
    });
  });
});
