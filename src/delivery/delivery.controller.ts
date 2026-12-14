import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '../common/decorators/user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { Role } from '../common/enums';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { UserDocument } from '../users/schemas/user.schema';
import { DeliveryService } from './delivery.service';
import { DeliverySyncScheduler } from './delivery-sync.scheduler';
import { CalculateShippingDto } from './dto/calculate-shipping.dto';
import {
  CreateReversePickupDto,
  CreateShipmentDto,
  PickupRequestDto,
} from './dto/create-shipment.dto';
import { TrackingQueryDto } from './dto/tracking.dto';

@ApiTags('Delivery & Logistics (Delhivery B2C)')
@Controller('delivery')
export class DeliveryController {
  constructor(
    private readonly deliveryService: DeliveryService,
    private readonly deliverySyncScheduler: DeliverySyncScheduler,
  ) {}

  @Get('config-status')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Check Delhivery configuration health (without exposing tokens)' })
  getConfigStatus() {
    const data = {
      ...this.deliveryService.getConfigStatus(),
      autoSync: this.deliverySyncScheduler.getStatus(),
    };
    return {
      success: true,
      message: 'Delhivery configuration status retrieved',
      data,
    };
  }

  @Get('serviceability/:pincode')
  @ApiOperation({ summary: 'Check Indian pincode serviceability (COD & Prepaid availability)' })
  async checkServiceability(@Param('pincode') pincode: string) {
    const data = await this.deliveryService.checkServiceability(pincode);
    return {
      success: true,
      message: data.serviceable
        ? `Pincode ${data.pincode} is serviceable (${data.city || data.district})`
        : `Pincode ${data.pincode} is currently not serviceable`,
      data,
    };
  }

  @Post('calculate-shipping')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Calculate estimated Delhivery B2C shipping cost' })
  async calculateShipping(@Body() dto: CalculateShippingDto) {
    const data = await this.deliveryService.calculateShippingCost(dto);
    return {
      success: true,
      message: `Estimated shipping charge calculated: INR ${data.charge.estimatedShippingCharge}`,
      data,
    };
  }

