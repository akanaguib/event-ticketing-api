import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingStatus } from '../common/enums/booking-status.enum';
import { PaymentStatus } from '../common/enums/payment-status.enum';
import { MailProcessor } from './mail.processor';
import {
  MailService,
  SEND_BOOKING_CANCELLATION_JOB,
  SEND_BOOKING_CONFIRMATION_JOB,
  type BookingMailJobData,
} from './mail.service';

describe('MailProcessor', () => {
  const QR_SECRET = 'processor_test_qr_secret';
  let mailProcessor: MailProcessor;
  let bookingRepository: { findOne: jest.Mock };
  let mailService: {
    sendBookingConfirmationEmail: jest.Mock;
    sendBookingCancellationEmail: jest.Mock;
  };

  beforeEach(async () => {
    bookingRepository = {
      findOne: jest.fn(),
    };
    mailService = {
      sendBookingConfirmationEmail: jest.fn(),
      sendBookingCancellationEmail: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MailProcessor,
        {
          provide: getRepositoryToken(Booking),
          useValue: bookingRepository,
        },
        {
          provide: ConfigService,
          useValue: {
            getOrThrow: jest.fn((key: string) => {
              if (key === 'QR_SIGNING_SECRET') return QR_SECRET;
              throw new Error(`Unexpected key: ${key}`);
            }),
          },
        },
        {
          provide: MailService,
          useValue: mailService,
        },
      ],
    }).compile();

    mailProcessor = module.get(MailProcessor);
  });

  it('should ignore jobs with unexpected names', async () => {
    await mailProcessor.process({
      name: 'other-job',
      data: { bookingId: 'booking-1' },
    } as Job<BookingMailJobData>);

    expect(bookingRepository.findOne).not.toHaveBeenCalled();
  });

  it('should skip confirmation if booking is missing or not CONFIRMED', async () => {
    bookingRepository.findOne.mockResolvedValueOnce(null);
    await mailProcessor.process({
      name: SEND_BOOKING_CONFIRMATION_JOB,
      data: { bookingId: 'missing-id' },
    } as Job<BookingMailJobData>);

    bookingRepository.findOne.mockResolvedValueOnce({
      id: 'booking-2',
      status: BookingStatus.CANCELLED,
      user: { email: 'a@b.com', fullName: 'A' },
      event: { title: 'E' },
      ticketTier: { name: 'GA' },
    });
    await mailProcessor.process({
      name: SEND_BOOKING_CONFIRMATION_JOB,
      data: { bookingId: 'booking-2' },
    } as Job<BookingMailJobData>);

    expect(mailService.sendBookingConfirmationEmail).not.toHaveBeenCalled();
  });

  it('should generate QR PNG buffer and send escaped confirmation email for CONFIRMED booking', async () => {
    bookingRepository.findOne.mockResolvedValue({
      id: 'booking-1',
      status: BookingStatus.CONFIRMED,
      quantity: 2,
      totalAmount: 150,
      ticketCode: 'TKT-ABC123-XYZ',
      user: {
        email: 'jane@example.com',
        fullName: 'Jane <Doe>',
      },
      event: {
        title: 'Cairo Tech Summit',
        venue: 'CICC',
        city: 'Cairo',
        startDate: new Date('2026-12-10T18:00:00.000Z'),
        endDate: new Date('2026-12-10T22:00:00.000Z'),
      },
      ticketTier: {
        name: 'VIP Pass',
      },
    });

    await mailProcessor.process({
      name: SEND_BOOKING_CONFIRMATION_JOB,
      data: { bookingId: 'booking-1' },
    } as Job<BookingMailJobData>);

    expect(mailService.sendBookingConfirmationEmail).toHaveBeenCalledWith({
      to: 'jane@example.com',
      subject: 'Your Tickets for Cairo Tech Summit — TKT-ABC123-XYZ',
      html: expect.stringContaining('src="cid:ticket-qr"'),
      text: expect.stringContaining('Ticket Code: TKT-ABC123-XYZ'),
      qrBuffer: expect.any(Buffer),
    });

    const sentPayload =
      mailService.sendBookingConfirmationEmail.mock.calls[0][0];
    expect(sentPayload.html).toContain('Jane &lt;Doe&gt;');
    expect(sentPayload.html).toContain('$150.00');
    expect(sentPayload.html).toContain('VIP Pass');
  });

  it('should send unpaid cancellation notice for cancelled PENDING booking', async () => {
    bookingRepository.findOne.mockResolvedValue({
      id: 'booking-1',
      status: BookingStatus.CANCELLED,
      paymentStatus: null,
      quantity: 1,
      totalAmount: 50,
      ticketCode: 'TKT-PENDING-1',
      user: {
        email: 'jane@example.com',
        fullName: 'Jane Doe',
      },
      event: {
        title: 'Cairo Tech Summit',
        venue: 'CICC',
        city: 'Cairo',
        startDate: new Date('2026-12-10T18:00:00.000Z'),
        endDate: new Date('2026-12-10T22:00:00.000Z'),
      },
      ticketTier: {
        name: 'General',
      },
    });

    await mailProcessor.process({
      name: SEND_BOOKING_CANCELLATION_JOB,
      data: { bookingId: 'booking-1' },
    } as Job<BookingMailJobData>);

    expect(mailService.sendBookingCancellationEmail).toHaveBeenCalledWith({
      to: 'jane@example.com',
      subject:
        'Booking Reservation Cancelled — Cairo Tech Summit (TKT-PENDING-1)',
      html: expect.stringContaining('No payment was captured'),
      text: expect.stringContaining('Payment Status: No charge captured'),
    });
  });

  it('should send refund receipt for CANCELLED or EXPIRED auto-refunded booking', async () => {
    bookingRepository.findOne.mockResolvedValue({
      id: 'booking-2',
      status: BookingStatus.EXPIRED,
      paymentStatus: PaymentStatus.REFUNDED,
      stripeRefundId: 're_abc123',
      refundedAt: new Date('2026-12-04T05:00:00.000Z'),
      quantity: 2,
      totalAmount: 200,
      ticketCode: 'TKT-REFUND-2',
      user: {
        email: 'john@example.com',
        fullName: 'John Doe',
      },
      event: {
        title: 'Cairo Tech Summit',
        venue: 'CICC',
        city: 'Cairo',
        startDate: new Date('2026-12-10T18:00:00.000Z'),
        endDate: new Date('2026-12-10T22:00:00.000Z'),
      },
      ticketTier: {
        name: 'VIP',
      },
    });

    await mailProcessor.process({
      name: SEND_BOOKING_CANCELLATION_JOB,
      data: { bookingId: 'booking-2' },
    } as Job<BookingMailJobData>);

    expect(mailService.sendBookingCancellationEmail).toHaveBeenCalledWith({
      to: 'john@example.com',
      subject:
        'Booking Cancelled & Refunded — Cairo Tech Summit (TKT-REFUND-2)',
      html: expect.stringContaining('re_abc123'),
      text: expect.stringContaining('Refund Amount: $200.00'),
    });
  });

  it('should skip cancellation email for unpaid EXPIRED or active CONFIRMED booking', async () => {
    bookingRepository.findOne.mockResolvedValueOnce({
      id: 'booking-3',
      status: BookingStatus.EXPIRED,
      paymentStatus: null,
      user: { email: 'a@b.com', fullName: 'A' },
      event: { title: 'E' },
      ticketTier: { name: 'GA' },
    });

    await mailProcessor.process({
      name: SEND_BOOKING_CANCELLATION_JOB,
      data: { bookingId: 'booking-3' },
    } as Job<BookingMailJobData>);

    expect(mailService.sendBookingCancellationEmail).not.toHaveBeenCalled();
  });
});
