import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { BookingsService } from '../bookings/bookings.service';
import { Booking } from '../bookings/entities/booking.entity';
import { BookingStatus } from '../common/enums/booking-status.enum';
import { MailProcessor } from './mail.processor';
import {
  MailService,
  SEND_BOOKING_CONFIRMATION_JOB,
  type SendBookingConfirmationJobData,
} from './mail.service';

describe('MailProcessor', () => {
  let mailProcessor: MailProcessor;
  let bookingRepository: { findOne: jest.Mock };
  let bookingsService: { generateTicketQrBuffer: jest.Mock };
  let mailService: { sendBookingConfirmationEmail: jest.Mock };

  beforeEach(async () => {
    bookingRepository = {
      findOne: jest.fn(),
    };
    bookingsService = {
      generateTicketQrBuffer: jest.fn(),
    };
    mailService = {
      sendBookingConfirmationEmail: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MailProcessor,
        {
          provide: getRepositoryToken(Booking),
          useValue: bookingRepository,
        },
        {
          provide: BookingsService,
          useValue: bookingsService,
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
    } as Job<SendBookingConfirmationJobData>);

    expect(bookingRepository.findOne).not.toHaveBeenCalled();
  });

  it('should skip sending if booking is missing or not CONFIRMED', async () => {
    bookingRepository.findOne.mockResolvedValueOnce(null);
    await mailProcessor.process({
      name: SEND_BOOKING_CONFIRMATION_JOB,
      data: { bookingId: 'missing-id' },
    } as Job<SendBookingConfirmationJobData>);

    bookingRepository.findOne.mockResolvedValueOnce({
      id: 'booking-2',
      status: BookingStatus.CANCELLED,
    });
    await mailProcessor.process({
      name: SEND_BOOKING_CONFIRMATION_JOB,
      data: { bookingId: 'booking-2' },
    } as Job<SendBookingConfirmationJobData>);

    expect(bookingsService.generateTicketQrBuffer).not.toHaveBeenCalled();
    expect(mailService.sendBookingConfirmationEmail).not.toHaveBeenCalled();
  });

  it('should generate QR PNG buffer and send escaped confirmation email for CONFIRMED booking', async () => {
    const qrBuffer = Buffer.from('mock-qr-png');
    bookingsService.generateTicketQrBuffer.mockResolvedValue(qrBuffer);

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
    } as Job<SendBookingConfirmationJobData>);

    expect(bookingsService.generateTicketQrBuffer).toHaveBeenCalledWith(
      'TKT-ABC123-XYZ',
    );
    expect(mailService.sendBookingConfirmationEmail).toHaveBeenCalledWith({
      to: 'jane@example.com',
      subject: 'Your Tickets for Cairo Tech Summit — TKT-ABC123-XYZ',
      html: expect.stringContaining('src="cid:ticket-qr"'),
      text: expect.stringContaining('Ticket Code: TKT-ABC123-XYZ'),
      qrBuffer,
    });

    const sentPayload =
      mailService.sendBookingConfirmationEmail.mock.calls[0][0];
    expect(sentPayload.html).toContain('Jane &lt;Doe&gt;');
    expect(sentPayload.html).toContain('$150.00');
    expect(sentPayload.html).toContain('VIP Pass');
  });
});
