import {
  Body,
  Controller,
  Delete,
  Get,
  Patch,
  Post,
  Param,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';

import {
  ApiBearerAuth,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';

import { AuthGuard } from '@nestjs/passport';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

import { NotificationsService } from './notifications.service';

class DeviceTokenDto {
  @IsString()
  @MinLength(20)
  @MaxLength(4096)
  token: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  platform?: string;
}

@ApiTags('Notifications')
@Controller('notifications')
@UseGuards(AuthGuard('jwt'))
@ApiBearerAuth()
export class NotificationsController {
  constructor(
    private readonly notificationsService: NotificationsService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Get my notifications' })
  getNotifications(
    @Req() req: any,
    @Query('page') page = 1,
    @Query('limit') limit = 20,
    @Query('unreadOnly') unreadOnly = false,
  ) {
    return this.notificationsService.getNotifications(
      req.user.id,
      +page,
      +limit,
      Boolean(unreadOnly),
    );
  }

  @Post('device-token')
  @ApiOperation({ summary: 'Register an Android/iOS FCM token for closed-app push notifications' })
  registerDeviceToken(
    @Req() req: any,
    @Body() dto: DeviceTokenDto,
  ) {
    return this.notificationsService.registerDeviceToken(
      req.user.id,
      dto.token,
      dto.platform || 'ANDROID',
    );
  }

  @Delete('device-token')
  @ApiOperation({ summary: 'Remove an FCM token on logout so the device stops receiving account alerts' })
  unregisterDeviceToken(
    @Req() req: any,
    @Body() dto: DeviceTokenDto,
  ) {
    return this.notificationsService.unregisterDeviceToken(
      req.user.id,
      dto.token,
    );
  }

  @Post('device-token/remove')
  @ApiOperation({ summary: 'Remove an FCM token on logout (POST fallback)' })
  removeDeviceToken(
    @Req() req: any,
    @Body() dto: DeviceTokenDto,
  ) {
    return this.notificationsService.unregisterDeviceToken(
      req.user.id,
      dto.token,
    );
  }

  @Patch(':id/read')
  @ApiOperation({ summary: 'Mark notification as read' })
  markAsRead(
    @Req() req: any,
    @Param('id') id: string,
  ) {
    return this.notificationsService.markAsRead(
      req.user.id,
      id,
    );
  }

  @Patch('read-all')
  @ApiOperation({ summary: 'Mark all notifications as read' })
  markAllAsRead(@Req() req: any) {
    return this.notificationsService.markAllAsRead(
      req.user.id,
    );
  }
}