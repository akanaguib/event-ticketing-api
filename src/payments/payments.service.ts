import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import Stripe from 'stripe';
import { DataSource, Repository } from 'typeorm';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingStatus } from '../common/enums/booking-status.enum';
import { PaymentStatus } from '../common/enums/payment-status.enum';
import { TicketTier } from '../events/entities/ticket-tier.entity';
import { MailService } from '../mail/mail.service';

@Injectable()
export class PaymentsService {
  private readonly stripe: Stripe;
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly configService: ConfigService,
    @InjectRepository(Booking)
    private readonly bookingRepository: Repository<Booking>,
    private readonly dataSource: DataSource,
    private readonly mailService: MailService,
  ) {
    const secretKey = this.configService.getOrThrow<string>('STRIPE_SECRET_KEY');
    this.stripe = new Stripe(secretKey);
  }

  async createPaymentIntent(userId: string, bookingId: string) {
    const booking = await this.bookingRepository.findOne({
      where: { id: bookingId },
      relations: { event: true, ticketTier: true },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    if (booking.userId !== userId) {
      throw new ForbiddenException('You do not have access to this booking');
    }

    if (booking.status !== BookingStatus.PENDING) {
      throw new BadRequestException(
        `Cannot pay for a booking with status ${booking.status}`,
      );
    }

    if (new Date(booking.expiresAt) <= new Date()) {
      throw new BadRequestException('Booking reservation has expired');
    }

    // Reuse existing PaymentIntent if already created for this pending booking
    if (booking.stripePaymentIntentId) {
      const existingIntent = await this.stripe.paymentIntents.retrieve(
        booking.stripePaymentIntentId,
      );

      if (
        existingIntent.status === 'requires_payment_method' ||
        existingIntent.status === 'requires_confirmation' ||
        existingIntent.status === 'requires_action'
      ) {
        return {
          paymentIntentId: existingIntent.id,
          clientSecret: existingIntent.client_secret,
          amount: booking.totalAmount,
          currency: existingIntent.currency,
        };
      }
    }

    const paymentIntent = await this.stripe.paymentIntents.create({
      amount: Math.round(booking.totalAmount * 100), // Convert to cents
      currency: 'usd',
      automatic_payment_methods: {
        enabled: true,
        allow_redirects: 'never',
      },
      metadata: {
        bookingId: booking.id,
        userId: booking.userId,
        eventId: booking.eventId,
        ticketCode: booking.ticketCode,
      },
    });

    booking.stripePaymentIntentId = paymentIntent.id;
    await this.bookingRepository.save(booking);

    return {
      paymentIntentId: paymentIntent.id,
      clientSecret: paymentIntent.client_secret,
      amount: booking.totalAmount,
      currency: paymentIntent.currency,
    };
  }

  async handleWebhook(rawBody: Buffer, signature: string) {
    const webhookSecret = this.configService.getOrThrow<string>(
      'STRIPE_WEBHOOK_SECRET',
    );

    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(
        rawBody,
        signature,
        webhookSecret,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid signature';
      this.logger.warn(`Webhook signature verification failed: ${message}`);
      throw new BadRequestException(`Webhook Error: ${message}`);
    }

    if (event.type === 'payment_intent.succeeded') {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;
      await this.confirmBookingPayment(paymentIntent);
    } else if (event.type === 'payment_intent.payment_failed') {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;
      this.logger.warn(
        `Payment failed for PaymentIntent ${paymentIntent.id} (Booking: ${paymentIntent.metadata?.bookingId ?? 'unknown'})`,
      );
    } else if (event.type === 'charge.refunded') {
      const charge = event.data.object as Stripe.Charge;
      await this.handleChargeRefunded(charge);
    }

    return { received: true };
  }

  async cancelPaymentIntent(
    paymentIntentId: string,
  ): Promise<'cancelled' | 'already_succeeded'> {
    try {
      const intent = await this.stripe.paymentIntents.cancel(paymentIntentId);
      if (intent.status === 'succeeded') {
        return 'already_succeeded';
      }
      return 'cancelled';
    } catch (err) {
      try {
        const existing =
          await this.stripe.paymentIntents.retrieve(paymentIntentId);
        if (existing.status === 'succeeded') {
          return 'already_succeeded';
        }
        if (existing.status === 'canceled') {
          return 'cancelled';
        }
      } catch (retrieveErr) {
        this.logger.error(
          `Failed to retrieve PaymentIntent ${paymentIntentId} after cancel error`,
          retrieveErr instanceof Error ? retrieveErr.stack : undefined,
        );
      }

      this.logger.error(
        `Failed to cancel PaymentIntent ${paymentIntentId}`,
        err instanceof Error ? err.stack : undefined,
      );
      throw new BadGatewayException(
        'Failed to cancel pending payment with Stripe',
      );
    }
  }

  async createRefund(
    paymentIntentId: string,
    idempotencyKey: string,
  ): Promise<{ refundId: string }> {
    try {
      const refund = await this.stripe.refunds.create(
        { payment_intent: paymentIntentId },
        { idempotencyKey },
      );
      return { refundId: refund.id };
    } catch (err) {
      this.logger.error(
        `Failed to create Stripe refund for PaymentIntent ${paymentIntentId}`,
        err instanceof Error ? err.stack : undefined,
      );
      throw new BadGatewayException('Failed to process refund with Stripe');
    }
  }

  private async confirmBookingPayment(paymentIntent: Stripe.PaymentIntent) {
    const bookingId = paymentIntent.metadata?.bookingId;

    const outcome = await this.dataSource.transaction(
      async (
        manager,
      ): Promise<
        | { action: 'none' }
        | { action: 'confirmed'; bookingId: string }
        | {
            action: 'auto_refund';
            bookingId: string;
            paymentIntentId: string;
          }
      > => {
        const query = manager
          .createQueryBuilder(Booking, 'booking')
          .setLock('pessimistic_write');

        if (bookingId) {
          query.where('booking.id = :bookingId', { bookingId });
        } else {
          query.where('booking.stripePaymentIntentId = :piId', {
            piId: paymentIntent.id,
          });
        }

        const booking = await query.getOne();

        if (!booking) {
          this.logger.warn(
            `No booking found for succeeded PaymentIntent ${paymentIntent.id}`,
          );
          return { action: 'none' };
        }

        // Idempotency: ignore duplicate webhook deliveries
        if (booking.status === BookingStatus.CONFIRMED) {
          return { action: 'none' };
        }

        if (booking.status === BookingStatus.PENDING) {
          booking.status = BookingStatus.CONFIRMED;
          booking.paymentStatus = PaymentStatus.SUCCEEDED;
          booking.stripePaymentIntentId = paymentIntent.id;
          await manager.save(booking);

          this.logger.log(
            `Booking ${booking.id} confirmed via PaymentIntent ${paymentIntent.id}`,
          );

          return { action: 'confirmed', bookingId: booking.id };
        }

        // Layer 2 safety net: booking was already CANCELLED or EXPIRED before payment arrived
        if (booking.paymentStatus === PaymentStatus.REFUNDED) {
          return { action: 'none' };
        }

        booking.stripePaymentIntentId = paymentIntent.id;
        booking.paymentStatus = PaymentStatus.SUCCEEDED;
        await manager.save(booking);

        this.logger.warn(
          `PaymentIntent ${paymentIntent.id} succeeded for ${booking.status} booking ${booking.id}; triggering automatic refund`,
        );

        return {
          action: 'auto_refund',
          bookingId: booking.id,
          paymentIntentId: paymentIntent.id,
        };
      },
    );

    if (outcome.action === 'confirmed') {
      await this.mailService.enqueueBookingConfirmation(outcome.bookingId);
      return;
    }

    if (outcome.action === 'auto_refund') {
      const { refundId } = await this.createRefund(
        outcome.paymentIntentId,
        `auto-refund-${outcome.bookingId}`,
      );

      await this.dataSource.transaction(async (manager) => {
        const booking = await manager
          .createQueryBuilder(Booking, 'booking')
          .setLock('pessimistic_write')
          .where('booking.id = :id', { id: outcome.bookingId })
          .getOne();

        if (!booking || booking.paymentStatus === PaymentStatus.REFUNDED) {
          return;
        }

        booking.paymentStatus = PaymentStatus.REFUNDED;
        booking.stripeRefundId = booking.stripeRefundId ?? refundId;
        booking.refundedAt = booking.refundedAt ?? new Date();
        await manager.save(booking);
      });

      await this.mailService.enqueueBookingCancellation(outcome.bookingId, {
        isRefunded: true,
      });
    }
  }

  private async handleChargeRefunded(charge: Stripe.Charge) {
    if (!charge.refunded || charge.amount_refunded < charge.amount) {
      this.logger.warn(
        `Ignoring partial or incomplete refund for charge ${charge.id} (${charge.amount_refunded}/${charge.amount})`,
      );
      return;
    }

    const paymentIntentId =
      typeof charge.payment_intent === 'string'
        ? charge.payment_intent
        : charge.payment_intent?.id;

    if (!paymentIntentId) {
      this.logger.warn(
        `Received charge.refunded webhook for charge ${charge.id} without a PaymentIntent ID`,
      );
      return;
    }

    const refundId = charge.refunds?.data?.[0]?.id ?? null;

    const cancelledBookingId = await this.dataSource.transaction(
      async (manager): Promise<string | null> => {
        const booking = await manager
          .createQueryBuilder(Booking, 'booking')
          .setLock('pessimistic_write')
          .where('booking.stripePaymentIntentId = :piId', {
            piId: paymentIntentId,
          })
          .getOne();

        if (!booking) {
          this.logger.warn(
            `No booking found for refunded PaymentIntent ${paymentIntentId}`,
          );
          return null;
        }

        if (booking.status === BookingStatus.CONFIRMED) {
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
          booking.paymentStatus = PaymentStatus.REFUNDED;
          booking.stripeRefundId = refundId ?? booking.stripeRefundId ?? null;
          booking.cancelledAt = booking.cancelledAt ?? now;
          booking.refundedAt = booking.refundedAt ?? now;
          await manager.save(booking);

          this.logger.log(
            `Booking ${booking.id} cancelled and inventory restored via charge.refunded webhook`,
          );
          return booking.id;
        }

        if (
          booking.status === BookingStatus.CANCELLED ||
          booking.status === BookingStatus.EXPIRED
        ) {
          const needsMetadataBackfill =
            booking.paymentStatus !== PaymentStatus.REFUNDED ||
            (!booking.stripeRefundId && Boolean(refundId)) ||
            !booking.refundedAt;

          if (needsMetadataBackfill) {
            booking.paymentStatus = PaymentStatus.REFUNDED;
            booking.stripeRefundId = booking.stripeRefundId ?? refundId;
            booking.refundedAt = booking.refundedAt ?? new Date();
            await manager.save(booking);
          }

          return null;
        }

        this.logger.warn(
          `Received charge.refunded webhook for booking ${booking.id} with unexpected status ${booking.status}`,
        );
        return null;
      },
    );

    if (cancelledBookingId) {
      await this.mailService.enqueueBookingCancellation(cancelledBookingId, {
        isRefunded: true,
      });
    }
  }
}
