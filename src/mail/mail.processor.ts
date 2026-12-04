import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { Repository } from 'typeorm';
import { BookingsService } from '../bookings/bookings.service';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingStatus } from '../common/enums/booking-status.enum';
import {
  MAIL_QUEUE,
  MailService,
  SEND_BOOKING_CONFIRMATION_JOB,
  type SendBookingConfirmationJobData,
} from './mail.service';
import { buildBookingConfirmationEmail } from './templates/booking-confirmation.template';

@Processor(MAIL_QUEUE)
export class MailProcessor extends WorkerHost {
  private readonly logger = new Logger(MailProcessor.name);

  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepository: Repository<Booking>,
    private readonly bookingsService: BookingsService,
    private readonly mailService: MailService,
  ) {
    super();
  }

  async process(job: Job<SendBookingConfirmationJobData>): Promise<void> {
    if (job.name !== SEND_BOOKING_CONFIRMATION_JOB) {
      return;
    }

    const { bookingId } = job.data;

    const booking = await this.bookingRepository.findOne({
      where: { id: bookingId },
      relations: {
        user: true,
        event: true,
        ticketTier: true,
      },
    });

    if (!booking || booking.status !== BookingStatus.CONFIRMED) {
      this.logger.warn(
        `Skipping confirmation email for booking ${bookingId} (not found or status is not CONFIRMED)`,
      );
      return;
    }

    if (!booking.user || !booking.event || !booking.ticketTier) {
      this.logger.warn(
        `Skipping confirmation email for booking ${bookingId} due to missing user, event, or ticketTier relation`,
      );
      return;
    }

    const qrBuffer = await this.bookingsService.generateTicketQrBuffer(
      booking.ticketCode,
    );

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
}
