import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { randomBytes } from 'crypto';
import { DataSource, Repository } from 'typeorm';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { BookingStatus } from '../common/enums/booking-status.enum';
import { EventStatus } from '../common/enums/event-status.enum';
import { PaymentStatus } from '../common/enums/payment-status.enum';
import { Role } from '../common/enums/role.enums';
import { Event } from '../events/entities/event.entity';
import { TicketTier } from '../events/entities/ticket-tier.entity';
import { MailService } from '../mail/mail.service';
import { PaymentsService } from '../payments/payments.service';
import type { ExpireBookingJobData } from './bookings.processor';
import { CreateBookingDto } from './dto/create-booking.dto';
import { FilterBookingsDto } from './dto/filter-bookings.dto';
import { Booking } from './entities/booking.entity';
import {
  generateQrBuffer,
  generateQrDataUrl,
  signTicketCode,
  verifyQrToken,
} from './utils/ticket-qr.util';

const RESERVATION_TTL_MS = 10 * 60 * 1000; // 10 minutes

@Injectable()
export class BookingsService {
  constructor(
    @InjectRepository(Booking)
    private readonly bookingRepository: Repository<Booking>,
    @InjectRepository(Event)
    private readonly eventRepository: Repository<Event>,
    @InjectQueue('bookings')
    private readonly bookingsQueue: Queue<ExpireBookingJobData>,
    private readonly dataSource: DataSource,
    private readonly configService: ConfigService,
    private readonly paymentsService: PaymentsService,
    private readonly mailService: MailService,
  ) {}

