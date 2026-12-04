import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString } from 'class-validator';

export class CheckInBookingDto {
  @ApiProperty({
    description: 'HMAC-signed ticket QR token in the format ticketCode.signature',
    example: 'TKT-A1B2C3D4-M4X9K.dGhpcyBpcyBhIHNhbXBsZSBzaWduYXR1cmU',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  qrToken: string;
}
