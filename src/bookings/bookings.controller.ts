import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { Role } from '../common/enums/role.enums';
import {
  ApiStandardErrorResponse,
  ApiStandardResponse,
} from '../common/swagger/api-response.decorator';
import { BookingsService } from './bookings.service';
import { CheckInBookingDto } from './dto/check-in-booking.dto';
import { CreateBookingDto } from './dto/create-booking.dto';
import { FilterBookingsDto } from './dto/filter-bookings.dto';
import { Booking } from './entities/booking.entity';

@ApiTags('Bookings')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@ApiStandardErrorResponse(401, 'Unauthorized')
@Controller('bookings')
export class BookingsController {
  constructor(private readonly bookingsService: BookingsService) {}

  @Post()
  @ApiOperation({
    summary: 'Reserve tickets (holds inventory for 10 minutes until payment)',
  })
  @ApiStandardResponse(Booking, { status: 201, description: 'Booking reserved' })
  @ApiStandardErrorResponse(400, 'Insufficient inventory or invalid request')
  @ApiStandardErrorResponse(404, 'Ticket tier not found')
  create(
    @CurrentUser('sub') userId: string,
    @Body() createBookingDto: CreateBookingDto,
  ) {
    return this.bookingsService.create(userId, createBookingDto);
  }

  @Get('my-bookings')
  @ApiOperation({ summary: 'List current user bookings with pagination' })
  @ApiStandardResponse(Booking, {
    status: 200,
    description: 'Paginated user bookings',
    paginated: true,
  })
  findMyBookings(
    @CurrentUser('sub') userId: string,
    @Query() filterDto: FilterBookingsDto,
  ) {
    return this.bookingsService.findMyBookings(userId, filterDto);
  }

  @Get('event/:eventId')
  @UseGuards(RolesGuard)
  @Roles(Role.ORGANIZER, Role.ADMIN)
  @ApiOperation({
    summary: 'List all bookings for a specific event (Event Owner/Admin)',
  })
  @ApiStandardResponse(Booking, {
    status: 200,
    description: 'Event bookings',
    isArray: true,
  })
  @ApiStandardErrorResponse(403, 'Forbidden resource')
  @ApiStandardErrorResponse(404, 'Event not found')
  findEventBookings(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.bookingsService.findEventBookings(eventId, user);
  }

  @Post('check-in')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles(Role.ORGANIZER, Role.ADMIN)
  @ApiOperation({
    summary:
      'Verify signed QR token and check in a confirmed booking (Event Owner/Admin)',
  })
  @ApiStandardResponse(undefined, {
    status: 200,
    description: 'Booking checked in successfully',
    dataSchema: {
      type: 'object',
      properties: {
        bookingId: { type: 'string', format: 'uuid' },
        ticketCode: { type: 'string' },
        quantity: { type: 'number' },
        status: { type: 'string', example: 'CONFIRMED' },
        checkedInAt: { type: 'string', format: 'date-time' },
        checkedInBy: { type: 'string', format: 'uuid' },
        event: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            title: { type: 'string' },
            startDate: { type: 'string', format: 'date-time' },
            endDate: { type: 'string', format: 'date-time' },
          },
        },
        ticketTier: {
          type: 'object',
          nullable: true,
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
          },
        },
        attendee: {
          type: 'object',
          nullable: true,
          properties: {
            id: { type: 'string', format: 'uuid' },
            fullName: { type: 'string' },
            email: { type: 'string' },
          },
        },
      },
    },
  })
  @ApiStandardErrorResponse(
    400,
    'Invalid QR token, booking not confirmed, or event has ended',
  )
  @ApiStandardErrorResponse(403, 'Forbidden resource')
  @ApiStandardErrorResponse(404, 'Booking not found')
  @ApiStandardErrorResponse(409, 'Booking already checked in')
  checkIn(
    @Body() checkInBookingDto: CheckInBookingDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.bookingsService.checkIn(checkInBookingDto.qrToken, user);
  }

  @Get(':id/qr')
  @ApiOperation({
    summary: 'Get signed QR token and PNG data URL for a confirmed booking',
  })
  @ApiStandardResponse(undefined, {
    status: 200,
    description: 'Booking QR ticket payload',
    dataSchema: {
      type: 'object',
      properties: {
        bookingId: { type: 'string', format: 'uuid' },
        ticketCode: { type: 'string' },
        qrToken: { type: 'string' },
        qrCodeDataUrl: { type: 'string' },
        checkedInAt: { type: 'string', format: 'date-time', nullable: true },
      },
    },
  })
  @ApiStandardErrorResponse(400, 'Booking is not confirmed')
  @ApiStandardErrorResponse(403, 'Forbidden resource')
  @ApiStandardErrorResponse(404, 'Booking not found')
  getTicketQr(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.bookingsService.getTicketQr(id, user);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get booking details and ticket code by ID' })
  @ApiStandardResponse(Booking, { status: 200, description: 'Booking details' })
  @ApiStandardErrorResponse(403, 'Forbidden resource')
  @ApiStandardErrorResponse(404, 'Booking not found')
  findOne(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.bookingsService.findOne(id, user);
  }

  @Patch(':id/cancel')
  @ApiOperation({
    summary:
      'Cancel a booking (refunding Stripe if confirmed) and release tickets back to inventory',
  })
  @ApiStandardResponse(Booking, {
    status: 200,
    description: 'Booking cancelled (and refunded if confirmed)',
  })
  @ApiStandardErrorResponse(400, 'Booking cannot be cancelled')
  @ApiStandardErrorResponse(403, 'Forbidden resource')
  @ApiStandardErrorResponse(404, 'Booking not found')
  @ApiStandardErrorResponse(409, 'Booking payment state changed concurrently')
  @ApiStandardErrorResponse(502, 'Stripe refund or payment cancellation failed')
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.bookingsService.cancel(id, user);
  }
}
