import { getQueueToken } from '@nestjs/bullmq';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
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
import { BookingsService } from './bookings.service';
import { Booking } from './entities/booking.entity';
import { signTicketCode, verifyQrToken } from './utils/ticket-qr.util';

describe('BookingsService', () => {
  const QR_SECRET = 'unit_test_qr_signing_secret';
  let bookingsService: BookingsService;
  let bookingsQueue: jest.Mocked<Queue>;
  let bookingRepository: {
    findAndCount: jest.Mock;
    findOne: jest.Mock;
    find: jest.Mock;
  };
  let eventRepository: {
    findOne: jest.Mock;
  };
  let paymentsService: {
    cancelPaymentIntent: jest.Mock;
    createRefund: jest.Mock;
  };
  let mailService: {
    enqueueBookingCancellation: jest.Mock;
  };
  let dataSource: { transaction: jest.Mock };

  const ownerUser: JwtPayload = {
    sub: 'user-1',
    email: 'user@example.com',
    role: Role.USER,
  };

  const otherUser: JwtPayload = {
    sub: 'user-2',
    email: 'other@example.com',
    role: Role.USER,
  };

  const organizerUser: JwtPayload = {
    sub: 'organizer-1',
    email: 'organizer@example.com',
    role: Role.ORGANIZER,
  };

  const otherOrganizerUser: JwtPayload = {
    sub: 'organizer-2',
    email: 'other-organizer@example.com',
    role: Role.ORGANIZER,
  };

  const adminUser: JwtPayload = {
    sub: 'admin-1',
    email: 'admin@example.com',
    role: Role.ADMIN,
  };

  const futureDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  const createManagerMock = (options: {
    tier?: TicketTier | null;
    event?: Event | null;
    booking?: Booking | null;
  }) => {
    const bookingQb = {
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(options.booking ?? null),
    };
    const tierQb = {
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(options.tier ?? null),
    };

    const manager = {
      createQueryBuilder: jest.fn((entity: unknown) => {
        if (entity === TicketTier) return tierQb;
        if (entity === Booking) return bookingQb;
        throw new Error('Unexpected entity in createQueryBuilder');
      }),
      findOne: jest.fn().mockResolvedValue(options.event ?? null),
      create: jest.fn((_entity: unknown, payload: Partial<Booking>) => ({
        id: 'booking-1',
        ...payload,
      })),
      save: jest.fn(async (entity: unknown) => entity),
    };

    return { manager, tierQb, bookingQb };
  };

  beforeEach(async () => {
    dataSource = {
      transaction: jest.fn(),
    };
    paymentsService = {
      cancelPaymentIntent: jest.fn(),
      createRefund: jest.fn(),
    };
    mailService = {
      enqueueBookingCancellation: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BookingsService,
        {
          provide: getRepositoryToken(Booking),
          useValue: {
            findAndCount: jest.fn(),
            findOne: jest.fn(),
            find: jest.fn(),
          } as Partial<Repository<Booking>>,
        },
        {
          provide: getRepositoryToken(Event),
          useValue: {
            findOne: jest.fn(),
          } as Partial<Repository<Event>>,
        },
        {
          provide: getQueueToken('bookings'),
          useValue: {
            add: jest.fn(),
          },
        },
        {
          provide: DataSource,
          useValue: dataSource,
        },
        {
          provide: ConfigService,
          useValue: {
            getOrThrow: jest.fn((key: string) => {
              if (key === 'QR_SIGNING_SECRET') return QR_SECRET;
              throw new Error(`Unexpected config key: ${key}`);
            }),
          },
        },
        {
          provide: PaymentsService,
          useValue: paymentsService,
        },
        {
          provide: MailService,
          useValue: mailService,
        },
      ],
    }).compile();

    bookingsService = module.get<BookingsService>(BookingsService);
    bookingsQueue = module.get(getQueueToken('bookings'));
    bookingRepository = module.get(getRepositoryToken(Booking));
    eventRepository = module.get(getRepositoryToken(Event));
  });

  describe('create', () => {
    it('should reserve tickets with pessimistic_write lock, save booking, and schedule expiration job', async () => {
      const tier = {
        id: 'tier-1',
        eventId: 'event-1',
        price: 100,
        totalQuantity: 10,
        availableQuantity: 5,
      } as TicketTier;

      const event = {
        id: 'event-1',
        status: EventStatus.PUBLISHED,
        startDate: futureDate,
      } as Event;

      const { manager, tierQb } = createManagerMock({ tier, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      const result = await bookingsService.create(ownerUser.sub, {
        ticketTierId: 'tier-1',
        quantity: 2,
      });

      expect(tierQb.setLock).toHaveBeenCalledWith('pessimistic_write');
      expect(tier.availableQuantity).toBe(3);
      expect(result.status).toBe(BookingStatus.PENDING);
      expect(result.totalAmount).toBe(200);
      expect(bookingsQueue.add).toHaveBeenCalledWith(
        'expire-booking',
        { bookingId: result.id },
        expect.objectContaining({
          delay: 10 * 60 * 1000,
          removeOnComplete: true,
          removeOnFail: true,
        }),
      );
    });

    it('should throw BadRequestException (400) when requested quantity exceeds availableQuantity', async () => {
      const tier = {
        id: 'tier-1',
        eventId: 'event-1',
        price: 100,
        totalQuantity: 10,
        availableQuantity: 1,
      } as TicketTier;

      const event = {
        id: 'event-1',
        status: EventStatus.PUBLISHED,
        startDate: futureDate,
      } as Event;

      const { manager } = createManagerMock({ tier, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      await expect(
        bookingsService.create(ownerUser.sub, {
          ticketTierId: 'tier-1',
          quantity: 2,
        }),
      ).rejects.toThrow(
        new BadRequestException('Only 1 ticket(s) remaining for this tier'),
      );

      expect(bookingsQueue.add).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException (404) when ticket tier does not exist', async () => {
      const { manager } = createManagerMock({ tier: null });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      await expect(
        bookingsService.create(ownerUser.sub, {
          ticketTierId: 'missing-tier',
          quantity: 1,
        }),
      ).rejects.toThrow(new NotFoundException('Ticket tier not found'));
    });

    it('should throw BadRequestException (400) when event is not published', async () => {
      const tier = {
        id: 'tier-1',
        eventId: 'event-1',
        availableQuantity: 5,
      } as TicketTier;
      const event = {
        id: 'event-1',
        status: EventStatus.DRAFT,
        startDate: futureDate,
      } as Event;

      const { manager } = createManagerMock({ tier, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      await expect(
        bookingsService.create(ownerUser.sub, {
          ticketTierId: 'tier-1',
          quantity: 1,
        }),
      ).rejects.toThrow(
        new BadRequestException('This event is not open for ticket bookings'),
      );
    });
  });

  describe('cancel', () => {
    it('should cancel a PENDING booking without calling Stripe and enqueue unpaid cancellation email', async () => {
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        eventId: 'event-1',
        ticketTierId: 'tier-1',
        quantity: 2,
        status: BookingStatus.PENDING,
      } as Booking;

      const tier = {
        id: 'tier-1',
        availableQuantity: 3,
      } as TicketTier;

      const event = {
        id: 'event-1',
        organizerId: organizerUser.sub,
        startDate: futureDate,
      } as Event;

      bookingRepository.findOne.mockResolvedValue({ ...booking });
      eventRepository.findOne.mockResolvedValue(event);
      const { manager } = createManagerMock({ booking, tier, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      const result = await bookingsService.cancel('booking-1', ownerUser);

      expect(paymentsService.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(paymentsService.createRefund).not.toHaveBeenCalled();
      expect(tier.availableQuantity).toBe(5);
      expect(result.status).toBe(BookingStatus.CANCELLED);
      expect(result.cancelledBy).toBe(ownerUser.sub);
      expect(result.cancelledAt).toBeInstanceOf(Date);
      expect(result.paymentStatus).toBeUndefined();
      expect(mailService.enqueueBookingCancellation).toHaveBeenCalledWith(
        'booking-1',
        { isRefunded: false },
      );
    });

    it('should refund a CONFIRMED booking outside transaction, restore inventory, and enqueue refund email', async () => {
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        eventId: 'event-1',
        ticketTierId: 'tier-1',
        quantity: 2,
        status: BookingStatus.CONFIRMED,
        stripePaymentIntentId: 'pi_confirmed_123',
        paymentStatus: PaymentStatus.SUCCEEDED,
      } as Booking;

      const tier = {
        id: 'tier-1',
        availableQuantity: 3,
      } as TicketTier;

      const event = {
        id: 'event-1',
        organizerId: organizerUser.sub,
        startDate: futureDate,
      } as Event;

      bookingRepository.findOne.mockResolvedValue({ ...booking });
      eventRepository.findOne.mockResolvedValue(event);
      paymentsService.createRefund.mockResolvedValue({ refundId: 're_123' });
      const { manager } = createManagerMock({ booking, tier, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      const result = await bookingsService.cancel('booking-1', ownerUser);

      expect(paymentsService.createRefund).toHaveBeenCalledWith(
        'pi_confirmed_123',
        'refund-booking-1',
      );
      expect(tier.availableQuantity).toBe(5);
      expect(result.status).toBe(BookingStatus.CANCELLED);
      expect(result.paymentStatus).toBe(PaymentStatus.REFUNDED);
      expect(result.stripeRefundId).toBe('re_123');
      expect(result.refundedAt).toBeInstanceOf(Date);
      expect(mailService.enqueueBookingCancellation).toHaveBeenCalledWith(
        'booking-1',
        { isRefunded: true },
      );
    });

    it('should fall through to refund if PENDING PaymentIntent already succeeded on Stripe (Layer 1)', async () => {
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        eventId: 'event-1',
        ticketTierId: 'tier-1',
        quantity: 1,
        status: BookingStatus.PENDING,
        stripePaymentIntentId: 'pi_race_123',
      } as Booking;

      const tier = {
        id: 'tier-1',
        availableQuantity: 4,
      } as TicketTier;

      const event = {
        id: 'event-1',
        organizerId: organizerUser.sub,
        startDate: futureDate,
      } as Event;

      bookingRepository.findOne.mockResolvedValue({ ...booking });
      eventRepository.findOne.mockResolvedValue(event);
      paymentsService.cancelPaymentIntent.mockResolvedValue(
        'already_succeeded',
      );
      paymentsService.createRefund.mockResolvedValue({
        refundId: 're_race_123',
      });
      const { manager } = createManagerMock({ booking, tier, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      const result = await bookingsService.cancel('booking-1', ownerUser);

      expect(paymentsService.cancelPaymentIntent).toHaveBeenCalledWith(
        'pi_race_123',
      );
      expect(paymentsService.createRefund).toHaveBeenCalledWith(
        'pi_race_123',
        'refund-booking-1',
      );
      expect(result.paymentStatus).toBe(PaymentStatus.REFUNDED);
      expect(result.stripeRefundId).toBe('re_race_123');
      expect(mailService.enqueueBookingCancellation).toHaveBeenCalledWith(
        'booking-1',
        { isRefunded: true },
      );
    });

    it('should leave DB untouched if Stripe refund fails during cancellation', async () => {
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        eventId: 'event-1',
        ticketTierId: 'tier-1',
        quantity: 1,
        status: BookingStatus.CONFIRMED,
        stripePaymentIntentId: 'pi_fail_123',
      } as Booking;

      const event = {
        id: 'event-1',
        organizerId: organizerUser.sub,
        startDate: futureDate,
      } as Event;

      bookingRepository.findOne.mockResolvedValue(booking);
      eventRepository.findOne.mockResolvedValue(event);
      paymentsService.createRefund.mockRejectedValue(
        new BadGatewayException('Failed to process refund with Stripe'),
      );

      await expect(
        bookingsService.cancel('booking-1', ownerUser),
      ).rejects.toThrow(BadGatewayException);

      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(mailService.enqueueBookingCancellation).not.toHaveBeenCalled();
    });

    it('should allow event ORGANIZER and ADMIN to cancel/refund even after event has started', async () => {
      const pastStart = new Date(Date.now() - 60_000);
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        eventId: 'event-1',
        ticketTierId: 'tier-1',
        quantity: 1,
        status: BookingStatus.CONFIRMED,
        stripePaymentIntentId: 'pi_org_123',
      } as Booking;

      const tier = {
        id: 'tier-1',
        availableQuantity: 4,
      } as TicketTier;

      const event = {
        id: 'event-1',
        organizerId: organizerUser.sub,
        startDate: pastStart,
      } as Event;

      bookingRepository.findOne.mockResolvedValue({ ...booking });
      eventRepository.findOne.mockResolvedValue(event);
      paymentsService.createRefund.mockResolvedValue({
        refundId: 're_org_123',
      });
      const { manager } = createManagerMock({ booking, tier, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      const result = await bookingsService.cancel('booking-1', organizerUser);

      expect(result.status).toBe(BookingStatus.CANCELLED);
      expect(result.cancelledBy).toBe(organizerUser.sub);
      expect(result.stripeRefundId).toBe('re_org_123');
    });

    it('should reject cancellation if booking is already CANCELLED', async () => {
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        eventId: 'event-1',
        status: BookingStatus.CANCELLED,
      } as Booking;

      bookingRepository.findOne.mockResolvedValue(booking);
      eventRepository.findOne.mockResolvedValue({
        id: 'event-1',
        organizerId: organizerUser.sub,
        startDate: futureDate,
      } as Event);

      await expect(
        bookingsService.cancel('booking-1', ownerUser),
      ).rejects.toThrow(
        new BadRequestException('Booking is already cancelled'),
      );
    });

    it('should reject cancellation if booking is already EXPIRED', async () => {
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        eventId: 'event-1',
        status: BookingStatus.EXPIRED,
      } as Booking;

      bookingRepository.findOne.mockResolvedValue(booking);
      eventRepository.findOne.mockResolvedValue({
        id: 'event-1',
        organizerId: organizerUser.sub,
        startDate: futureDate,
      } as Event);

      await expect(
        bookingsService.cancel('booking-1', ownerUser),
      ).rejects.toThrow(new BadRequestException('Booking is already expired'));
    });

    it('should reject attendee cancellation after the event has started', async () => {
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        eventId: 'event-1',
        status: BookingStatus.CONFIRMED,
      } as Booking;

      const event = {
        id: 'event-1',
        organizerId: organizerUser.sub,
        startDate: new Date(Date.now() - 60_000),
      } as Event;

      bookingRepository.findOne.mockResolvedValue(booking);
      eventRepository.findOne.mockResolvedValue(event);

      await expect(
        bookingsService.cancel('booking-1', ownerUser),
      ).rejects.toThrow(
        new BadRequestException(
          'Cannot cancel a booking after the event has started',
        ),
      );
    });

    it('should throw ForbiddenException (403) when non-owner non-admin non-event-organizer attempts to cancel', async () => {
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        eventId: 'event-1',
        status: BookingStatus.PENDING,
      } as Booking;

      bookingRepository.findOne.mockResolvedValue(booking);
      eventRepository.findOne.mockResolvedValue({
        id: 'event-1',
        organizerId: organizerUser.sub,
        startDate: futureDate,
      } as Event);

      await expect(
        bookingsService.cancel('booking-1', otherUser),
      ).rejects.toThrow(
        new ForbiddenException(
          'You do not have permission to cancel this booking',
        ),
      );

      await expect(
        bookingsService.cancel('booking-1', otherOrganizerUser),
      ).rejects.toThrow(
        new ForbiddenException(
          'You do not have permission to cancel this booking',
        ),
      );
    });

    it('should reject cancellation for all roles if booking has already been checked in', async () => {
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        eventId: 'event-1',
        status: BookingStatus.CONFIRMED,
        checkedInAt: new Date(),
      } as Booking;

      bookingRepository.findOne.mockResolvedValue(booking);
      eventRepository.findOne.mockResolvedValue({
        id: 'event-1',
        organizerId: organizerUser.sub,
        startDate: futureDate,
      } as Event);

      await expect(
        bookingsService.cancel('booking-1', ownerUser),
      ).rejects.toThrow(
        new BadRequestException(
          'Cannot cancel a booking that has already been checked in',
        ),
      );

      await expect(
        bookingsService.cancel('booking-1', adminUser),
      ).rejects.toThrow(
        new BadRequestException(
          'Cannot cancel a booking that has already been checked in',
        ),
      );
    });
  });

  describe('getTicketQr', () => {
    it('should return signed QR token and PNG data URL for a confirmed booking owner', async () => {
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        status: BookingStatus.CONFIRMED,
        ticketCode: 'TKT-ABCD1234-XYZ',
        checkedInAt: null,
      } as Booking;

      bookingRepository.findOne.mockResolvedValue(booking);

      const result = await bookingsService.getTicketQr('booking-1', ownerUser);

      expect(result.bookingId).toBe('booking-1');
      expect(result.ticketCode).toBe('TKT-ABCD1234-XYZ');
      expect(verifyQrToken(result.qrToken, QR_SECRET)).toBe(
        'TKT-ABCD1234-XYZ',
      );
      expect(result.qrCodeDataUrl).toMatch(/^data:image\/png;base64,/);
      expect(result.checkedInAt).toBeNull();
    });

    it('should allow ADMIN to retrieve QR for another user confirmed booking', async () => {
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        status: BookingStatus.CONFIRMED,
        ticketCode: 'TKT-ADMIN-123',
        checkedInAt: null,
      } as Booking;

      bookingRepository.findOne.mockResolvedValue(booking);

      const result = await bookingsService.getTicketQr('booking-1', adminUser);
      expect(result.ticketCode).toBe('TKT-ADMIN-123');
    });

    it('should throw NotFoundException (404) when booking does not exist', async () => {
      bookingRepository.findOne.mockResolvedValue(null);

      await expect(
        bookingsService.getTicketQr('missing-id', ownerUser),
      ).rejects.toThrow(new NotFoundException('Booking not found'));
    });

    it('should throw ForbiddenException (403) for non-owner non-admin', async () => {
      bookingRepository.findOne.mockResolvedValue({
        id: 'booking-1',
        userId: ownerUser.sub,
        status: BookingStatus.CONFIRMED,
      } as Booking);

      await expect(
        bookingsService.getTicketQr('booking-1', otherUser),
      ).rejects.toThrow(
        new ForbiddenException('You do not have access to this booking'),
      );
    });

    it('should throw BadRequestException (400) when booking is not CONFIRMED', async () => {
      bookingRepository.findOne.mockResolvedValue({
        id: 'booking-1',
        userId: ownerUser.sub,
        status: BookingStatus.PENDING,
      } as Booking);

      await expect(
        bookingsService.getTicketQr('booking-1', ownerUser),
      ).rejects.toThrow(
        new BadRequestException(
          'Only confirmed bookings have a ticket QR code (current status: PENDING)',
        ),
      );
    });
  });

  describe('checkIn', () => {
    const validTicketCode = 'TKT-VALID123-ABC';
    const validQrToken = signTicketCode(validTicketCode, QR_SECRET);
    const futureEndDate = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);

    it('should reject invalid or tampered QR token before querying PostgreSQL', async () => {
      const tampered = `${validTicketCode}.tampered_signature`;

      await expect(
        bookingsService.checkIn(tampered, organizerUser),
      ).rejects.toThrow(
        new BadRequestException('Invalid or tampered QR ticket token'),
      );

      await expect(
        bookingsService.checkIn('no-dot-token', organizerUser),
      ).rejects.toThrow(
        new BadRequestException('Invalid or tampered QR ticket token'),
      );

      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('should verify signature, lock booking, and check in as event owner ORGANIZER', async () => {
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        eventId: 'event-1',
        ticketTierId: 'tier-1',
        quantity: 2,
        status: BookingStatus.CONFIRMED,
        ticketCode: validTicketCode,
        checkedInAt: null,
        checkedInBy: null,
      } as Booking;

      const event = {
        id: 'event-1',
        title: 'Tech Summit',
        organizerId: organizerUser.sub,
        status: EventStatus.PUBLISHED,
        startDate: futureDate,
        endDate: futureEndDate,
      } as Event;

      const { manager, bookingQb } = createManagerMock({ booking, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));
      bookingRepository.findOne.mockResolvedValue({
        ...booking,
        ticketTier: { id: 'tier-1', name: 'VIP' },
        user: {
          id: ownerUser.sub,
          fullName: 'Test Attendee',
          email: ownerUser.email,
        },
      });

      const result = await bookingsService.checkIn(validQrToken, organizerUser);

      expect(bookingQb.setLock).toHaveBeenCalledWith('pessimistic_write');
      expect(booking.checkedInAt).toBeInstanceOf(Date);
      expect(booking.checkedInBy).toBe(organizerUser.sub);
      expect(result).toMatchObject({
        bookingId: 'booking-1',
        ticketCode: validTicketCode,
        quantity: 2,
        status: BookingStatus.CONFIRMED,
        checkedInBy: organizerUser.sub,
        ticketTier: { id: 'tier-1', name: 'VIP' },
        attendee: {
          id: ownerUser.sub,
          fullName: 'Test Attendee',
          email: ownerUser.email,
        },
      });
    });

    it('should allow ADMIN to check in a booking for any organizer event', async () => {
      const booking = {
        id: 'booking-1',
        userId: ownerUser.sub,
        eventId: 'event-1',
        quantity: 1,
        status: BookingStatus.CONFIRMED,
        ticketCode: validTicketCode,
        checkedInAt: null,
      } as Booking;

      const event = {
        id: 'event-1',
        title: 'Tech Summit',
        organizerId: organizerUser.sub,
        status: EventStatus.PUBLISHED,
        startDate: futureDate,
        endDate: futureEndDate,
      } as Event;

      const { manager } = createManagerMock({ booking, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));
      bookingRepository.findOne.mockResolvedValue(null);

      const result = await bookingsService.checkIn(validQrToken, adminUser);

      expect(result.checkedInBy).toBe(adminUser.sub);
      expect(result.checkedInAt).toBeInstanceOf(Date);
    });

    it('should throw ForbiddenException (403) when a different organizer owns the event', async () => {
      const booking = {
        id: 'booking-1',
        eventId: 'event-1',
        status: BookingStatus.CONFIRMED,
        ticketCode: validTicketCode,
      } as Booking;

      const event = {
        id: 'event-1',
        organizerId: organizerUser.sub,
        status: EventStatus.PUBLISHED,
        endDate: futureEndDate,
      } as Event;

      const { manager } = createManagerMock({ booking, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      await expect(
        bookingsService.checkIn(validQrToken, otherOrganizerUser),
      ).rejects.toThrow(
        new ForbiddenException(
          'You do not have permission to check in tickets for this event',
        ),
      );
    });

    it('should throw ConflictException (409) when booking is already checked in', async () => {
      const checkedInAt = new Date('2026-12-01T12:00:00.000Z');
      const booking = {
        id: 'booking-1',
        eventId: 'event-1',
        status: BookingStatus.CONFIRMED,
        ticketCode: validTicketCode,
        checkedInAt,
      } as Booking;

      const event = {
        id: 'event-1',
        organizerId: organizerUser.sub,
        status: EventStatus.PUBLISHED,
        endDate: futureEndDate,
      } as Event;

      const { manager } = createManagerMock({ booking, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      await expect(
        bookingsService.checkIn(validQrToken, organizerUser),
      ).rejects.toThrow(
        new ConflictException(
          `Booking was already checked in at ${checkedInAt.toISOString()}`,
        ),
      );
    });

    it('should throw BadRequestException (400) when event has already ended', async () => {
      const booking = {
        id: 'booking-1',
        eventId: 'event-1',
        status: BookingStatus.CONFIRMED,
        ticketCode: validTicketCode,
        checkedInAt: null,
      } as Booking;

      const event = {
        id: 'event-1',
        organizerId: organizerUser.sub,
        status: EventStatus.PUBLISHED,
        endDate: new Date(Date.now() - 60_000),
      } as Event;

      const { manager } = createManagerMock({ booking, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      await expect(
        bookingsService.checkIn(validQrToken, organizerUser),
      ).rejects.toThrow(
        new BadRequestException('Cannot check in after the event has ended'),
      );
    });

    it('should throw BadRequestException (400) when booking is not CONFIRMED', async () => {
      const booking = {
        id: 'booking-1',
        eventId: 'event-1',
        status: BookingStatus.PENDING,
        ticketCode: validTicketCode,
        checkedInAt: null,
      } as Booking;

      const event = {
        id: 'event-1',
        organizerId: organizerUser.sub,
        status: EventStatus.PUBLISHED,
        endDate: futureEndDate,
      } as Event;

      const { manager } = createManagerMock({ booking, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      await expect(
        bookingsService.checkIn(validQrToken, organizerUser),
      ).rejects.toThrow(
        new BadRequestException('Cannot check in a booking with status PENDING'),
      );
    });

    it('should throw BadRequestException (400) when event is not PUBLISHED', async () => {
      const booking = {
        id: 'booking-1',
        eventId: 'event-1',
        status: BookingStatus.CONFIRMED,
        ticketCode: validTicketCode,
        checkedInAt: null,
      } as Booking;

      const event = {
        id: 'event-1',
        organizerId: organizerUser.sub,
        status: EventStatus.CANCELLED,
        endDate: futureEndDate,
      } as Event;

      const { manager } = createManagerMock({ booking, event });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      await expect(
        bookingsService.checkIn(validQrToken, organizerUser),
      ).rejects.toThrow(
        new BadRequestException(
          'Cannot check in tickets for an event that is not published',
        ),
      );
    });

    it('should throw NotFoundException (404) when booking does not exist in database', async () => {
      const { manager } = createManagerMock({ booking: null });
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      await expect(
        bookingsService.checkIn(validQrToken, organizerUser),
      ).rejects.toThrow(new NotFoundException('Booking not found'));
    });
  });
});
