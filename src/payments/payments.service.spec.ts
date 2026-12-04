import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingStatus } from '../common/enums/booking-status.enum';
import { PaymentStatus } from '../common/enums/payment-status.enum';
import { TicketTier } from '../events/entities/ticket-tier.entity';
import { MailService } from '../mail/mail.service';
import { PaymentsService } from './payments.service';

const mockStripe = {
  paymentIntents: {
    create: jest.fn(),
    retrieve: jest.fn(),
    cancel: jest.fn(),
  },
  refunds: {
    create: jest.fn(),
  },
  webhooks: {
    constructEvent: jest.fn(),
  },
};

jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => mockStripe),
}));

describe('PaymentsService', () => {
  let paymentsService: PaymentsService;
  let bookingRepository: jest.Mocked<Repository<Booking>>;
  let dataSource: { transaction: jest.Mock };
  let mailService: {
    enqueueBookingConfirmation: jest.Mock;
    enqueueBookingCancellation: jest.Mock;
  };

  const futureExpiry = new Date(Date.now() + 10 * 60 * 1000);

  beforeEach(async () => {
    dataSource = {
      transaction: jest.fn(),
    };
    mailService = {
      enqueueBookingConfirmation: jest.fn().mockResolvedValue(undefined),
      enqueueBookingCancellation: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        {
          provide: ConfigService,
          useValue: {
            getOrThrow: jest.fn((key: string) => {
              if (key === 'STRIPE_SECRET_KEY') return 'sk_test_mock';
              if (key === 'STRIPE_WEBHOOK_SECRET') return 'whsec_mock';
              throw new Error(`Missing key: ${key}`);
            }),
          },
        },
        {
          provide: getRepositoryToken(Booking),
          useValue: {
            findOne: jest.fn(),
            save: jest.fn(),
          },
        },
        {
          provide: DataSource,
          useValue: dataSource,
        },
        {
          provide: MailService,
          useValue: mailService,
        },
      ],
    }).compile();

    paymentsService = module.get<PaymentsService>(PaymentsService);
    bookingRepository = module.get(getRepositoryToken(Booking));
    jest.clearAllMocks();
  });

  describe('createPaymentIntent', () => {
    it('should create a Stripe PaymentIntent in cents and save stripePaymentIntentId', async () => {
      const booking = {
        id: 'booking-1',
        userId: 'user-1',
        eventId: 'event-1',
        ticketCode: 'TKT-ABC123',
        totalAmount: 49.99,
        status: BookingStatus.PENDING,
        expiresAt: futureExpiry,
      } as Booking;

      bookingRepository.findOne.mockResolvedValue(booking);
      bookingRepository.save.mockResolvedValue(booking);
      mockStripe.paymentIntents.create.mockResolvedValue({
        id: 'pi_new_123',
        client_secret: 'pi_new_123_secret',
        currency: 'usd',
      });

      const result = await paymentsService.createPaymentIntent(
        'user-1',
        'booking-1',
      );

      expect(mockStripe.paymentIntents.create).toHaveBeenCalledWith({
        amount: 4999,
        currency: 'usd',
        automatic_payment_methods: {
          enabled: true,
          allow_redirects: 'never',
        },
        metadata: {
          bookingId: 'booking-1',
          userId: 'user-1',
          eventId: 'event-1',
          ticketCode: 'TKT-ABC123',
        },
      });
      expect(booking.stripePaymentIntentId).toBe('pi_new_123');
      expect(bookingRepository.save).toHaveBeenCalledWith(booking);
      expect(result).toEqual({
        paymentIntentId: 'pi_new_123',
        clientSecret: 'pi_new_123_secret',
        amount: 49.99,
        currency: 'usd',
      });
    });

    it('should reuse an existing incomplete PaymentIntent on the booking', async () => {
      const booking = {
        id: 'booking-1',
        userId: 'user-1',
        totalAmount: 100,
        status: BookingStatus.PENDING,
        expiresAt: futureExpiry,
        stripePaymentIntentId: 'pi_existing_123',
      } as Booking;

      bookingRepository.findOne.mockResolvedValue(booking);
      mockStripe.paymentIntents.retrieve.mockResolvedValue({
        id: 'pi_existing_123',
        client_secret: 'pi_existing_secret',
        status: 'requires_payment_method',
        currency: 'usd',
      });

      const result = await paymentsService.createPaymentIntent(
        'user-1',
        'booking-1',
      );

      expect(mockStripe.paymentIntents.create).not.toHaveBeenCalled();
      expect(result).toEqual({
        paymentIntentId: 'pi_existing_123',
        clientSecret: 'pi_existing_secret',
        amount: 100,
        currency: 'usd',
      });
    });

    it('should throw NotFoundException (404) if booking does not exist', async () => {
      bookingRepository.findOne.mockResolvedValue(null);

      await expect(
        paymentsService.createPaymentIntent('user-1', 'missing-booking'),
      ).rejects.toThrow(new NotFoundException('Booking not found'));
    });

    it('should throw ForbiddenException (403) if booking belongs to another user', async () => {
      bookingRepository.findOne.mockResolvedValue({
        id: 'booking-1',
        userId: 'other-user',
        status: BookingStatus.PENDING,
        expiresAt: futureExpiry,
      } as Booking);

      await expect(
        paymentsService.createPaymentIntent('user-1', 'booking-1'),
      ).rejects.toThrow(
        new ForbiddenException('You do not have access to this booking'),
      );
    });

    it('should throw BadRequestException (400) if booking is not PENDING', async () => {
      bookingRepository.findOne.mockResolvedValue({
        id: 'booking-1',
        userId: 'user-1',
        status: BookingStatus.CONFIRMED,
        expiresAt: futureExpiry,
      } as Booking);

      await expect(
        paymentsService.createPaymentIntent('user-1', 'booking-1'),
      ).rejects.toThrow(
        new BadRequestException(
          'Cannot pay for a booking with status CONFIRMED',
        ),
      );
    });
  });

  describe('handleWebhook', () => {
    it('should throw BadRequestException (400) when webhook signature verification fails', async () => {
      mockStripe.webhooks.constructEvent.mockImplementation(() => {
        throw new Error('No signatures found matching the expected signature');
      });

      await expect(
        paymentsService.handleWebhook(Buffer.from('{}'), 'bad_signature'),
      ).rejects.toThrow(
        new BadRequestException(
          'Webhook Error: No signatures found matching the expected signature',
        ),
      );
    });

    it('should confirm a PENDING booking on payment_intent.succeeded', async () => {
      const booking = {
        id: 'booking-1',
        status: BookingStatus.PENDING,
        stripePaymentIntentId: undefined,
      } as Booking;

      const qb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(booking),
      };
      const manager = {
        createQueryBuilder: jest.fn().mockReturnValue(qb),
        save: jest.fn(async (b: Booking) => b),
      };
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      mockStripe.webhooks.constructEvent.mockReturnValue({
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: 'pi_succeeded_123',
            metadata: { bookingId: 'booking-1' },
          },
        },
      });

      const result = await paymentsService.handleWebhook(
        Buffer.from('payload'),
        'valid_sig',
      );

      expect(result).toEqual({ received: true });
      expect(qb.setLock).toHaveBeenCalledWith('pessimistic_write');
      expect(booking.status).toBe(BookingStatus.CONFIRMED);
      expect(booking.paymentStatus).toBe(PaymentStatus.SUCCEEDED);
      expect(booking.stripePaymentIntentId).toBe('pi_succeeded_123');
      expect(manager.save).toHaveBeenCalledWith(booking);
      expect(mailService.enqueueBookingConfirmation).toHaveBeenCalledTimes(1);
      expect(mailService.enqueueBookingConfirmation).toHaveBeenCalledWith(
        'booking-1',
      );
    });

    it('should be idempotent when booking is already CONFIRMED', async () => {
      const booking = {
        id: 'booking-1',
        status: BookingStatus.CONFIRMED,
        stripePaymentIntentId: 'pi_succeeded_123',
      } as Booking;

      const qb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(booking),
      };
      const manager = {
        createQueryBuilder: jest.fn().mockReturnValue(qb),
        save: jest.fn(),
      };
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      mockStripe.webhooks.constructEvent.mockReturnValue({
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: 'pi_succeeded_123',
            metadata: { bookingId: 'booking-1' },
          },
        },
      });

      const result = await paymentsService.handleWebhook(
        Buffer.from('payload'),
        'valid_sig',
      );

      expect(result).toEqual({ received: true });
      expect(manager.save).not.toHaveBeenCalled();
      expect(mailService.enqueueBookingConfirmation).not.toHaveBeenCalled();
    });

    it('should auto-refund when payment_intent.succeeded arrives for an EXPIRED or CANCELLED booking (Layer 2)', async () => {
      const booking = {
        id: 'booking-expired',
        status: BookingStatus.EXPIRED,
        paymentStatus: null,
        stripePaymentIntentId: undefined,
        stripeRefundId: null,
        refundedAt: null,
      } as Booking;

      const qb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(booking),
      };
      const manager = {
        createQueryBuilder: jest.fn().mockReturnValue(qb),
        save: jest.fn(async (b: Booking) => b),
      };
      dataSource.transaction.mockImplementation((cb) => cb(manager));
      mockStripe.refunds.create.mockResolvedValue({ id: 're_auto_123' });

      mockStripe.webhooks.constructEvent.mockReturnValue({
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: 'pi_late_123',
            metadata: { bookingId: 'booking-expired' },
          },
        },
      });

      const result = await paymentsService.handleWebhook(
        Buffer.from('payload'),
        'valid_sig',
      );

      expect(result).toEqual({ received: true });
      expect(mockStripe.refunds.create).toHaveBeenCalledWith(
        { payment_intent: 'pi_late_123' },
        { idempotencyKey: 'auto-refund-booking-expired' },
      );
      expect(booking.status).toBe(BookingStatus.EXPIRED);
      expect(booking.paymentStatus).toBe(PaymentStatus.REFUNDED);
      expect(booking.stripeRefundId).toBe('re_auto_123');
      expect(booking.refundedAt).toBeInstanceOf(Date);
      expect(mailService.enqueueBookingConfirmation).not.toHaveBeenCalled();
      expect(mailService.enqueueBookingCancellation).toHaveBeenCalledWith(
        'booking-expired',
        { isRefunded: true },
      );
    });

    it('should cancel CONFIRMED booking, restore inventory, and enqueue email on full charge.refunded webhook', async () => {
      const booking = {
        id: 'booking-1',
        ticketTierId: 'tier-1',
        quantity: 2,
        status: BookingStatus.CONFIRMED,
        paymentStatus: PaymentStatus.SUCCEEDED,
        stripePaymentIntentId: 'pi_123',
        stripeRefundId: null,
        cancelledAt: null,
        refundedAt: null,
      } as Booking;

      const tier = {
        id: 'tier-1',
        availableQuantity: 8,
      } as TicketTier;

      const bookingQb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(booking),
      };
      const tierQb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(tier),
      };
      const manager = {
        createQueryBuilder: jest.fn((entity: unknown) => {
          if (entity === Booking) return bookingQb;
          if (entity === TicketTier) return tierQb;
          throw new Error('Unexpected entity');
        }),
        save: jest.fn(async (e: unknown) => e),
      };
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      mockStripe.webhooks.constructEvent.mockReturnValue({
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_123',
            refunded: true,
            amount: 10000,
            amount_refunded: 10000,
            payment_intent: 'pi_123',
            refunds: { data: [{ id: 're_dash_123' }] },
          },
        },
      });

      const result = await paymentsService.handleWebhook(
        Buffer.from('payload'),
        'valid_sig',
      );

      expect(result).toEqual({ received: true });
      expect(tier.availableQuantity).toBe(10);
      expect(booking.status).toBe(BookingStatus.CANCELLED);
      expect(booking.paymentStatus).toBe(PaymentStatus.REFUNDED);
      expect(booking.stripeRefundId).toBe('re_dash_123');
      expect(mailService.enqueueBookingCancellation).toHaveBeenCalledWith(
        'booking-1',
        { isRefunded: true },
      );
    });

    it('should backfill refund metadata on EXPIRED/CANCELLED booking without restoring inventory or sending duplicate email', async () => {
      const booking = {
        id: 'booking-expired',
        ticketTierId: 'tier-1',
        quantity: 2,
        status: BookingStatus.EXPIRED,
        paymentStatus: PaymentStatus.SUCCEEDED,
        stripePaymentIntentId: 'pi_123',
        stripeRefundId: null,
        refundedAt: null,
      } as Booking;

      const bookingQb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(booking),
      };
      const manager = {
        createQueryBuilder: jest.fn().mockReturnValue(bookingQb),
        save: jest.fn(async (e: unknown) => e),
      };
      dataSource.transaction.mockImplementation((cb) => cb(manager));

      mockStripe.webhooks.constructEvent.mockReturnValue({
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_123',
            refunded: true,
            amount: 10000,
            amount_refunded: 10000,
            payment_intent: 'pi_123',
            refunds: { data: [{ id: 're_auto_123' }] },
          },
        },
      });

      await paymentsService.handleWebhook(Buffer.from('payload'), 'valid_sig');

      expect(booking.status).toBe(BookingStatus.EXPIRED);
      expect(booking.paymentStatus).toBe(PaymentStatus.REFUNDED);
      expect(booking.stripeRefundId).toBe('re_auto_123');
      expect(mailService.enqueueBookingCancellation).not.toHaveBeenCalled();
    });

    it('should ignore partial charge.refunded webhook events', async () => {
      mockStripe.webhooks.constructEvent.mockReturnValue({
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_partial',
            refunded: false,
            amount: 10000,
            amount_refunded: 4000,
            payment_intent: 'pi_123',
          },
        },
      });

      const result = await paymentsService.handleWebhook(
        Buffer.from('payload'),
        'valid_sig',
      );

      expect(result).toEqual({ received: true });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  describe('cancelPaymentIntent & createRefund', () => {
    it('should cancel a pending PaymentIntent', async () => {
      mockStripe.paymentIntents.cancel.mockResolvedValue({
        id: 'pi_123',
        status: 'canceled',
      });

      const res = await paymentsService.cancelPaymentIntent('pi_123');
      expect(res).toBe('cancelled');
    });

    it('should return already_succeeded when PaymentIntent succeeded concurrently', async () => {
      mockStripe.paymentIntents.cancel.mockRejectedValue(
        new Error('payment_intent_unexpected_state'),
      );
      mockStripe.paymentIntents.retrieve.mockResolvedValue({
        id: 'pi_123',
        status: 'succeeded',
      });

      const res = await paymentsService.cancelPaymentIntent('pi_123');
      expect(res).toBe('already_succeeded');
    });

    it('should create Stripe refund with idempotency key and throw BadGatewayException on Stripe error', async () => {
      mockStripe.refunds.create.mockResolvedValueOnce({ id: 're_123' });

      const refund = await paymentsService.createRefund(
        'pi_123',
        'refund-booking-1',
      );
      expect(refund).toEqual({ refundId: 're_123' });
      expect(mockStripe.refunds.create).toHaveBeenCalledWith(
        { payment_intent: 'pi_123' },
        { idempotencyKey: 'refund-booking-1' },
      );

      mockStripe.refunds.create.mockRejectedValueOnce(new Error('Stripe down'));
      await expect(
        paymentsService.createRefund('pi_123', 'refund-booking-1'),
      ).rejects.toThrow(
        new BadGatewayException('Failed to process refund with Stripe'),
      );
    });
  });
});
