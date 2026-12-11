import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Req,
  Headers,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { PaymentsService } from './payments.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { Role } from '../common/enums';

@ApiTags('Payments & Gateways')
@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post('create-order')
  @ApiOperation({ summary: 'Create Razorpay payment order token' })
  async createRazorpayOrder(
    @Body()
    body: {
      amount: number;
      receipt: string;
      notes?: Record<string, string>;
      line_items?: any[];
    },
  ) {
    const data = await this.paymentsService.createRazorpayOrder(
      body.amount,
      body.receipt,
      body.notes,
      body.line_items,
    );
    return { success: true, message: 'Razorpay order created', data };
  }

  @Post('verify')
  @ApiOperation({ summary: 'Verify Razorpay payment signature' })
  async verifyPayment(
    @Body()
    body: {
      razorpay_order_id: string;
      razorpay_payment_id: string;
      razorpay_signature: string;
      orderId?: string;
    },
  ) {
    const data = await this.paymentsService.verifySignature(body);
    return { success: true, message: 'Payment verified successfully!', data };
  }

  @Get('order-status/:razorpayOrderId')
  @ApiOperation({ summary: 'Check Razorpay order payment status (mobile UPI fallback recovery)' })
  async getOrderPaymentStatus(@Param('razorpayOrderId') razorpayOrderId: string) {
    const data = await this.paymentsService.getOrderPaymentStatus(razorpayOrderId);
    return { success: true, message: 'Order payment status retrieved', data };
  }

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Razorpay Webhook listener (payment.captured, order.paid, payment.failed)' })
  async handleWebhook(
    @Req() req: any,
    @Headers('x-razorpay-signature') signature: string,
    @Body() payload: any,
  ) {
    const rawBody = req?.rawBody || JSON.stringify(payload || {});
    const data = await this.paymentsService.handleWebhook(rawBody, signature, payload);
    return { success: true, message: 'Webhook processed', data };
  }

  @Get('admin/all')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: Get all transaction payment logs' })
  async getAllAdminPayments() {
    const data = await this.paymentsService.findAllAdminPayments();
    return { success: true, message: 'Payment logs retrieved', data };
  }
}
