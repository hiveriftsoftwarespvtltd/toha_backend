import {
  Controller,
  Post,
  Get,
  Body,
  Query,
  Param,
  Req,
  Res,
  Headers,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';
import { MagicCheckoutService } from './magic-checkout.service';
import { PaymentsService } from '../payments/payments.service';

@Controller('magic-checkout')
export class MagicCheckoutController {
  constructor(
    private readonly magicCheckoutService: MagicCheckoutService,
    private readonly paymentsService: PaymentsService,
  ) {}

  /**
   * Health Check
   */
  @Get('health')
  getHealth() {
    return {
      status: 'ok',
      service: 'Razorpay Magic Checkout Bridge',
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * 1. Shipping Info URL (Registered in Razorpay Dashboard -> Shipping Setup)
   * Method: POST
   */
  @Get('shipping')
  async calculateShippingGet(@Query() query: any) {
    return await this.magicCheckoutService.calculateShipping(query, query);
  }

  @Post('shipping')
  @HttpCode(HttpStatus.OK)
  async calculateShipping(@Body() body: any, @Query() query: any) {
    return await this.magicCheckoutService.calculateShipping(body, query);
  }

  /**
   * 2. Get Promotions URL (Registered in Razorpay Dashboard -> Checkout Setup)
   * Method: GET / POST
   */
  @Get('coupons')
  async getPromotionsGet(@Query() query: any) {
    return await this.magicCheckoutService.getPromotions(query || {});
  }

  @Post('coupons')
  @HttpCode(HttpStatus.OK)
  async getPromotionsPost(@Body() body: any, @Query() query: any) {
    return await this.magicCheckoutService.getPromotions({
      ...(query || {}),
      ...(body || {}),
    });
  }

  /**
   * 3. Apply Promotions URL (Registered in Razorpay Dashboard -> Checkout Setup)
   * Method: POST
   */
  @Post('coupons/apply')
  async applyPromotion(@Body() body: any, @Query() query: any, @Res() res: Response) {
    const result = await this.magicCheckoutService.applyPromotion({
      ...(query || {}),
      ...(body || {}),
    });
    if ((result as any)?.failure_code) {
      return res.status(HttpStatus.BAD_REQUEST).json(result);
    }
    return res.status(HttpStatus.OK).json(result);
  }

  /**
   * 4. Create Razorpay Order
   * Called by Frontend before opening Magic Checkout drawer
   */
  @Post('create-order')
  @HttpCode(HttpStatus.OK)
  async createOrder(
    @Body()
    body: {
      amount: number;
      receipt?: string;
      notes?: Record<string, string>;
      line_items?: any[];
    },
  ) {
    return await this.magicCheckoutService.createMagicOrder(body);
  }

  /**
   * 5. Verify Payment Signature & Commit Order
   * Called by Frontend on Razorpay success handler
   */
  @Post('verify')
  @HttpCode(HttpStatus.OK)
  async verifyPayment(
    @Body()
    body: {
      razorpay_order_id: string;
      razorpay_payment_id: string;
      razorpay_signature: string;
      orderPayload: any;
      userId?: string;
    },
  ) {
    return await this.magicCheckoutService.verifyMagicPayment(body);
  }

  /**
   * 6. Payment Status Recovery (for mobile UPI app-switch interruptions)
   */
  @Get('status/:razorpayOrderId')
  async getOrderStatus(@Param('razorpayOrderId') razorpayOrderId: string) {
    return await this.paymentsService.getOrderPaymentStatus(razorpayOrderId);
  }

  /**
   * 7. Razorpay Webhook Endpoint
   */
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  async handleWebhook(
    @Req() req: any,
    @Headers('x-razorpay-signature') signature: string,
    @Body() payload: any,
  ) {
    const rawBody = req?.rawBody || JSON.stringify(payload || {});
    return await this.paymentsService.handleWebhook(rawBody, signature, payload);
  }
}