  async create(userId: string, dto: CreateBookingDto): Promise<Booking> {
    const savedBooking = await this.dataSource.transaction(async (manager) => {
      // 1. Row-level lock on the ticket tier to prevent overselling
      const tier = await manager
        .createQueryBuilder(TicketTier, 'tier')
        .setLock('pessimistic_write')
        .where('tier.id = :id', { id: dto.ticketTierId })
        .getOne();

      if (!tier) {
        throw new NotFoundException('Ticket tier not found');
      }

      // 2. Validate parent event state
      const event = await manager.findOne(Event, {
        where: { id: tier.eventId },
      });

      if (!event || event.status !== EventStatus.PUBLISHED) {
        throw new BadRequestException(
          'This event is not open for ticket bookings',
        );
      }

      if (new Date(event.startDate) <= new Date()) {
        throw new BadRequestException('Cannot book tickets for a past event');
      }

      // 3. Check availability under lock and deduct inventory
      if (tier.availableQuantity < dto.quantity) {
        throw new BadRequestException(
          `Only ${tier.availableQuantity} ticket(s) remaining for this tier`,
        );
      }

      tier.availableQuantity -= dto.quantity;
      await manager.save(tier);

      // 4. Create pending reservation
      const ticketCode = `TKT-${randomBytes(4).toString('hex').toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;
      const expiresAt = new Date(Date.now() + RESERVATION_TTL_MS);
      const totalAmount = Number((tier.price * dto.quantity).toFixed(2));

      const booking = manager.create(Booking, {
        userId,
        eventId: event.id,
        ticketTierId: tier.id,
        quantity: dto.quantity,
        totalAmount,
        status: BookingStatus.PENDING,
        ticketCode,
        expiresAt,
      });

      return manager.save(booking);
    });

    // 5. Schedule delayed expiration job in Redis after transaction commits
    await this.bookingsQueue.add(
      'expire-booking',
      { bookingId: savedBooking.id },
      {
        delay: RESERVATION_TTL_MS,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );

    return savedBooking;
  }

  async findMyBookings(userId: string, filter: FilterBookingsDto) {
    const { status, page = 1, limit = 10 } = filter;

    const [data, total] = await this.bookingRepository.findAndCount({
      where: {
        userId,
        ...(status && { status }),
      },
      relations: {
        event: true,
        ticketTier: true,
      },
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: string, user: JwtPayload): Promise<Booking> {
    const booking = await this.bookingRepository.findOne({
      where: { id },
      relations: {
        event: true,
        ticketTier: true,
      },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    if (user.role !== Role.ADMIN && booking.userId !== user.sub) {
      throw new ForbiddenException('You do not have access to this booking');
    }

    return booking;
  }

  private assertCanCancelBooking(
    booking: Booking,
    event: Event | null,
    user: JwtPayload,
  ): void {
    const isAdmin = user.role === Role.ADMIN;
    const isEventOrganizer = Boolean(
      event && user.role === Role.ORGANIZER && event.organizerId === user.sub,
    );
    const isOwner = booking.userId === user.sub;

    if (!isAdmin && !isEventOrganizer && !isOwner) {
      throw new ForbiddenException(
        'You do not have permission to cancel this booking',
      );
    }

    if (
      booking.status === BookingStatus.CANCELLED ||
      booking.status === BookingStatus.EXPIRED
    ) {
      throw new BadRequestException(
        `Booking is already ${booking.status.toLowerCase()}`,
      );
    }

    if (booking.checkedInAt) {
      throw new BadRequestException(
        'Cannot cancel a booking that has already been checked in',
      );
    }

    if (
      event &&
      new Date(event.startDate) <= new Date() &&
      !isAdmin &&
      !isEventOrganizer
    ) {
      throw new BadRequestException(
        'Cannot cancel a booking after the event has started',
      );
    }
  }

  async cancel(id: string, user: JwtPayload): Promise<Booking> {
    const initialBooking = await this.bookingRepository.findOne({
      where: { id },
    });

    if (!initialBooking) {
      throw new NotFoundException('Booking not found');
    }

    const initialEvent = await this.eventRepository.findOne({
      where: { id: initialBooking.eventId },
    });

    this.assertCanCancelBooking(initialBooking, initialEvent, user);

    let refundId: string | null = null;
    let needsRefund = initialBooking.status === BookingStatus.CONFIRMED;

    if (
      initialBooking.status === BookingStatus.PENDING &&
      initialBooking.stripePaymentIntentId
    ) {
      const piResult = await this.paymentsService.cancelPaymentIntent(
        initialBooking.stripePaymentIntentId,
      );
      if (piResult === 'already_succeeded') {
        needsRefund = true;
      }
    }

    if (needsRefund) {
      if (!initialBooking.stripePaymentIntentId) {
        throw new BadRequestException(
          'Confirmed booking is missing a Stripe PaymentIntent ID',
        );
      }

      const refund = await this.paymentsService.createRefund(
        initialBooking.stripePaymentIntentId,
        `refund-${initialBooking.id}`,
      );
      refundId = refund.refundId;
    }

    const savedBooking = await this.dataSource.transaction(async (manager) => {
      const booking = await manager
        .createQueryBuilder(Booking, 'booking')
        .setLock('pessimistic_write')
        .where('booking.id = :id', { id })
        .getOne();

      if (!booking) {
        throw new NotFoundException('Booking not found');
      }

      const event = await manager.findOne(Event, {
        where: { id: booking.eventId },
      });

      this.assertCanCancelBooking(booking, event, user);

      if (booking.status === BookingStatus.CONFIRMED && !refundId) {
        throw new ConflictException(
          'Booking payment was just confirmed; please retry cancellation to process refund',
        );
      }

      // Restore tickets back to inventory
      const tier = await manager
        .createQueryBuilder(TicketTier, 'tier')
        .setLock('pessimistic_write')
        .where('tier.id = :id', { id: booking.ticketTierId })
        .getOne();

      if (tier) {
        tier.availableQuantity += booking.quantity;
        await manager.save(tier);
      }

      const now = new Date();
      booking.status = BookingStatus.CANCELLED;
      booking.cancelledAt = now;
      booking.cancelledBy = user.sub;

      if (refundId) {
        booking.paymentStatus = PaymentStatus.REFUNDED;
        booking.stripeRefundId = refundId;
        booking.refundedAt = now;
      }

      return manager.save(booking);
    });

    await this.mailService.enqueueBookingCancellation(savedBooking.id, {
      isRefunded: Boolean(refundId),
    });

    return savedBooking;
  }

  async findEventBookings(eventId: string, user: JwtPayload): Promise<Booking[]> {
    const event = await this.eventRepository.findOne({ where: { id: eventId } });

    if (!event) {
      throw new NotFoundException('Event not found');
    }

    if (user.role !== Role.ADMIN && event.organizerId !== user.sub) {
      throw new ForbiddenException(
        'You do not have permission to view bookings for this event',
      );
    }

    return this.bookingRepository.find({
      where: { eventId },
      relations: { ticketTier: true },
      order: { createdAt: 'DESC' },
    });
  }

  private getQrSigningSecret(): string {
    return this.configService.getOrThrow<string>('QR_SIGNING_SECRET');
  }

  generateSignedQrToken(ticketCode: string): string {
    return signTicketCode(ticketCode, this.getQrSigningSecret());
  }

  async generateTicketQrBuffer(ticketCode: string): Promise<Buffer> {
    const qrToken = this.generateSignedQrToken(ticketCode);
    return generateQrBuffer(qrToken);
  }

  async getTicketQr(id: string, user: JwtPayload) {
    const booking = await this.bookingRepository.findOne({
      where: { id },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    if (user.role !== Role.ADMIN && booking.userId !== user.sub) {
      throw new ForbiddenException('You do not have access to this booking');
    }

    if (booking.status !== BookingStatus.CONFIRMED) {
      throw new BadRequestException(
        `Only confirmed bookings have a ticket QR code (current status: ${booking.status})`,
      );
    }

    const qrToken = this.generateSignedQrToken(booking.ticketCode);
    const qrCodeDataUrl = await generateQrDataUrl(qrToken);

    return {
      bookingId: booking.id,
      ticketCode: booking.ticketCode,
      qrToken,
      qrCodeDataUrl,
      checkedInAt: booking.checkedInAt ?? null,
    };
  }

  async checkIn(qrToken: string, user: JwtPayload) {
    const ticketCode = verifyQrToken(qrToken, this.getQrSigningSecret());
    if (!ticketCode) {
      throw new BadRequestException('Invalid or tampered QR ticket token');
    }

    const { savedBooking, event } = await this.dataSource.transaction(
      async (manager) => {
        const booking = await manager
          .createQueryBuilder(Booking, 'booking')
          .setLock('pessimistic_write')
          .where('booking.ticketCode = :ticketCode', { ticketCode })
          .getOne();

        if (!booking) {
          throw new NotFoundException('Booking not found');
        }

        const targetEvent = await manager.findOne(Event, {
          where: { id: booking.eventId },
        });

        if (!targetEvent) {
          throw new NotFoundException('Event not found');
        }

        if (user.role !== Role.ADMIN && targetEvent.organizerId !== user.sub) {
          throw new ForbiddenException(
            'You do not have permission to check in tickets for this event',
          );
        }

        if (targetEvent.status !== EventStatus.PUBLISHED) {
          throw new BadRequestException(
            'Cannot check in tickets for an event that is not published',
          );
        }

        if (new Date() > new Date(targetEvent.endDate)) {
          throw new BadRequestException(
            'Cannot check in after the event has ended',
          );
        }

        if (booking.status !== BookingStatus.CONFIRMED) {
          throw new BadRequestException(
            `Cannot check in a booking with status ${booking.status}`,
          );
        }

        if (booking.checkedInAt) {
          throw new ConflictException(
            `Booking was already checked in at ${new Date(booking.checkedInAt).toISOString()}`,
          );
        }

        booking.checkedInAt = new Date();
        booking.checkedInBy = user.sub;
        const saved = await manager.save(booking);

        return { savedBooking: saved, event: targetEvent };
      },
    );

    const bookingDetails = await this.bookingRepository.findOne({
      where: { id: savedBooking.id },
      relations: { ticketTier: true, user: true },
    });

    return {
      bookingId: savedBooking.id,
      ticketCode: savedBooking.ticketCode,
      quantity: savedBooking.quantity,
      status: savedBooking.status,
      checkedInAt: savedBooking.checkedInAt,
      checkedInBy: savedBooking.checkedInBy,
      event: {
        id: event.id,
        title: event.title,
        startDate: event.startDate,
        endDate: event.endDate,
      },
      ticketTier: bookingDetails?.ticketTier
        ? {
            id: bookingDetails.ticketTier.id,
            name: bookingDetails.ticketTier.name,
          }
        : null,
      attendee: bookingDetails?.user
        ? {
            id: bookingDetails.user.id,
            fullName: bookingDetails.user.fullName,
            email: bookingDetails.user.email,
          }
        : null,
    };
  }
}