  @Get('orders/:orderId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Get full order delivery details, shipment record & eligibility' })
  async getOrderDeliveryInfo(@Param('orderId') orderId: string) {
    const data = await this.deliveryService.getOrderDeliveryInfo(orderId);
    return {
      success: true,
      message: `Delivery info retrieved for Order #${orderId}`,
      data,
    };
  }

  @Post('shipments')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Create forward Delhivery shipment for confirmed order (idempotent)' })
  async createShipment(@Body() dto: CreateShipmentDto) {
    const data = await this.deliveryService.createShipment(dto);
    return {
      success: true,
      message: data.message,
      data,
    };
  }

  @Post('shipments/:orderId/awb')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Safely fetch or sync Delhivery AWB for an eligible order' })
  async generateOrSyncAwb(@Param('orderId') orderId: string) {
    const data = await this.deliveryService.generateOrSyncAwb(orderId);
    return {
      success: true,
      message: data.alreadyAssigned
        ? `AWB ${data.awbNumber} is already linked to Order #${orderId}`
        : `AWB ${data.awbNumber} linked to Order #${orderId}`,
      data,
    };
  }

  @Post('shipments/:orderId/cancel')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Cancel active Delhivery B2C shipment for an order' })
  async cancelShipment(
    @Param('orderId') orderId: string,
    @Body('reason') reason?: string,
  ) {
    const data = await this.deliveryService.cancelShipment(orderId, reason);
    return {
      success: true,
      message: data.alreadyCancelled
        ? `Delhivery shipment (AWB ${data.awbNumber}) for Order #${orderId} was already cancelled.`
        : `Delhivery shipment (AWB ${data.awbNumber}) cancelled for Order #${orderId}.`,
      data,
    };
  }

  @Post('reverse-shipments')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Create Delhivery B2C Reverse Pickup (RVP) for Return or Exchange' })
  async createReversePickup(@Body() dto: CreateReversePickupDto) {
    const data = await this.deliveryService.createReversePickup(dto);
    return {
      success: true,
      message: data.message,
      data,
    };
  }

  @Post('reverse-shipments/:orderId/sync')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Sync live Delhivery tracking status for Reverse Pickup (RVP)' })
  async syncReverseTracking(@Param('orderId') orderId: string) {
    const data = await this.deliveryService.syncReverseTracking(orderId);
    return {
      success: true,
      message: data.message || `Reverse tracking synced for Order #${orderId}`,
      data,
    };
  }

  @Post('reverse-shipments/:orderId/cancel')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Cancel active Delhivery Reverse Pickup (RVP)' })
  async cancelReversePickup(
    @Param('orderId') orderId: string,
    @Body('reason') reason?: string,
  ) {
    const data = await this.deliveryService.cancelReversePickup(orderId, reason);
    return {
      success: true,
      message: data.alreadyCancelled
        ? `Reverse pickup (AWB ${data.awbNumber}) for Order #${orderId} was already cancelled.`
        : `Reverse pickup (AWB ${data.awbNumber}) cancelled for Order #${orderId}.`,
      data,
    };
  }

  @Get('shipments/:orderId/label')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Generate Delhivery shipping label metadata / packing slip data' })
  async generateShippingLabel(@Param('orderId') orderId: string) {
    const data = await this.deliveryService.generateShippingLabel(orderId, false);
    return {
      success: true,
      message: `Shipping label ready for AWB ${data.awbNumber}`,
      data,
    };
  }

  @Get('shipments/:orderId/label/pdf')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiQuery({ name: 'pdfSize', required: false, example: '4R' })
  @ApiOperation({ summary: 'Admin: Download printable Delhivery shipping label PDF' })
  async downloadShippingLabelPdf(
    @Param('orderId') orderId: string,
    @Query('pdfSize') pdfSize = '4R',
    @Res() res: Response,
  ) {
    const result = await this.deliveryService.generateShippingLabel(
      orderId,
      true,
      pdfSize || '4R',
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.filename}"`,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.send(result.buffer);
  }

  @Post('pickup-request')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Raise Delhivery pickup request for registered warehouse' })
  async raisePickupRequest(@Body() dto: PickupRequestDto) {
    const data = await this.deliveryService.raisePickupRequest(dto);
    return {
      success: true,
      message: `Pickup request scheduled for Order #${dto.orderId} (${data.pickupRequest.pickupDate} ${data.pickupRequest.pickupTime})`,
      data,
    };
  }

  @Get('track/:orderId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin/Customer: Track shipment status with controlled caching' })
  async getTracking(
    @Param('orderId') orderId: string,
    @Query() query: TrackingQueryDto,
    @CurrentUser() user: UserDocument,
  ) {
    const forceRefresh =
      query?.refresh === 'true' && user?.role === Role.ADMIN;
    const data = await this.deliveryService.getTracking(
      orderId,
      forceRefresh,
      user ? { _id: user._id, role: user.role } : undefined,
    );
    return {
      success: true,
      message: data.message || `Tracking status retrieved for Order #${orderId}`,
      data,
    };
  }

  @Post('track/:orderId/refresh')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Refresh live Delhivery shipment status (with cooldown protection)' })
  async refreshTracking(@Param('orderId') orderId: string) {
    const data = await this.deliveryService.getTracking(orderId, true);
    return {
      success: true,
      message: data.message || `Live tracking refreshed for Order #${orderId}`,
      data,
    };
  }

  @Post('sync-all')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Sync all active Delhivery Forward & Reverse shipments' })
  async syncAllActiveShipments() {
    const data = await this.deliverySyncScheduler.runScheduledSync('manual');
    const summary = data && !('skipped' in data)
      ? `Synced ${data.forwardUpdated}/${data.forwardChecked} forward and ${data.reverseUpdated}/${data.reverseChecked} reverse shipments`
      : 'Sync already in progress';
    return {
      success: true,
      message: summary,
      data,
    };
  }

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delhivery Webhook: Receive live scan push updates' })
  async handleWebhook(
    @Body() payload: any,
    @Headers('x-delhivery-webhook-secret') webhookSecret?: string,
    @Headers('x-webhook-secret') altSecret?: string,
    @Query('secret') querySecret?: string,
  ) {
    const data = await this.deliveryService.handleWebhook(
      payload,
      webhookSecret || altSecret || querySecret,
    );
    return {
      success: true,
      message: data.processed
        ? `Webhook processed for Order #${data.orderId}`
        : 'Webhook acknowledged',
      data,
    };
  }
}
