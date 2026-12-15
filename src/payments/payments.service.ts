import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
const Razorpay = require('razorpay');
import { Payment, PaymentDocument } from './schemas/payment.schema';
import { Order, OrderDocument } from '../orders/schemas/order.schema';
import { PaymentStatus } from '../common/enums';
import {
  isMockRazorpayConfig,
  reconcileMagicLineItems,
  verifyRazorpaySignature,
  verifyRazorpayWebhookSignature,
} from './razorpay.helper';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private razorpayInstance: any;

  constructor(
    private configService: ConfigService,
    @InjectModel(Payment.name) private paymentModel: Model<PaymentDocument>,
    @InjectModel(Order.name) private orderModel: Model<OrderDocument>,
  ) {
    const keyId = this.getKeyId();
    const keySecret = this.getKeySecret();
    try {
      this.razorpayInstance = new Razorpay({ key_id: keyId, key_secret: keySecret });
    } catch (e) {
      this.logger.error('Failed to initialize Razorpay SDK:', e);
      this.razorpayInstance = null;
    }
  }

  getKeyId(): string {
    return this.configService.get<string>('RAZORPAY_KEY_ID') || 'rzp_test_tohay_kids';
  }

  getKeySecret(): string {
    return this.configService.get<string>('RAZORPAY_KEY_SECRET') || 'tohay_kids_secret';
  }

  getRazorpayClient(): any {
    return this.razorpayInstance;
  }

  async createRazorpayOrder(
    amountInRupees: number,
    receipt: string,
    notes?: Record<string, string>,
    line_items?: any[],
  ) {
    const amountInPaisa = Math.round(Number(amountInRupees) * 100);
    if (!Number.isFinite(amountInPaisa) || amountInPaisa < 100) {
      throw new BadRequestException('Minimum Razorpay payment amount is ₹1.');
    }

    const keyId = this.getKeyId();

    if (this.razorpayInstance && !isMockRazorpayConfig(keyId)) {
      try {
        const orderPayload: any = {
          amount: amountInPaisa,
          currency: 'INR',
          receipt: receipt || `rcpt_${Date.now()}`,
        };
        if (notes && Object.keys(notes).length > 0) {
          orderPayload.notes = notes;
        }
        if (Array.isArray(line_items) && line_items.length > 0) {
          const reconciled = reconcileMagicLineItems(line_items, amountInPaisa);
          if (reconciled.line_items.length > 0) {
            orderPayload.line_items_total = reconciled.line_items_total;
            orderPayload.line_items = reconciled.line_items;
          }
        }
        const order = await this.razorpayInstance.orders.create(orderPayload);
        return {
          id: order.id,
          amount: order.amount,
          currency: order.currency,
          key: keyId,
          receipt: order.receipt,
        };
      } catch (err: any) {
        const rzpMsg =
          err?.error?.description || err?.description || err?.message || 'Razorpay order creation failed';
        this.logger.error(`Razorpay order creation failed: ${rzpMsg}`);
        throw new BadRequestException(rzpMsg);
      }
    }

    // Fallback simulation object ONLY when mock/test keys are configured
    const mockRazorpayId = `rzp_order_${Date.now()}`;
    return {
      id: mockRazorpayId,
      amount: amountInPaisa,
      currency: 'INR',
      key: keyId,
      receipt: receipt || `rcpt_${Date.now()}`,
      isMock: true,
    };
  }

  async recordPaymentTransaction(params: {
    orderId: string;
    customerName: string;
    amount: number;
    method: string;
    status: PaymentStatus;
    gatewayTxnId: string;
  }) {
    if (params.gatewayTxnId) {
      const existing = await this.paymentModel
        .findOne({ gatewayTxnId: params.gatewayTxnId })
        .exec();
      if (existing) {
        if (existing.status !== params.status) {
          existing.status = params.status;
          await existing.save();
        }
        return existing;
      }
    }

    const txnId = `TXN-${Math.floor(10000 + Math.random() * 90000)}`;
    const payment = new this.paymentModel({
      txnId,
      orderId: params.orderId,
      customerName: params.customerName || 'Valued Customer',
      amount: params.amount,
      method: params.method,
      status: params.status,
      gatewayTxnId: params.gatewayTxnId,
    });
    return await payment.save();
  }

  async verifySignature(data: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
    orderId?: string;
  }) {
    const keyId = this.getKeyId();
    const keySecret = this.getKeySecret();

    const isValid = verifyRazorpaySignature({
      orderId: data.razorpay_order_id,
      paymentId: data.razorpay_payment_id,
      signature: data.razorpay_signature,
      keySecret,
      allowSimulated: isMockRazorpayConfig(keyId),
    });

    if (!isValid) {
      throw new BadRequestException('Invalid Razorpay signature validation');
    }

    if (data.orderId) {
      const order = await this.orderModel.findOne({ id: data.orderId }).exec();
      if (order) {
        order.paymentStatus = PaymentStatus.PAID;
        order.razorpayOrderId = data.razorpay_order_id;
        order.razorpayPaymentId = data.razorpay_payment_id;
        await order.save();

        await this.recordPaymentTransaction({
          orderId: order.id,
          customerName: order.customerName,
          amount: order.totalAmount,
          method: 'Razorpay Online',
          status: PaymentStatus.PAID,
          gatewayTxnId: data.razorpay_payment_id,
        });
      }
    }

    return { valid: true, orderId: data.orderId || null, paymentId: data.razorpay_payment_id };
  }

  /**
   * Checks whether a Razorpay Order already has a captured/authorized payment or saved DB order.
   * Useful on mobile when app-switching during UPI Intent interrupts the frontend callback.
   */
  async getOrderPaymentStatus(razorpayOrderId: string) {
    if (!razorpayOrderId) {
      throw new BadRequestException('razorpayOrderId is required');
    }

    const existingOrder = await this.orderModel
      .findOne({ razorpayOrderId })
      .exec();

    const keyId = this.getKeyId();
    let rzpPayments: any[] = [];
    if (this.razorpayInstance && !isMockRazorpayConfig(keyId)) {
      try {
        const res = await this.razorpayInstance.orders.fetchPayments(razorpayOrderId);
        rzpPayments = Array.isArray(res?.items) ? res.items : [];
      } catch (err: any) {
        this.logger.warn(
          `Could not fetch Razorpay payments for ${razorpayOrderId}: ${err?.message || err}`,
        );
      }
    }

    const capturedOrAuthorized = rzpPayments.find(
      (p) => p.status === 'captured' || p.status === 'authorized',
    );
    const failedPayment = !capturedOrAuthorized
      ? rzpPayments.find((p) => p.status === 'failed')
      : null;

    return {
      razorpayOrderId,
      order: existingOrder || null,
      paid: Boolean(existingOrder?.paymentStatus === PaymentStatus.PAID || capturedOrAuthorized),
      paymentStatus: capturedOrAuthorized
        ? capturedOrAuthorized.status
        : failedPayment
          ? 'failed'
          : existingOrder?.paymentStatus || 'pending',
      paymentId: capturedOrAuthorized?.id || existingOrder?.razorpayPaymentId || null,
      failureReason: failedPayment?.error_description || failedPayment?.error_reason || null,
    };
  }

  /**
   * Handles Razorpay Webhooks (payment.captured, order.paid, payment.failed).
   */
  async handleWebhook(rawBody: string, signatureHeader: string, payload: any) {
    const webhookSecret = this.configService.get<string>('RAZORPAY_WEBHOOK_SECRET') || '';
    if (!webhookSecret) {
      this.logger.warn('RAZORPAY_WEBHOOK_SECRET is not configured; rejecting webhook.');
      throw new BadRequestException('Razorpay webhook secret is not configured');
    }

    const isValid = verifyRazorpayWebhookSignature(
      rawBody || JSON.stringify(payload || {}),
      signatureHeader,
      webhookSecret,
    );

    if (!isValid) {
      throw new BadRequestException('Invalid Razorpay webhook signature');
    }

    const event = String(payload?.event || '');
    const paymentEntity = payload?.payload?.payment?.entity;
    const orderEntity = payload?.payload?.order?.entity;

    const rzpOrderId = paymentEntity?.order_id || orderEntity?.id || '';
    const rzpPaymentId = paymentEntity?.id || '';
    const amountInRupees = paymentEntity?.amount
      ? Math.round(Number(paymentEntity.amount) / 100)
      : orderEntity?.amount_paid
        ? Math.round(Number(orderEntity.amount_paid) / 100)
        : 0;

    this.logger.log(
      `Razorpay webhook received: event=${event}, rzpOrderId=${rzpOrderId}, rzpPaymentId=${rzpPaymentId}`,
    );

    if (event === 'payment.captured' || event === 'order.paid') {
      const existingOrder = rzpOrderId
        ? await this.orderModel.findOne({ razorpayOrderId: rzpOrderId }).exec()
        : null;

      if (existingOrder) {
        if (existingOrder.paymentStatus !== PaymentStatus.PAID) {
          existingOrder.paymentStatus = PaymentStatus.PAID;
          if (rzpPaymentId) existingOrder.razorpayPaymentId = rzpPaymentId;
          await existingOrder.save();
        }
      }

      if (rzpPaymentId) {
        await this.recordPaymentTransaction({
          orderId: existingOrder?.id || rzpOrderId || 'UNLINKED',
          customerName:
            existingOrder?.customerName ||
            paymentEntity?.email ||
            paymentEntity?.contact ||
            'Razorpay Customer',
          amount: existingOrder?.totalAmount || amountInRupees,
          method: paymentEntity?.method ? `Razorpay (${paymentEntity.method})` : 'Razorpay Online',
          status: PaymentStatus.PAID,
          gatewayTxnId: rzpPaymentId,
        });
      }

      return { received: true, event, status: 'processed', orderId: existingOrder?.id || null };
    }

    if (event === 'payment.failed') {
      const existingOrder = rzpOrderId
        ? await this.orderModel.findOne({ razorpayOrderId: rzpOrderId }).exec()
        : null;

      if (existingOrder && existingOrder.paymentStatus !== PaymentStatus.PAID) {
        existingOrder.paymentStatus = PaymentStatus.FAILED;
        await existingOrder.save();
      }

      if (rzpPaymentId) {
        await this.recordPaymentTransaction({
          orderId: existingOrder?.id || rzpOrderId || 'FAILED',
          customerName:
            existingOrder?.customerName ||
            paymentEntity?.email ||
            paymentEntity?.contact ||
            'Razorpay Customer',
          amount: existingOrder?.totalAmount || amountInRupees,
          method: paymentEntity?.method ? `Razorpay (${paymentEntity.method})` : 'Razorpay Online',
          status: PaymentStatus.FAILED,
          gatewayTxnId: rzpPaymentId,
        });
      }

      return {
        received: true,
        event,
        status: 'failed_logged',
        reason: paymentEntity?.error_description || paymentEntity?.error_reason || 'Payment failed',
      };
    }

    return { received: true, event, status: 'ignored' };
  }

  async findAllAdminPayments() {
    const [payments, orders] = await Promise.all([
      this.paymentModel
        .find({
          method: { $nin: ['indisell_quote', 'indisell_idempotency', 'indisell_cache'] },
          txnId: { $not: /^(quote_|idem_)/i },
        })
        .sort({ createdAt: -1 })
        .lean()
        .exec(),
      this.orderModel
        .find()
        .select(
          'id customerName customerEmail customerPhone paymentMethod paymentStatus orderStatus totalAmount razorpayOrderId razorpayPaymentId createdAt',
        )
        .sort({ createdAt: -1 })
        .lean()
        .exec(),
    ]);

    const orderById = new Map<string, any>();
    for (const o of orders || []) {
      if (o?.id) orderById.set(String(o.id), o);
    }

    const seenOrderIds = new Set<string>();
    const results: any[] = [];

    for (const p of payments || []) {
      const ord = orderById.get(String(p.orderId || ''));
      if (ord?.id) seenOrderIds.add(String(ord.id));

      const rawName = String(p.customerName || '').trim();
      const safeCustomerName =
        rawName && !rawName.startsWith('{') && !rawName.startsWith('[')
          ? rawName
          : ord?.customerName || 'Customer';

      results.push({
        id: p.txnId,
        txnId: p.txnId,
        orderId: p.orderId,
        customerName: safeCustomerName,
        customerEmail: ord?.customerEmail || '',
        customerPhone: ord?.customerPhone || '',
        amount: Number(p.amount ?? ord?.totalAmount ?? 0),
        method: p.method || ord?.paymentMethod || 'Razorpay Online',
        paymentMethod: p.method || ord?.paymentMethod || 'Razorpay Online',
        status: p.status || ord?.paymentStatus || PaymentStatus.PAID,
        orderStatus: ord?.orderStatus || '',
        gatewayTxnId: p.gatewayTxnId || ord?.razorpayPaymentId || '',
        razorpayOrderId: ord?.razorpayOrderId || '',
        createdAt: (p as any).createdAt || ord?.createdAt || null,
      });
    }

    // Backfill real orders that do not yet have a dedicated Payment row
    for (const o of orders || []) {
      if (!o?.id || seenOrderIds.has(String(o.id))) continue;
      results.push({
        id: `TXN-${o.id}`,
        txnId: `TXN-${o.id}`,
        orderId: o.id,
        customerName: o.customerName || 'Customer',
        customerEmail: o.customerEmail || '',
        customerPhone: o.customerPhone || '',
        amount: Number(o.totalAmount || 0),
        method: o.paymentMethod || 'Online',
        paymentMethod: o.paymentMethod || 'Online',
        status: o.paymentStatus || PaymentStatus.PENDING,
        orderStatus: o.orderStatus || '',
        gatewayTxnId: o.razorpayPaymentId || '',
        razorpayOrderId: o.razorpayOrderId || '',
        createdAt: (o as any).createdAt || null,
      });
    }

    return results;
  }
}
