import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { Repository } from 'typeorm';
import { Booking } from '../bookings/entities/booking.entity';
import {
  generateQrBuffer,
  signTicketCode,
} from '../bookings/utils/ticket-qr.util';
import { BookingStatus } from '../common/enums/booking-status.enum';
import { PaymentStatus } from '../common/enums/payment-status.enum';
import {
  MAIL_QUEUE,
  MailService,
  SEND_BOOKING_CANCELLATION_JOB,
  SEND_BOOKING_CONFIRMATION_JOB,
  type BookingMailJobData,
} from './mail.service';
import { buildBookingCancellationEmail } from './templates/booking-cancellation.template';
import { buildBookingConfirmationEmail } from './templates/booking-confirmation.template';

@Processor(MAIL_QUEUE)
export class MailProcessor extends WorkerHost {
  private readonly logger = new Logger(MailProcessor.name);

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepository: Repository<Booking>,
    private readonly configService: ConfigService,
    private readonly mailService: MailService,
  ) {
    super();
  }

  async process(job: Job<BookingMailJobData>): Promise<void> {
    if (job.name === SEND_BOOKING_CONFIRMATION_JOB) {
      await this.handleConfirmationEmail(job.data.bookingId);
      return;
    }

    if (job.name === SEND_BOOKING_CANCELLATION_JOB) {
      await this.handleCancellationEmail(job.data.bookingId);
    }
  }

  private async loadBookingWithDetails(
    bookingId: string,
  ): Promise<Booking | null> {
    const booking = await this.bookingRepository.findOne({
      where: { id: bookingId },
      relations: {
        user: true,
        event: true,
        ticketTier: true,
      },
    });

    if (!booking || !booking.user || !booking.event || !booking.ticketTier) {
      return null;
    }

    return booking;
  }

  private async handleConfirmationEmail(bookingId: string): Promise<void> {
    const booking = await this.loadBookingWithDetails(bookingId);

    if (!booking || booking.status !== BookingStatus.CONFIRMED) {
      this.logger.warn(
        `Skipping confirmation email for booking ${bookingId} (not found, missing relations, or status is not CONFIRMED)`,
      );
      return;
    }

    const secret = this.configService.getOrThrow<string>('QR_SIGNING_SECRET');
    const qrToken = signTicketCode(booking.ticketCode, secret);
    const qrBuffer = await generateQrBuffer(qrToken);

    const rendered = buildBookingConfirmationEmail({
      attendeeName: booking.user.fullName,
      eventTitle: booking.event.title,
      venue: booking.event.venue,
      city: booking.event.city,
      startDate: booking.event.startDate,
      endDate: booking.event.endDate,
      tierName: booking.ticketTier.name,
      quantity: booking.quantity,
      totalAmount: booking.totalAmount,
      ticketCode: booking.ticketCode,
    });

    await this.mailService.sendBookingConfirmationEmail({
      to: booking.user.email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      qrBuffer,
    });

    this.logger.log(
      `Sent confirmation email with QR ticket for booking ${booking.id} to ${booking.user.email}`,
    );
  }

  private async handleCancellationEmail(bookingId: string): Promise<void> {
    const booking = await this.loadBookingWithDetails(bookingId);

    const isEligibleExpiredAutoRefund =
      booking?.status === BookingStatus.EXPIRED &&
      booking.paymentStatus === PaymentStatus.REFUNDED;

    if (
      !booking ||
      (booking.status !== BookingStatus.CANCELLED &&
        !isEligibleExpiredAutoRefund)
    ) {
      this.logger.warn(
        `Skipping cancellation email for booking ${bookingId} (not found, missing relations, or not eligible)`,
      );
      return;
    }

    const isRefunded = booking.paymentStatus === PaymentStatus.REFUNDED;

    const rendered = buildBookingCancellationEmail({
      attendeeName: booking.user.fullName,
      eventTitle: booking.event.title,
      venue: booking.event.venue,
      city: booking.event.city,
      startDate: booking.event.startDate,
      endDate: booking.event.endDate,
      tierName: booking.ticketTier.name,
      quantity: booking.quantity,
      totalAmount: booking.totalAmount,
      ticketCode: booking.ticketCode,
      isRefunded,
      stripeRefundId: booking.stripeRefundId,
      refundedAt: booking.refundedAt,
    });

    await this.mailService.sendBookingCancellationEmail({
      to: booking.user.email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });

    this.logger.log(
      `Sent ${isRefunded ? 'refund & cancellation' : 'cancellation'} email for booking ${booking.id} to ${booking.user.email}`,
    );
  }
}
