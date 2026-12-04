import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';

export const MAIL_QUEUE = 'mail';
export const SEND_BOOKING_CONFIRMATION_JOB = 'send-booking-confirmation';
export const SEND_BOOKING_CANCELLATION_JOB = 'send-booking-cancellation';

export interface BookingMailJobData {
  bookingId: string;
}

export type SendBookingConfirmationJobData = BookingMailJobData;
export type SendBookingCancellationJobData = BookingMailJobData;

export interface SendBookingEmailInput {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface SendBookingConfirmationEmailInput extends SendBookingEmailInput {
  qrBuffer: Buffer;
}

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly transporter: Transporter;
  private readonly mailFrom: string;

  constructor(
    private readonly configService: ConfigService,
    @InjectQueue(MAIL_QUEUE)
    private readonly mailQueue: Queue<BookingMailJobData>,
  ) {
    const host = this.configService.get<string>('MAIL_HOST', 'localhost');
    const port = Number(this.configService.get<string>('MAIL_PORT', '1025'));
    const secure =
      this.configService.get<string>('MAIL_SECURE', 'false') === 'true';
    const user = this.configService.get<string>('MAIL_USER', '').trim();
    const pass = this.configService.get<string>('MAIL_PASS', '').trim();

    this.mailFrom = this.configService.get<string>(
      'MAIL_FROM',
      'Event Ticketing <noreply@eventticketing.local>',
    );

    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      ...(user && pass ? { auth: { user, pass } } : {}),
    });
  }

  private getDefaultJobOptions(jobId: string) {
    return {
      jobId,
      attempts: 3,
      backoff: {
        type: 'exponential' as const,
        delay: 5000,
      },
      removeOnComplete: true,
      removeOnFail: false,
    };
  }

  async enqueueBookingConfirmation(bookingId: string): Promise<void> {
    await this.mailQueue.add(
      SEND_BOOKING_CONFIRMATION_JOB,
      { bookingId },
      this.getDefaultJobOptions(`booking-confirmation-${bookingId}`),
    );

    this.logger.log(`Enqueued confirmation email job for booking ${bookingId}`);
  }

  async enqueueBookingCancellation(
    bookingId: string,
    options?: { isRefunded?: boolean },
  ): Promise<void> {
    const jobId = options?.isRefunded
      ? `booking-refund-${bookingId}`
      : `booking-cancellation-${bookingId}`;

    await this.mailQueue.add(
      SEND_BOOKING_CANCELLATION_JOB,
      { bookingId },
      this.getDefaultJobOptions(jobId),
    );

    this.logger.log(
      `Enqueued cancellation email job (${jobId}) for booking ${bookingId}`,
    );
  }

  async sendBookingConfirmationEmail(
    input: SendBookingConfirmationEmailInput,
  ): Promise<void> {
    await this.transporter.sendMail({
      from: this.mailFrom,
      to: input.to,
      subject: input.subject,
      html: input.html,
      text: input.text,
      attachments: [
        {
          filename: 'ticket-qr.png',
          content: input.qrBuffer,
          cid: 'ticket-qr',
          contentType: 'image/png',
          contentDisposition: 'inline',
        },
      ],
    });
  }

  async sendBookingCancellationEmail(
    input: SendBookingEmailInput,
  ): Promise<void> {
    await this.transporter.sendMail({
      from: this.mailFrom,
      to: input.to,
      subject: input.subject,
      html: input.html,
      text: input.text,
    });
  }
}
