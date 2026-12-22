import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { DeliveryStatus, OrderStatus, PaymentStatus, ReturnStatus } from '../common/enums';
import { Order, OrderDocument } from '../orders/schemas/order.schema';
import {
  ReturnRequest,
  ReturnRequestDocument,
} from '../returns/schemas/return.schema';
import {
  StoreSettings,
  StoreSettingsDocument,
} from '../settings/schemas/settings.schema';
import {
  DelhiveryService,
  DelhiveryServiceabilityResult,
} from './delhivery.service';
import {
  DeliveryShipment,
  DeliveryShipmentDocument,
} from './delivery.schema';
import { CalculateShippingDto } from './dto/calculate-shipping.dto';
import {
  CreateReversePickupDto,
  CreateShipmentDto,
  PickupRequestDto,
} from './dto/create-shipment.dto';

export interface TrackingEventItem {
  status: string;
  statusCode: string;
  statusType: string;
  location: string;
  instructions: string;
  timestamp: string;
}

const TRACKING_CACHE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes controlled polling cache
const MANUAL_REFRESH_COOLDOWN_MS = 30 * 1000; // 30 seconds cooldown on explicit refresh

@Injectable()
export class DeliveryService {
  private readonly logger = new Logger(DeliveryService.name);

  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(DeliveryShipment.name)
    private readonly shipmentModel: Model<DeliveryShipmentDocument>,
    @InjectModel(StoreSettings.name)
    private readonly settingsModel: Model<StoreSettingsDocument>,
    private readonly delhiveryService: DelhiveryService,
    private readonly configService: ConfigService,
    @Optional()
    @InjectModel(ReturnRequest.name)
    private readonly returnModel?: Model<ReturnRequestDocument>,
  ) {}

  getConfigStatus() {
    return this.delhiveryService.getConfigurationStatus();
  }

  async checkServiceability(pincode: string): Promise<DelhiveryServiceabilityResult> {
    return await this.delhiveryService.checkServiceability(pincode);
  }

  async calculateShippingCost(dto: CalculateShippingDto) {
    const serv = await this.delhiveryService.checkServiceability(dto.destinationPincode);
    if (!serv.serviceable) {
      throw new BadRequestException(
        `Destination pincode ${serv.pincode} is not serviceable by Delhivery (${serv.environment}).`,
      );
    }
    if (dto.paymentMode === 'COD' && !serv.codAvailable) {
      throw new BadRequestException(
        `COD delivery is unavailable for pincode ${serv.pincode}.`,
      );
    }
    if (dto.paymentMode === 'Pre-paid' && !serv.prepaidAvailable) {
      throw new BadRequestException(
        `Pre-paid delivery is unavailable for pincode ${serv.pincode}.`,
      );
    }

    const charge = await this.delhiveryService.calculateShippingCost({
      destinationPincode: serv.pincode,
      weightGrams: dto.weightGrams,
      lengthCm: dto.lengthCm,
      breadthCm: dto.breadthCm,
      heightCm: dto.heightCm,
      paymentMode: dto.paymentMode,
      codAmount: dto.paymentMode === 'COD' ? dto.codAmount || 0 : 0,
      shippingMode: dto.shippingMode || 'Express',
    });

    if (dto.orderId) {
      const order = await this.findOrderOrThrow(dto.orderId);
      order.estimatedShippingCharges = charge.estimatedShippingCharge;
      if (
        !order.deliveryStatus ||
        order.deliveryStatus === DeliveryStatus.NOT_SHIPPED
      ) {
        order.packageWeight = dto.weightGrams;
        if (dto.lengthCm) order.packageLength = dto.lengthCm;
        if (dto.breadthCm) order.packageBreadth = dto.breadthCm;
        if (dto.heightCm) order.packageHeight = dto.heightCm;
      }
      await order.save();

      await this.shipmentModel
        .findOneAndUpdate(
          { orderId: order.id },
          {
            $set: {
              estimatedShippingCharges: charge.estimatedShippingCharge,
              lastApiAction: 'calculateShippingCost',
            },
            $setOnInsert: {
              orderId: order.id,
              provider: 'DELHIVERY',
              environment: this.delhiveryService.getEnvironment(),
              status: DeliveryStatus.NOT_SHIPPED,
            },
          },
          { upsert: true, new: true },
        )
        .exec();
    }

    return {
      serviceability: serv,
      charge,
    };
  }

  async getOrderDeliveryInfo(orderId: string) {
    const order = await this.findOrderOrThrow(orderId);
    const [shipment, reverseShipment] = await Promise.all([
      this.shipmentModel.findOne({ orderId: order.id }).exec(),
      this.shipmentModel.findOne({ orderId: `RVP-${order.id}` }).exec(),
    ]);
    const eligibility = this.evaluateOrderEligibility(order);
    const reverseEligibility = this.evaluateReverseEligibility(order);
    const configStatus = this.delhiveryService.getConfigurationStatus();
    const paymentInfo = this.resolvePaymentInfo(order);

    return {
      order,
      shipment: shipment || null,
      reverseShipment: reverseShipment || null,
      eligibility,
      reverseEligibility,
      paymentInfo,
      configStatus,
    };
  }

  /**
   * Shared manifest preparation for both Forward and Reverse (RVP) Delhivery orders.
   */
  private async prepareManifestContext(order: OrderDocument, prefetchWaybill = false) {
    const { warehouse } = this.delhiveryService.validateRuntimeConfig(
      true,
      Boolean(prefetchWaybill),
      true,
    );
    const storeSettings = await this.settingsModel.findOne().exec().catch(() => null);

    const warehousePhone = this.sanitizeIndianPhone(
      warehouse.phone || storeSettings?.supportPhone || '',
    );
    if (!warehousePhone) {
      throw new BadRequestException(
        'Warehouse contact phone is missing. Configure DELHIVERY_PICKUP_PHONE in backend .env or supportPhone in StoreSettings.',
      );
    }

    const customerName = String(order.customerName || '').trim();
    const customerPhone = this.sanitizeIndianPhone(order.customerPhone || '');
    if (!customerName) {
      throw new BadRequestException('Customer name is missing on the order.');
    }
    if (!customerPhone) {
      throw new BadRequestException(
        `Order #${order.id} does not have a valid 10-digit Indian customer phone number required by Delhivery.`,
      );
    }

    const addr = order.shippingAddress || ({} as any);
    const deliveryPin = this.delhiveryService.validateIndianPincode(addr.pincode || '');
    const fullAddress = [addr.flat, addr.street].filter(Boolean).join(', ').trim();
    const deliveryCity = String(addr.city || '').trim();
    const deliveryState = String(addr.state || '').trim();

    if (!fullAddress || !deliveryCity || !deliveryState) {
      throw new BadRequestException(
        `Order #${order.id} has an incomplete address (street, city, state are required).`,
      );
    }

    if (!Array.isArray(order.items) || order.items.length === 0) {
      throw new BadRequestException(`Order #${order.id} has no line items.`);
    }

    const productsDescription = order.items
      .map((item) => {
        const sizeSuffix = item.size ? ` (${item.size})` : '';
        return `${item.name}${sizeSuffix} x${item.qty}`;
      })
      .join(', ')
      .slice(0, 250);

    const totalQty =
      Number(order.itemsCount) ||
      order.items.reduce((acc, item) => acc + (Number(item.qty) || 1), 0);

    const orderCreatedAt = (order as any).createdAt
      ? new Date((order as any).createdAt)
      : new Date();

    return {
      warehouse,
      warehousePhone,
      storeSettings,
      customerName,
      customerPhone,
      deliveryPin,
      fullAddress,
      deliveryCity,
      deliveryState,
      productsDescription,
      totalQty,
      orderDateStr: orderCreatedAt.toISOString().split('T')[0],
    };
  }

  /**
   * Create a Delhivery B2C Reverse Pickup (RVP) shipment using payment_mode: "Pickup".
   * Stores reverse AWB/status separately without overwriting forward delivery details.
   */
  async createReversePickup(dto: CreateReversePickupDto) {
    const order = await this.findOrderOrThrow(dto.orderId);
    const reverseEligibility = this.evaluateReverseEligibility(order);
    if (!reverseEligibility.eligible) {
      throw new BadRequestException(
        reverseEligibility.reasons[0] || 'Order is not eligible for reverse pickup.',
      );
    }

    const rvpOrderKey = `RVP-${order.id}`;
    const existingReverse = await this.shipmentModel
      .findOne({ orderId: rvpOrderKey })
      .exec();

    const hasActiveReverse =
      order.reverseDeliveryProvider === 'DELHIVERY' &&
      Boolean(order.reverseAwbNumber) &&
      order.reverseDeliveryStatus &&
      order.reverseDeliveryStatus !== DeliveryStatus.NOT_SHIPPED &&
      order.reverseDeliveryStatus !== DeliveryStatus.CANCELLED;

    if (
      hasActiveReverse ||
      (existingReverse &&
        existingReverse.awbNumber &&
        existingReverse.status !== DeliveryStatus.NOT_SHIPPED &&
        existingReverse.status !== DeliveryStatus.CANCELLED)
    ) {
      if (
        dto.idempotencyKey &&
        existingReverse?.idempotencyKey &&
        existingReverse.idempotencyKey === dto.idempotencyKey
      ) {
        return {
          idempotentReplay: true,
          alreadyExists: true,
          message: `Reverse pickup already exists for Order #${order.id} (AWB: ${existingReverse.awbNumber || order.reverseAwbNumber}).`,
          awbNumber: existingReverse.awbNumber || order.reverseAwbNumber,
          order,
          shipment: existingReverse,
        };
      }
      throw new ConflictException(
        `Reverse pickup already created for Order #${order.id} with AWB ${order.reverseAwbNumber || existingReverse?.awbNumber}.`,
      );
    }

    let lockedShipment: DeliveryShipmentDocument | null = null;
    try {
      lockedShipment = await this.shipmentModel
        .findOneAndUpdate(
          {
            orderId: rvpOrderKey,
            isCreatingLock: { $ne: true },
            $or: [
              { status: DeliveryStatus.NOT_SHIPPED },
              { status: DeliveryStatus.CANCELLED },
              { status: { $exists: false } },
            ],
          },
          {
            $set: {
              isCreatingLock: true,
              shipmentType: 'REVERSE',
              parentOrderId: order.id,
              provider: 'DELHIVERY',
              environment: this.delhiveryService.getEnvironment(),
              lastApiAction: 'createReversePickup',
              lastApiError: '',
            },
            $setOnInsert: {
              orderId: rvpOrderKey,
              status: DeliveryStatus.NOT_SHIPPED,
            },
          },
          { upsert: true, new: true },
        )
        .exec();
    } catch (err: any) {
      if (err?.code === 11000) {
        throw new ConflictException(
          `Reverse pickup creation for Order #${order.id} is already in progress.`,
        );
      }
      throw err;
    }

    if (!lockedShipment) {
      throw new ConflictException(
        `Reverse pickup creation for Order #${order.id} is already in progress.`,
      );
    }

    try {
      const ctx = await this.prepareManifestContext(order, Boolean(dto.prefetchWaybill));
      const serviceability = await this.delhiveryService.checkServiceability(ctx.deliveryPin);
      if (!serviceability.serviceable) {
        throw new BadRequestException(
          `Customer pincode ${ctx.deliveryPin} is not serviceable for Delhivery reverse pickup (${serviceability.environment}).`,
        );
      }

      let waybillToUse = '';
      if (dto.prefetchWaybill) {
        waybillToUse = await this.delhiveryService.fetchWaybill();
        await this.assertAwbUniqueForOrder(waybillToUse, order.id);
      }

      const weight = Number(dto.packageWeight) || Number(order.packageWeight) || 500;
      const length = Number(dto.packageLength) || Number(order.packageLength) || 28;
      const breadth = Number(dto.packageBreadth) || Number(order.packageBreadth) || 22;
      const height = Number(dto.packageHeight) || Number(order.packageHeight) || 3;
      const shippingMode = dto.shippingMode || 'Express';
      const reverseType = dto.type || 'RETURN';
      const reverseReason =
        String(dto.reason || '').trim() ||
        (reverseType === 'EXCHANGE' ? 'Size / product exchange pickup' : 'Customer return pickup');

      const rvpShipmentEntry: Record<string, any> = {
        name: ctx.customerName,
        add: ctx.fullAddress,
        pin: ctx.deliveryPin,
        city: ctx.deliveryCity,
        state: ctx.deliveryState,
        country: 'India',
        phone: ctx.customerPhone,
        order: rvpOrderKey,
        payment_mode: 'Pickup',
        return_name: ctx.warehouse.name,
        return_pin: ctx.warehouse.pincode,
        return_city: ctx.warehouse.city,
        return_phone: ctx.warehousePhone,
        return_add: ctx.warehouse.address,
        return_state: ctx.warehouse.state,
        return_country: ctx.warehouse.country || 'India',
        products_desc: `${reverseType === 'EXCHANGE' ? '[EXCHANGE] ' : '[RETURN] '}${ctx.productsDescription}`.slice(0, 250),
        hsn_code: '',
        cod_amount: '0',
        order_date: ctx.orderDateStr,
        total_amount: String(Number(order.totalAmount || 0).toFixed(2)),
        seller_add: ctx.warehouse.address,
        seller_name: String(ctx.storeSettings?.storeName || ctx.warehouse.name).trim(),
        seller_inv: rvpOrderKey,
        quantity: String(ctx.totalQty),
        shipment_width: String(breadth),
        shipment_height: String(height),
        shipment_length: String(length),
        weight: String(weight),
        shipping_mode: shippingMode,
        address_type: 'home',
      };

      if (waybillToUse) {
        rvpShipmentEntry.waybill = waybillToUse;
      }
      if (order.customerEmail) {
        rvpShipmentEntry.email = String(order.customerEmail).trim();
      }

      const manifestPayload = {
        shipments: [rvpShipmentEntry],
        pickup_location: {
          name: ctx.warehouse.name,
          add: ctx.warehouse.address,
          city: ctx.warehouse.city,
          pin_code: ctx.warehouse.pincode,
          country: ctx.warehouse.country || 'India',
          phone: ctx.warehousePhone,
        },
      };

      const manifestResult = await this.delhiveryService.createShipment(manifestPayload);

      let finalAwb = manifestResult.waybill || waybillToUse;
      if (!finalAwb) {
        try {
          const trackFallback = await this.delhiveryService.trackShipment({
            orderId: rvpOrderKey,
          });
          if (trackFallback.found && trackFallback.awbNumber) {
            finalAwb = trackFallback.awbNumber;
          }
        } catch (_) {}
      }

      if (!finalAwb) {
        throw new BadGatewayException(
          `Delhivery accepted Reverse Pickup ${rvpOrderKey} (Upload WBN: ${manifestResult.uploadWbn || 'N/A'}) without returning an AWB.`,
        );
      }

      await this.assertAwbUniqueForOrder(finalAwb, order.id);

      const now = new Date();
      const initialEvent: TrackingEventItem = {
        status: 'Reverse Pickup Scheduled',
        statusCode: 'RVP',
        statusType: 'PP',
        location: ctx.deliveryCity,
        instructions: `${reverseType} pickup scheduled from customer (${reverseReason})`,
        timestamp: now.toISOString(),
      };

      const updatedShipment = await this.shipmentModel
        .findOneAndUpdate(
          { orderId: rvpOrderKey },
          {
            $set: {
              shipmentType: 'REVERSE',
              parentOrderId: order.id,
              provider: 'DELHIVERY',
              environment: this.delhiveryService.getEnvironment(),
              awbNumber: finalAwb,
              shipmentId: manifestResult.uploadWbn || rvpOrderKey,
              idempotencyKey: dto.idempotencyKey || '',
              status: DeliveryStatus.PICKUP_SCHEDULED,
              pickupLocation: ctx.warehouse.name,
              paymentMode: 'Pickup',
              codAmount: 0,
              shippingMode,
              packageWeight: weight,
              packageLength: length,
              packageBreadth: breadth,
              packageHeight: height,
              manifestResponse: manifestResult.raw,
              trackingEvents: [initialEvent],
              shipmentCreatedAt: now,
              lastTrackingUpdate: now,
              lastApiAction: 'createReversePickup',
              lastApiError: '',
            },
          },
          { new: true },
        )
        .exec();

      order.reverseDeliveryProvider = 'DELHIVERY';
      order.reverseDeliveryStatus = DeliveryStatus.PICKUP_SCHEDULED;
      order.reverseAwbNumber = finalAwb;
      order.reverseShipmentId = manifestResult.uploadWbn || rvpOrderKey;
      order.reverseType = reverseType;
      order.reverseReason = reverseReason;
      order.reverseCreatedAt = now;
      order.lastReverseTrackingUpdate = now;
      order.reverseTrackingEvents = this.mergeTrackingEvents(
        order.reverseTrackingEvents || [],
        [initialEvent],
      );

      if (order.orderStatus === OrderStatus.DELIVERED) {
        order.orderStatus = OrderStatus.RETURN_REQUESTED;
      }

      if (!Array.isArray(order.timeline)) {
        order.timeline = [];
      }
      order.timeline = [
        ...order.timeline.filter(
          (t) => String(t.status || '').toLowerCase() !== 'return pickup',
        ),
        {
          status: 'Return Pickup',
          date: now.toLocaleString(),
          completed: true,
          note: `Delhivery RVP AWB ${finalAwb} scheduled (${reverseType})`,
        },
      ];

      const savedOrder = await order.save();
      const syncedReturn = await this.syncLinkedReturnRequest(savedOrder, {
        returnId: dto.returnId,
        status: ReturnStatus.PICKUP_SCHEDULED,
        reverseAwbNumber: finalAwb,
        reverseDeliveryStatus: DeliveryStatus.PICKUP_SCHEDULED,
        type: reverseType,
        reason: reverseReason,
        createIfMissing: true,
      });

      this.logger.log(
        `Delhivery RVP created for Order #${order.id} | AWB=${finalAwb} | type=${reverseType}`,
      );

      return {
        idempotentReplay: false,
        alreadyExists: false,
        message: `Reverse Pickup (${reverseType}) scheduled via Delhivery! RVP AWB: ${finalAwb}`,
        awbNumber: finalAwb,
        order: savedOrder,
        shipment: updatedShipment,
        returnRequest: syncedReturn,
      };
    } catch (err: any) {
      await this.shipmentModel
        .findOneAndUpdate(
          { orderId: rvpOrderKey },
          { $set: { lastApiError: String(err?.message || 'Reverse pickup creation failed') } },
        )
        .exec()
        .catch(() => {});
      throw err;
    } finally {
      await this.shipmentModel
        .findOneAndUpdate(
          { orderId: rvpOrderKey },
          { $set: { isCreatingLock: false } },
        )
        .exec()
        .catch(() => {});
    }
  }

  /**
   * Sync live Delhivery tracking status for a Reverse Pickup (RVP) shipment.
   */
  async syncReverseTracking(orderId: string, forceRefresh = true) {
    const order = await this.findOrderOrThrow(orderId);
    const reverseAwb = String(order.reverseAwbNumber || '').trim();
    if (!reverseAwb || order.reverseDeliveryProvider !== 'DELHIVERY') {
      throw new BadRequestException(
        `Order #${order.id} does not have an active Delhivery Reverse Pickup AWB.`,
      );
    }

    const nowMs = Date.now();
    const lastUpdatedMs = order.lastReverseTrackingUpdate
      ? new Date(order.lastReverseTrackingUpdate).getTime()
      : 0;
    const ageMs = lastUpdatedMs ? nowMs - lastUpdatedMs : Number.MAX_SAFE_INTEGER;

    if (!forceRefresh && lastUpdatedMs && ageMs < TRACKING_CACHE_WINDOW_MS) {
      return {
        orderId: order.id,
        reverseAwbNumber: order.reverseAwbNumber,
        reverseDeliveryStatus: order.reverseDeliveryStatus,
        orderStatus: order.orderStatus,
        reverseTrackingEvents: order.reverseTrackingEvents || [],
        order,
        fromCache: true,
      };
    }

    const rvpOrderKey = `RVP-${order.id}`;
    const reverseShipment = await this.shipmentModel
      .findOne({ orderId: rvpOrderKey })
      .exec();

    const tracked = await this.delhiveryService.trackShipment({
      waybill: reverseAwb,
      orderId: rvpOrderKey,
    });

    if (!tracked.found) {
      order.lastReverseTrackingUpdate = new Date();
      const savedOrder = await order.save();
      return {
        orderId: savedOrder.id,
        reverseAwbNumber: savedOrder.reverseAwbNumber,
        reverseDeliveryStatus: savedOrder.reverseDeliveryStatus,
        orderStatus: savedOrder.orderStatus,
        reverseTrackingEvents: savedOrder.reverseTrackingEvents || [],
        order: savedOrder,
        fromCache: false,
        message: 'Awaiting first reverse pickup scan update from Delhivery.',
      };
    }

    const synced = await this.applyReverseTrackingUpdateToOrder(
      order,
      reverseShipment,
      {
        awbNumber: tracked.awbNumber || reverseAwb,
        currentStatus: tracked.status,
        scans: tracked.scans || [],
        pickUpDate: tracked.pickUpDate,
        deliveryDate: tracked.deliveryDate,
        source: 'polling',
      },
    );

    return {
      orderId: synced.order.id,
      reverseAwbNumber: synced.order.reverseAwbNumber,
      reverseDeliveryStatus: synced.order.reverseDeliveryStatus,
      orderStatus: synced.order.orderStatus,
      reverseTrackingEvents: synced.order.reverseTrackingEvents || [],
      order: synced.order,
      returnRequest: synced.returnRequest,
      fromCache: false,
    };
  }

  /**
   * Background / Admin batch sync for all active non-terminal Forward & Reverse Delhivery shipments.
   * Safe fallback alongside webhooks so dashboard always stays updated.
   */
  async syncAllActiveShipments(options: { force?: boolean; limit?: number } = {}) {
    const force = Boolean(options.force);
    const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
    const startedAt = new Date().toISOString();

    const activeStatuses = [
      DeliveryStatus.SHIPMENT_CREATED,
      DeliveryStatus.MANIFESTED,
      DeliveryStatus.PICKUP_SCHEDULED,
      DeliveryStatus.PICKED_UP,
      DeliveryStatus.IN_TRANSIT,
      DeliveryStatus.OUT_FOR_DELIVERY,
      DeliveryStatus.DELIVERY_FAILED,
      DeliveryStatus.EXCEPTION,
    ];

    const [activeForwardOrders, activeReverseOrders, staleCancelledOrders] = await Promise.all([
      this.orderModel
        .find({
          deliveryProvider: 'DELHIVERY',
          awbNumber: { $nin: ['', null], $exists: true },
          deliveryStatus: { $in: activeStatuses },
        })
        .sort({ lastTrackingUpdate: 1 })
        .limit(limit)
        .exec(),
      this.orderModel
        .find({
          reverseDeliveryProvider: 'DELHIVERY',
          reverseAwbNumber: { $nin: ['', null], $exists: true },
          reverseDeliveryStatus: { $in: activeStatuses },
        })
        .sort({ lastReverseTrackingUpdate: 1 })
        .limit(limit)
        .exec(),
      this.orderModel
        .find({
          deliveryStatus: DeliveryStatus.CANCELLED,
          orderStatus: {
            $nin: [
              OrderStatus.CANCELLED,
              OrderStatus.DELIVERED,
              OrderStatus.RETURN_REQUESTED,
              OrderStatus.RETURNED,
              OrderStatus.REFUNDED,
            ],
          },
        })
        .limit(limit)
        .exec(),
    ]);

    let forwardUpdated = 0;
    let reverseUpdated = 0;
    const failures: Array<{ orderId: string; type: 'FORWARD' | 'REVERSE'; error: string }> = [];

    for (const staleOrder of staleCancelledOrders || []) {
      try {
        staleOrder.orderStatus = OrderStatus.CANCELLED;
        this.markOrderTimelineCancelled(
          staleOrder,
          new Date(),
          staleOrder.awbNumber
            ? `Delhivery AWB ${staleOrder.awbNumber} cancelled`
            : 'Delhivery shipment cancelled',
        );
        await staleOrder.save();
        forwardUpdated += 1;
      } catch (err: any) {
        const msg = String(err?.message || 'Cancelled order reconciliation failed');
        this.logger.warn(`Failed to reconcile cancelled Order #${staleOrder.id}: ${msg}`);
      }
    }

    for (const order of activeForwardOrders) {
      try {
        const res = await this.getTracking(order.id, force);
        if (!res.fromCache) {
          forwardUpdated += 1;
        }
      } catch (err: any) {
        const msg = String(err?.message || 'Forward sync failed');
        this.logger.warn(`Auto-sync forward failed for Order #${order.id}: ${msg}`);
        failures.push({ orderId: order.id, type: 'FORWARD', error: msg });
      }
    }

    for (const order of activeReverseOrders) {
      try {
        const res = await this.syncReverseTracking(order.id, force);
        if (!res.fromCache) {
          reverseUpdated += 1;
        }
      } catch (err: any) {
        const msg = String(err?.message || 'Reverse sync failed');
        this.logger.warn(`Auto-sync reverse failed for Order #${order.id}: ${msg}`);
        failures.push({ orderId: order.id, type: 'REVERSE', error: msg });
      }
    }

    return {
      startedAt,
      finishedAt: new Date().toISOString(),
      forwardChecked: activeForwardOrders.length,
      forwardUpdated,
      reverseChecked: activeReverseOrders.length,
      reverseUpdated,
      failures,
    };
  }

  /**
   * Cancel an active Delhivery Reverse Pickup (RVP) before pickup/delivery.
   */
  async cancelReversePickup(orderId: string, reason = 'Cancelled from Admin Dashboard') {
    const order = await this.findOrderOrThrow(orderId);
    const reverseAwb = String(order.reverseAwbNumber || '').trim();
    if (!reverseAwb || order.reverseDeliveryProvider !== 'DELHIVERY') {
      throw new BadRequestException(
        `Order #${order.id} does not have an active Delhivery Reverse Pickup to cancel.`,
      );
    }

    const rvpOrderKey = `RVP-${order.id}`;
    if (order.reverseDeliveryStatus === DeliveryStatus.CANCELLED) {
      const existingShipment = await this.shipmentModel
        .findOne({ orderId: rvpOrderKey })
        .exec();
      return {
        alreadyCancelled: true,
        awbNumber: reverseAwb,
        remark: `Reverse pickup (AWB ${reverseAwb}) is already cancelled.`,
        order,
        shipment: existingShipment,
      };
    }

    if (order.reverseDeliveryStatus === DeliveryStatus.DELIVERED) {
      throw new BadRequestException(
        `Reverse pickup (AWB ${reverseAwb}) is already DELIVERED to warehouse and cannot be cancelled.`,
      );
    }

    let delhiveryRes: Awaited<ReturnType<DelhiveryService['cancelShipment']>>;
    try {
      delhiveryRes = await this.delhiveryService.cancelShipment(reverseAwb);
    } catch (err: any) {
      await this.shipmentModel
        .findOneAndUpdate(
          { orderId: rvpOrderKey },
          {
            $set: {
              lastApiAction: 'cancelReversePickup',
              lastApiError: String(err?.message || 'Reverse pickup cancellation failed').slice(0, 500),
            },
          },
        )
        .exec()
        .catch(() => null);
      throw err;
    }

    const now = new Date();
    const cancelNote = delhiveryRes.remark || reason;
    const mergedEvents = this.mergeTrackingEvents(order.reverseTrackingEvents || [], [
      {
        status: 'Reverse Pickup Cancelled',
        statusCode: 'CN',
        statusType: 'CN',
        location: 'Admin Dashboard',
        instructions: cancelNote,
        timestamp: now.toISOString(),
      },
    ]);

    order.reverseDeliveryStatus = DeliveryStatus.CANCELLED;
    order.reverseTrackingEvents = mergedEvents as any;
    order.lastReverseTrackingUpdate = now;

    const savedOrder = await order.save();
    const savedShipment = await this.shipmentModel
      .findOneAndUpdate(
        { orderId: rvpOrderKey },
        {
          $set: {
            status: DeliveryStatus.CANCELLED,
            trackingEvents: mergedEvents,
            lastTrackingUpdate: now,
            lastApiAction: 'cancelReversePickup',
            lastApiError: '',
          },
        },
        { new: true },
      )
      .exec();

    const returnRequest = await this.syncLinkedReturnRequest(savedOrder, {
      reverseAwbNumber: reverseAwb,
      reverseDeliveryStatus: DeliveryStatus.CANCELLED,
      status: ReturnStatus.CANCELLED,
    });

    return {
      alreadyCancelled: delhiveryRes.alreadyCancelled,
      awbNumber: reverseAwb,
      remark: delhiveryRes.remark,
      order: savedOrder,
      shipment: savedShipment,
      returnRequest,
    };
  }

  async createShipment(dto: CreateShipmentDto) {
    const order = await this.findOrderOrThrow(dto.orderId);

    const eligibility = this.evaluateOrderEligibility(order);
    if (!eligibility.eligible) {
      throw new BadRequestException(eligibility.reasons[0] || 'Order is not eligible for shipment.');
    }

    const existingShipment = await this.shipmentModel
      .findOne({ orderId: order.id })
      .exec();

    // Already manifested / active shipment check + idempotent replay
    const hasManifestedStatus =
      order.deliveryProvider === 'DELHIVERY' &&
      order.deliveryStatus &&
      order.deliveryStatus !== DeliveryStatus.NOT_SHIPPED &&
      order.deliveryStatus !== DeliveryStatus.CANCELLED;

    if (
      (hasManifestedStatus && order.awbNumber) ||
      (existingShipment &&
        existingShipment.awbNumber &&
        existingShipment.status !== DeliveryStatus.NOT_SHIPPED &&
        existingShipment.status !== DeliveryStatus.CANCELLED)
    ) {
      if (
        dto.idempotencyKey &&
        existingShipment?.idempotencyKey &&
        existingShipment.idempotencyKey === dto.idempotencyKey
      ) {
        return {
          idempotentReplay: true,
          alreadyExists: true,
          message: `Shipment already exists for Order #${order.id} (AWB: ${existingShipment.awbNumber || order.awbNumber}).`,
          order,
          shipment: existingShipment,
          awbNumber: existingShipment.awbNumber || order.awbNumber,
        };
      }

      throw new ConflictException(
        `Shipment already created for Order #${order.id} with AWB ${order.awbNumber || existingShipment?.awbNumber}. Duplicate shipment blocked.`,
      );
    }

    // Acquire atomic creation lock on DeliveryShipment to prevent concurrent double clicks / race conditions
    let lockedShipment: DeliveryShipmentDocument | null = null;
    try {
      lockedShipment = await this.shipmentModel
        .findOneAndUpdate(
          {
            orderId: order.id,
            isCreatingLock: { $ne: true },
            $or: [
              { status: DeliveryStatus.NOT_SHIPPED },
              { status: DeliveryStatus.CANCELLED },
              { status: { $exists: false } },
            ],
          },
          {
            $set: {
              isCreatingLock: true,
              provider: 'DELHIVERY',
              environment: this.delhiveryService.getEnvironment(),
              lastApiAction: 'createShipment',
              lastApiError: '',
            },
            $setOnInsert: {
              orderId: order.id,
              status: DeliveryStatus.NOT_SHIPPED,
            },
          },
          { upsert: true, new: true },
        )
        .exec();
    } catch (err: any) {
      if (err?.code === 11000) {
        throw new ConflictException(
          `Shipment creation for Order #${order.id} is already in progress or already completed.`,
        );
      }
      throw err;
    }

    if (!lockedShipment) {
      throw new ConflictException(
        `Shipment creation for Order #${order.id} is already in progress or already completed.`,
      );
    }

    try {
      const { warehouse } = this.delhiveryService.validateRuntimeConfig(
        true,
        Boolean(dto.prefetchWaybill),
        true,
      );
      const storeSettings = await this.settingsModel.findOne().exec().catch(() => null);

      const warehousePhone = this.sanitizeIndianPhone(
        warehouse.phone || storeSettings?.supportPhone || '',
      );
      if (!warehousePhone) {
        throw new BadRequestException(
          'Warehouse contact phone is missing. Configure DELHIVERY_PICKUP_PHONE in backend .env or supportPhone in StoreSettings.',
        );
      }

      // Extract & validate actual customer + delivery details from saved order
      const customerName = String(order.customerName || '').trim();
      const customerPhone = this.sanitizeIndianPhone(order.customerPhone || '');
      if (!customerName) {
        throw new BadRequestException('Customer name is missing on the order.');
      }
      if (!customerPhone) {
        throw new BadRequestException(
          `Order #${order.id} does not have a valid 10-digit Indian customer phone number required by Delhivery.`,
        );
      }

      const addr = order.shippingAddress || ({} as any);
      const deliveryPin = this.delhiveryService.validateIndianPincode(addr.pincode || '');
      const fullAddress = [addr.flat, addr.street].filter(Boolean).join(', ').trim();
      const deliveryCity = String(addr.city || '').trim();
      const deliveryState = String(addr.state || '').trim();

      if (!fullAddress || !deliveryCity || !deliveryState) {
        throw new BadRequestException(
          `Order #${order.id} has an incomplete delivery address (street, city, state are required).`,
        );
      }

      if (!Array.isArray(order.items) || order.items.length === 0) {
        throw new BadRequestException(`Order #${order.id} has no line items.`);
      }

      const paymentInfo = this.resolvePaymentInfo(order);

      // Verify destination pincode serviceability + payment mode before manifest
      const serviceability = await this.delhiveryService.checkServiceability(deliveryPin);
      if (!serviceability.serviceable) {
        throw new BadRequestException(
          `Destination pincode ${deliveryPin} is not serviceable by Delhivery (${serviceability.environment}).`,
        );
      }
      if (paymentInfo.paymentMode === 'COD' && !serviceability.codAvailable) {
        throw new BadRequestException(
          `COD delivery is not supported for destination pincode ${deliveryPin}.`,
        );
      }
      if (paymentInfo.paymentMode === 'Pre-paid' && !serviceability.prepaidAvailable) {
        throw new BadRequestException(
          `Pre-paid delivery is not supported for destination pincode ${deliveryPin}.`,
        );
      }

      // Reuse reserved unmanifested AWB if one was previously fetched, or fetch one if requested
      let waybillToUse =
        lockedShipment.status === DeliveryStatus.NOT_SHIPPED && lockedShipment.awbNumber
          ? lockedShipment.awbNumber
          : '';
      if (!waybillToUse && dto.prefetchWaybill) {
        waybillToUse = await this.delhiveryService.fetchWaybill();
        await this.assertAwbUniqueForOrder(waybillToUse, order.id);
      }

      // Best-effort shipping estimate from Delhivery Kinko API if not yet calculated
      let estimatedCharges = Number(order.estimatedShippingCharges || 0);
      const shippingMode = dto.shippingMode || 'Express';
      if (!estimatedCharges) {
        try {
          const calc = await this.delhiveryService.calculateShippingCost({
            destinationPincode: deliveryPin,
            weightGrams: dto.packageWeight,
            lengthCm: dto.packageLength,
            breadthCm: dto.packageBreadth,
            heightCm: dto.packageHeight,
            paymentMode: paymentInfo.paymentMode,
            codAmount: paymentInfo.codAmount,
            shippingMode,
          });
          estimatedCharges = calc.estimatedShippingCharge;
        } catch (calcErr: any) {
          this.logger.warn(
            `Estimated shipping calculation skipped during shipment creation for #${order.id}: ${calcErr?.message || 'error'}`,
          );
        }
      }

      const productsDescription = order.items
        .map((item) => {
          const sizeSuffix = item.size ? ` (${item.size})` : '';
          return `${item.name}${sizeSuffix} x${item.qty}`;
        })
        .join(', ')
        .slice(0, 250);

      const totalQty =
        Number(order.itemsCount) ||
        order.items.reduce((acc, item) => acc + (Number(item.qty) || 1), 0);

      const orderCreatedAt = (order as any).createdAt
        ? new Date((order as any).createdAt)
        : new Date();
      const orderDateStr = orderCreatedAt.toISOString().split('T')[0];

      const shipmentEntry: Record<string, any> = {
        name: customerName,
        add: fullAddress,
        pin: deliveryPin,
        city: deliveryCity,
        state: deliveryState,
        country: 'India',
        phone: customerPhone,
        order: order.id,
        payment_mode: paymentInfo.paymentMode,
        return_pin: warehouse.pincode,
        return_city: warehouse.city,
        return_phone: warehousePhone,
        return_add: warehouse.address,
        return_state: warehouse.state,
        return_country: warehouse.country || 'India',
        products_desc: productsDescription,
        hsn_code: '',
        cod_amount:
          paymentInfo.paymentMode === 'COD'
            ? String(Number(paymentInfo.codAmount || 0).toFixed(2))
            : '0',
        order_date: orderDateStr,
        total_amount: String(Number(order.totalAmount || 0).toFixed(2)),
        seller_add: warehouse.address,
        seller_name: String(storeSettings?.storeName || warehouse.name).trim(),
        seller_inv: order.id,
        quantity: String(totalQty),
        shipment_width: String(dto.packageBreadth),
        shipment_height: String(dto.packageHeight),
        shipment_length: String(dto.packageLength),
        weight: String(dto.packageWeight),
        shipping_mode: shippingMode,
        address_type: 'home',
      };

      if (waybillToUse) {
        shipmentEntry.waybill = waybillToUse;
      }
      if (order.customerEmail) {
        shipmentEntry.email = String(order.customerEmail).trim();
      }
      if (order.gstin) {
        shipmentEntry.seller_gst_tin = String(order.gstin).trim();
      }

      const manifestPayload = {
        shipments: [shipmentEntry],
        pickup_location: {
          name: warehouse.name,
          add: warehouse.address,
          city: warehouse.city,
          pin_code: warehouse.pincode,
          country: warehouse.country || 'India',
          phone: warehousePhone,
        },
      };

      const manifestResult = await this.delhiveryService.createShipment(manifestPayload);

      let finalAwb = manifestResult.waybill || waybillToUse;
      if (!finalAwb) {
        // Attempt immediate lookup by reference order ID if Delhivery accepted upload without echoing pkg waybill
        try {
          const trackFallback = await this.delhiveryService.trackShipment({
            orderId: order.id,
          });
          if (trackFallback.found && trackFallback.awbNumber) {
            finalAwb = trackFallback.awbNumber;
          }
        } catch (_) {}
      }

      if (!finalAwb) {
        await this.shipmentModel
          .findOneAndUpdate(
            { orderId: order.id },
            {
              $set: {
                shipmentId: manifestResult.uploadWbn || order.id,
                manifestResponse: manifestResult.raw,
                lastApiError: 'Manifest accepted without AWB in immediate response',
              },
            },
          )
          .exec();
        throw new BadGatewayException(
          `Delhivery accepted Order #${order.id} (Upload WBN: ${manifestResult.uploadWbn || 'N/A'}) but did not return an AWB yet. Run Generate / Sync AWB to retrieve it without duplicating the order.`,
        );
      }

      await this.assertAwbUniqueForOrder(finalAwb, order.id);

      const now = new Date();
      const nowIso = now.toISOString();
      const initialEvent: TrackingEventItem = {
        status: 'Shipment Created',
        statusCode: 'MANIFESTED',
        statusType: 'UD',
        location: warehouse.city,
        instructions: `Delhivery shipment created (${manifestResult.status || 'Manifested'})`,
        timestamp: nowIso,
      };

      const updatedShipment = await this.shipmentModel
        .findOneAndUpdate(
          { orderId: order.id },
          {
            $set: {
              provider: 'DELHIVERY',
              environment: this.delhiveryService.getEnvironment(),
              awbNumber: finalAwb,
              shipmentId: manifestResult.uploadWbn || order.id,
              idempotencyKey: dto.idempotencyKey || '',
              status: DeliveryStatus.SHIPMENT_CREATED,
              pickupLocation: warehouse.name,
              paymentMode: paymentInfo.paymentMode,
              codAmount: paymentInfo.codAmount,
              shippingMode,
              packageWeight: dto.packageWeight,
              packageLength: dto.packageLength,
              packageBreadth: dto.packageBreadth,
              packageHeight: dto.packageHeight,
              estimatedShippingCharges: estimatedCharges,
              manifestResponse: manifestResult.raw,
              trackingEvents: [initialEvent],
              shipmentCreatedAt: now,
              lastTrackingUpdate: now,
              lastApiAction: 'createShipment',
              lastApiError: '',
            },
          },
          { new: true },
        )
        .exec();

      // Update Order record cleanly without overwriting paymentStatus or mis-updating orderStatus
      order.deliveryProvider = 'DELHIVERY';
      order.deliveryStatus = DeliveryStatus.SHIPMENT_CREATED;
      order.awbNumber = finalAwb;
      order.shipmentId = manifestResult.uploadWbn || order.id;
      order.pickupLocation = warehouse.name;
      order.packageWeight = dto.packageWeight;
      order.packageLength = dto.packageLength;
      order.packageBreadth = dto.packageBreadth;
      order.packageHeight = dto.packageHeight;
      if (estimatedCharges > 0) {
        order.estimatedShippingCharges = estimatedCharges;
      }
      order.shipmentCreatedAt = now;
      order.lastTrackingUpdate = now;
      order.courier = {
        name: 'Delhivery',
        trackingNumber: finalAwb,
      };
      order.trackingEvents = this.mergeTrackingEvents(
        order.trackingEvents || [],
        [initialEvent],
      );

      if (!Array.isArray(order.timeline)) {
        order.timeline = [];
      }
      const existingShipmentTimeline = order.timeline.find(
        (t) => t.status === 'Shipment Created',
      );
      if (!existingShipmentTimeline) {
        order.timeline.push({
          status: 'Shipment Created',
          date: now.toLocaleString(),
          completed: true,
          note: `Delhivery AWB ${finalAwb} manifested from ${warehouse.name}`,
        });
      }

      const savedOrder = await order.save();

      this.logger.log(
        `Delhivery shipment created for Order #${order.id} | AWB=${finalAwb} | mode=${paymentInfo.paymentMode} | env=${this.delhiveryService.getEnvironment()}`,
      );

      return {
        idempotentReplay: false,
        alreadyExists: false,
        message: `Delhivery shipment created successfully for Order #${order.id}.`,
        awbNumber: finalAwb,
        order: savedOrder,
        shipment: updatedShipment,
        estimatedShippingCharges: estimatedCharges,
      };
    } catch (err: any) {
      await this.shipmentModel
        .findOneAndUpdate(
          { orderId: order.id },
          { $set: { lastApiError: String(err?.message || 'Shipment creation failed') } },
        )
        .exec()
        .catch(() => {});
      throw err;
    } finally {
      await this.shipmentModel
        .findOneAndUpdate(
          { orderId: order.id },
          { $set: { isCreatingLock: false } },
        )
        .exec()
        .catch(() => {});
    }
  }

  /**
   * D. Generate or Sync AWB safely without duplicating shipments.
   */
  async generateOrSyncAwb(orderId: string) {
    const order = await this.findOrderOrThrow(orderId);
    const existingShipment = await this.shipmentModel
      .findOne({ orderId: order.id })
      .exec();

    if (order.awbNumber && order.deliveryProvider === 'DELHIVERY') {
      return {
        alreadyAssigned: true,
        awbNumber: order.awbNumber,
        deliveryStatus: order.deliveryStatus,
        order,
        shipment: existingShipment,
      };
    }

    const eligibility = this.evaluateOrderEligibility(order);
    if (!eligibility.eligible) {
      throw new BadRequestException(eligibility.reasons[0] || 'Order is not eligible for AWB generation.');
    }

    // Step 1: Try recovering AWB by reference order ID from Delhivery tracking API first
    try {
      const tracked = await this.delhiveryService.trackShipment({ orderId: order.id });
      if (tracked.found && tracked.awbNumber) {
        await this.assertAwbUniqueForOrder(tracked.awbNumber, order.id);
        order.deliveryProvider = 'DELHIVERY';
        order.awbNumber = tracked.awbNumber;
        order.courier = { name: 'Delhivery', trackingNumber: tracked.awbNumber };
        if (
          !order.deliveryStatus ||
          order.deliveryStatus === DeliveryStatus.NOT_SHIPPED
        ) {
          order.deliveryStatus = DeliveryStatus.SHIPMENT_CREATED;
        }
        await order.save();

        const syncedShipment = await this.shipmentModel
          .findOneAndUpdate(
            { orderId: order.id },
            {
              $set: {
                provider: 'DELHIVERY',
                awbNumber: tracked.awbNumber,
                status: order.deliveryStatus,
                lastApiAction: 'syncAwbFromTracking',
              },
              $setOnInsert: {
                orderId: order.id,
                environment: this.delhiveryService.getEnvironment(),
              },
            },
            { upsert: true, new: true },
          )
          .exec();

        return {
          alreadyAssigned: false,
          recoveredFromDelhivery: true,
          awbNumber: tracked.awbNumber,
          deliveryStatus: order.deliveryStatus,
          order,
          shipment: syncedShipment,
        };
      }
    } catch (_) {
      // Proceed to fetch a reserved waybill if tracking lookup returned nothing
    }

    // Step 2: Fetch a reserved Waybill from Delhivery Waybill API
    const waybill = await this.delhiveryService.fetchWaybill();
    await this.assertAwbUniqueForOrder(waybill, order.id);

    order.deliveryProvider = 'DELHIVERY';
    order.awbNumber = waybill;
    order.courier = { name: 'Delhivery', trackingNumber: waybill };
    await order.save();

    const shipment = await this.shipmentModel
      .findOneAndUpdate(
        { orderId: order.id },
        {
          $set: {
            provider: 'DELHIVERY',
            environment: this.delhiveryService.getEnvironment(),
            awbNumber: waybill,
            lastApiAction: 'fetchWaybill',
            lastApiError: '',
          },
          $setOnInsert: {
            orderId: order.id,
            status: order.deliveryStatus || DeliveryStatus.NOT_SHIPPED,
          },
        },
        { upsert: true, new: true },
      )
      .exec();

    return {
      alreadyAssigned: false,
      reservedWaybillOnly: order.deliveryStatus === DeliveryStatus.NOT_SHIPPED,
      awbNumber: waybill,
      deliveryStatus: order.deliveryStatus,
      order,
      shipment,
    };
  }

  /**
   * E. Shipping Label generation (JSON label payload & PDF streaming).
   */
  async generateShippingLabel(orderId: string, asPdf = false, pdfSize = '4R') {
    const order = await this.findOrderOrThrow(orderId);
    if (
      !order.awbNumber ||
      order.deliveryProvider !== 'DELHIVERY' ||
      order.deliveryStatus === DeliveryStatus.NOT_SHIPPED
    ) {
      throw new BadRequestException(
        `Order #${order.id} does not have an active manifested Delhivery shipment yet. Create Shipment before generating a shipping label.`,
      );
    }

    const result = await this.delhiveryService.getShippingLabel(
      order.awbNumber,
      asPdf,
      pdfSize,
    );

    const warehouse = this.delhiveryService.getWarehouseConfig();
    const labelMetadata = {
      awbNumber: order.awbNumber,
      orderId: order.id,
      generatedAt: new Date().toISOString(),
      environment: this.delhiveryService.getEnvironment(),
      pickupLocation: order.pickupLocation || warehouse.name,
      format: result.format,
      pdfSize: asPdf ? pdfSize : undefined,
      payload: result.format === 'json' ? this.sanitizeLabelData(result.data) : undefined,
    };

    order.shippingLabel = labelMetadata;
    await order.save();

    await this.shipmentModel
      .findOneAndUpdate(
        { orderId: order.id },
        {
          $set: {
            shippingLabel: labelMetadata,
            lastApiAction: asPdf ? 'downloadShippingLabelPdf' : 'generateShippingLabel',
            lastApiError: '',
          },
        },
      )
      .exec();

    if (asPdf) {
      if (!result.buffer || result.buffer.length === 0) {
        throw new BadRequestException(
          `Delhivery PDF shipping label is unavailable for Order #${order.id} (AWB ${order.awbNumber}).`,
        );
      }
      return {
        format: 'pdf' as const,
        filename: `Delhivery-Label-${order.id}-${order.awbNumber}.pdf`,
        buffer: result.buffer,
        orderId: order.id,
        awbNumber: order.awbNumber,
      };
    }

    return {
      format: 'json' as const,
      orderId: order.id,
      awbNumber: order.awbNumber,
      shippingLabel: labelMetadata,
      order,
    };
  }

  /**
   * F. Pickup Request with duplicate request protection.
   */
  async raisePickupRequest(dto: PickupRequestDto) {
    const order = await this.findOrderOrThrow(dto.orderId);
    const shipment = await this.shipmentModel
      .findOne({ orderId: order.id })
      .exec();

    if (
      !order.awbNumber ||
      order.deliveryProvider !== 'DELHIVERY' ||
      order.deliveryStatus === DeliveryStatus.NOT_SHIPPED ||
      order.deliveryStatus === DeliveryStatus.CANCELLED
    ) {
      throw new BadRequestException(
        `Order #${order.id} must have a manifested Delhivery shipment before raising a pickup request.`,
      );
    }

    if (
      [order, shipment].some((record) => record?.pickupRequestId ||
        ['SCHEDULED', 'REQUESTED', 'PICKED_UP'].includes(record?.pickupRequestStatus?.toUpperCase()))
    ) {
      throw new ConflictException(
        `Pickup request already raised for Order #${order.id} (Pickup ID: ${order.pickupRequestId || 'N/A'}, Scheduled: ${order.pickupScheduledDate || 'N/A'}).`,
      );
    }

    if (
      ![OrderStatus.CONFIRMED, OrderStatus.PROCESSING].includes(order.orderStatus) ||
      ![DeliveryStatus.SHIPMENT_CREATED, DeliveryStatus.MANIFESTED].includes(order.deliveryStatus)
    ) {
      throw new BadRequestException(
        `Order #${order.id} is no longer awaiting warehouse pickup.`,
      );
    }

    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    if (dto.pickupDate < todayStr) {
      throw new BadRequestException(
        `Pickup date ${dto.pickupDate} cannot be in the past (today is ${todayStr}).`,
      );
    }

    const normalizedTime =
      dto.pickupTime.length === 5 ? `${dto.pickupTime}:00` : dto.pickupTime;

    const pickupRes = await this.delhiveryService.createPickupRequest({
      pickupDate: dto.pickupDate,
      pickupTime: normalizedTime,
      pickupLocation: order.pickupLocation || undefined,
      expectedPackageCount: dto.expectedPackageCount || 1,
    });

    const scheduledDisplay = `${pickupRes.pickupDate} ${pickupRes.pickupTime}`.trim();
    const nextStatus =
      order.deliveryStatus === DeliveryStatus.SHIPMENT_CREATED ||
      order.deliveryStatus === DeliveryStatus.MANIFESTED
        ? DeliveryStatus.PICKUP_SCHEDULED
        : order.deliveryStatus;

    order.pickupRequestStatus = 'SCHEDULED';
    order.pickupRequestId = pickupRes.pickupId || `REQ-${order.id}`;
    order.pickupScheduledDate = scheduledDisplay;
    order.deliveryStatus = nextStatus;

    if (!Array.isArray(order.timeline)) {
      order.timeline = [];
    }
    if (!order.timeline.some((t) => t.status === 'Pickup Scheduled')) {
      order.timeline.push({
        status: 'Pickup Scheduled',
        date: new Date().toLocaleString(),
        completed: true,
        note: `Pickup scheduled for ${scheduledDisplay} (${pickupRes.pickupLocation})`,
      });
    }

    const savedOrder = await order.save();

    const updatedShipment = await this.shipmentModel
      .findOneAndUpdate(
        { orderId: order.id },
        {
          $set: {
            pickupRequestId: order.pickupRequestId,
            pickupRequestStatus: 'SCHEDULED',
            pickupScheduledDate: scheduledDisplay,
            pickupRequestResponse: pickupRes.raw,
            status: nextStatus,
            lastApiAction: 'raisePickupRequest',
            lastApiError: '',
          },
        },
        { new: true },
      )
      .exec();

    return {
      pickupRequest: pickupRes,
      order: savedOrder,
      shipment: updatedShipment || shipment,
    };
  }

  /**
   * G. Shipment Tracking with controlled polling cache & cooldown.
   */
  async getTracking(
    orderId: string,
    forceRefresh = false,
    requestingUser?: { _id?: any; role?: string },
  ) {
    const order = await this.findOrderOrThrow(orderId);
    if (requestingUser && requestingUser.role !== 'ADMIN') {
      const orderOwnerId = order.user ? String(order.user) : '';
      const requesterId = requestingUser._id ? String(requestingUser._id) : '';
      if (!orderOwnerId || orderOwnerId !== requesterId) {
        throw new UnauthorizedException('You are not authorized to view tracking for this order.');
      }
    }

    const shipment = await this.shipmentModel.findOne({ orderId: order.id }).exec();

    if (!order.awbNumber && order.deliveryProvider !== 'DELHIVERY') {
      return {
        orderId: order.id,
        awbNumber: '',
        deliveryProvider: order.deliveryProvider || '',
        deliveryStatus: order.deliveryStatus || DeliveryStatus.NOT_SHIPPED,
        orderStatus: order.orderStatus,
        pickupScheduledDate: order.pickupScheduledDate || '',
        trackingEvents: order.trackingEvents || [],
        lastTrackingUpdate: order.lastTrackingUpdate || null,
        fromCache: true,
        cooldownActive: false,
        message: 'Shipment has not been dispatched with Delhivery yet.',
      };
    }

    const nowMs = Date.now();
    const lastUpdatedMs = order.lastTrackingUpdate
      ? new Date(order.lastTrackingUpdate).getTime()
      : 0;
    const ageMs = lastUpdatedMs ? nowMs - lastUpdatedMs : Number.MAX_SAFE_INTEGER;

    if (!forceRefresh && lastUpdatedMs && ageMs < TRACKING_CACHE_WINDOW_MS) {
      return {
        orderId: order.id,
        awbNumber: order.awbNumber,
        deliveryProvider: order.deliveryProvider,
        deliveryStatus: order.deliveryStatus,
        orderStatus: order.orderStatus,
        pickupScheduledDate: order.pickupScheduledDate || '',
        trackingEvents: order.trackingEvents || [],
        lastTrackingUpdate: order.lastTrackingUpdate,
        fromCache: true,
        cooldownActive: false,
      };
    }

    if (forceRefresh && lastUpdatedMs && ageMs < MANUAL_REFRESH_COOLDOWN_MS) {
      const waitSeconds = Math.ceil((MANUAL_REFRESH_COOLDOWN_MS - ageMs) / 1000);
      return {
        orderId: order.id,
        awbNumber: order.awbNumber,
        deliveryProvider: order.deliveryProvider,
        deliveryStatus: order.deliveryStatus,
        orderStatus: order.orderStatus,
        pickupScheduledDate: order.pickupScheduledDate || '',
        trackingEvents: order.trackingEvents || [],
        lastTrackingUpdate: order.lastTrackingUpdate,
        fromCache: true,
        cooldownActive: true,
        message: `Tracking recently synced. Please wait ${waitSeconds}s before another manual refresh.`,
      };
    }

    const tracked = await this.delhiveryService.trackShipment({
      waybill: order.awbNumber,
      orderId: order.id,
    });

    if (!tracked.found) {
      order.lastTrackingUpdate = new Date();
      await order.save();
      return {
        orderId: order.id,
        awbNumber: order.awbNumber,
        deliveryProvider: order.deliveryProvider,
        deliveryStatus: order.deliveryStatus,
        orderStatus: order.orderStatus,
        pickupScheduledDate: order.pickupScheduledDate || '',
        trackingEvents: order.trackingEvents || [],
        lastTrackingUpdate: order.lastTrackingUpdate,
        fromCache: false,
        cooldownActive: false,
        message: 'Awaiting first scan update from Delhivery.',
      };
    }

    const synced = await this.applyTrackingUpdateToOrder(order, shipment, {
      awbNumber: tracked.awbNumber || order.awbNumber,
      currentStatus: tracked.status,
      scans: tracked.scans || [],
      pickUpDate: tracked.pickUpDate,
      deliveryDate: tracked.deliveryDate,
      source: 'polling',
    });

    return {
      orderId: synced.order.id,
      awbNumber: synced.order.awbNumber,
      deliveryProvider: synced.order.deliveryProvider,
      deliveryStatus: synced.order.deliveryStatus,
      orderStatus: synced.order.orderStatus,
      pickupRequestStatus: synced.order.pickupRequestStatus || '',
      pickupScheduledDate: synced.order.pickupScheduledDate || '',
      trackingEvents: synced.order.trackingEvents || [],
      lastTrackingUpdate: synced.order.lastTrackingUpdate,
      deliveredAt: synced.order.deliveredAt || null,
      order: synced.order,
      rawStatus: tracked.status,
      fromCache: false,
      cooldownActive: false,
    };
  }

  /**
   * G. Delhivery Webhook handler (scan push notifications).
   */
  async handleWebhook(payload: any, providedSecret?: string) {
    const expectedSecret = (
      this.configService.get<string>('DELHIVERY_WEBHOOK_SECRET') || ''
    ).trim();

    if (expectedSecret && expectedSecret !== (providedSecret || '').trim()) {
      throw new UnauthorizedException('Invalid Delhivery webhook secret.');
    }

    const shipmentNode = payload?.Shipment || payload?.shipment || payload;
    if (!shipmentNode || typeof shipmentNode !== 'object') {
      throw new BadRequestException('Invalid Delhivery webhook payload.');
    }

    const awb = String(shipmentNode.AWB || shipmentNode.waybill || '').trim();
    const refNo = String(
      shipmentNode.ReferenceNo || shipmentNode.RefNo || shipmentNode.order || '',
    ).trim();

    if (!awb && !refNo) {
      throw new BadRequestException('Webhook payload must contain AWB or ReferenceNo.');
    }

    let order: OrderDocument | null = null;
    const cleanRefNo = refNo.replace(/^RVP-/i, '');
    if (awb) {
      order = await this.orderModel
        .findOne({ $or: [{ awbNumber: awb }, { reverseAwbNumber: awb }] })
        .exec();
    }
    if (!order && cleanRefNo) {
      order = await this.orderModel.findOne({ id: cleanRefNo }).exec();
    }

    if (!order) {
      this.logger.warn(
        `Delhivery webhook ignored: no matching order found (AWB=${awb || 'none'}, Ref=${refNo || 'none'})`,
      );
      return {
        processed: false,
        reason: 'Order not found for provided AWB/ReferenceNo',
      };
    }

    const isReverse = Boolean(
      (awb && order.reverseAwbNumber && order.reverseAwbNumber === awb) ||
        /^RVP-/i.test(refNo),
    );

    const statusObj = shipmentNode.Status || {};
    const statusEvent = {
      status: String(statusObj.Status || shipmentNode.Status || '').trim(),
      statusType: String(statusObj.StatusType || '').trim(),
      statusCode: String(shipmentNode.NSLCode || statusObj.StatusCode || '').trim(),
      location: String(statusObj.StatusLocation || shipmentNode.Destination || '').trim(),
      instructions: String(statusObj.Instructions || '').trim(),
      timestamp: String(
        statusObj.StatusDateTime || new Date().toISOString(),
      ).trim(),
    };

    if (isReverse) {
      const reverseShipmentDoc = await this.shipmentModel
        .findOne({ orderId: `RVP-${order.id}` })
        .exec();
      const synced = await this.applyReverseTrackingUpdateToOrder(
        order,
        reverseShipmentDoc,
        {
          awbNumber: awb || order.reverseAwbNumber,
          currentStatus: statusEvent,
          scans: statusEvent.status ? [statusEvent] : [],
          pickUpDate: shipmentNode.PickUpDate || null,
          deliveryDate: shipmentNode.DeliveryDate || null,
          source: 'webhook',
        },
      );

      return {
        processed: true,
        isReverse: true,
        orderId: synced.order.id,
        awbNumber: synced.order.reverseAwbNumber,
        deliveryStatus: synced.order.reverseDeliveryStatus,
        orderStatus: synced.order.orderStatus,
      };
    }

    const shipmentDoc = await this.shipmentModel
      .findOne({ orderId: order.id })
      .exec();

    const synced = await this.applyTrackingUpdateToOrder(order, shipmentDoc, {
      awbNumber: awb || order.awbNumber,
      currentStatus: statusEvent,
      scans: statusEvent.status ? [statusEvent] : [],
      pickUpDate: shipmentNode.PickUpDate || null,
      deliveryDate: shipmentNode.DeliveryDate || null,
      source: 'webhook',
    });

    return {
      processed: true,
      isReverse: false,
      orderId: synced.order.id,
      awbNumber: synced.order.awbNumber,
      deliveryStatus: synced.order.deliveryStatus,
      orderStatus: synced.order.orderStatus,
    };
  }

  /**
   * Maps Delhivery status & scan details cleanly to internal DeliveryStatus.
   * Supports forward delivery milestones plus Delhivery RTO/Exception states without reverse pickup creation.
   */
  mapDelhiveryStatusToDeliveryStatus(
    statusText: string,
    statusType = '',
    statusCode = '',
    hasPickUpDate = false,
    isReverse = false,
    instructions = '',
  ): DeliveryStatus {
    const rawText = String(statusText || '').toLowerCase();
    const rawInstructions = String(instructions || '').toLowerCase();
    const rawType = String(statusType || '').toUpperCase().trim();
    const rawCode = String(statusCode || '').toUpperCase().trim();

    if (isReverse && (/\bdto\b|delivered\s*to\s*origin|\bdelivered\b/i.test(rawText) || rawType === 'DL')) {
      return DeliveryStatus.DELIVERED;
    }

    if (rawType === 'RT' || /\brto\b|return\s*to\s*origin|returned\s*to\s*origin/i.test(rawText)) {
      return DeliveryStatus.RTO;
    }

    if (
      rawType === 'CN' ||
      rawCode === 'DTUP-210' ||
      rawCode === 'X-PNP' ||
      /\bcancel/i.test(rawText) ||
      /\bcancel|shipment\s*not\s*received\s*from\s*client/i.test(rawInstructions)
    ) {
      return DeliveryStatus.CANCELLED;
    }

    if (rawType === 'DL' && /\bdelivered\b/i.test(rawText)) {
      return DeliveryStatus.DELIVERED;
    }

    if (
      rawType === 'OO' ||
      /out\s*for\s*delivery|dispatched\s*to\s*consignee|\bofd\b/i.test(rawText)
    ) {
      return DeliveryStatus.OUT_FOR_DELIVERY;
    }

    if (
      /undelivered|delivery\s*failed|not\s*delivered|refused|attempted|consignee\s*not\s*available/i.test(
        rawText,
      )
    ) {
      return DeliveryStatus.DELIVERY_FAILED;
    }

    if (
      /exception|hold|damaged|lost|misrouted|shortage/i.test(rawText) ||
      rawCode.startsWith('EOD-')
    ) {
      return DeliveryStatus.EXCEPTION;
    }

    if (/picked\s*up|\bpicked\b/i.test(rawText)) {
      return DeliveryStatus.PICKED_UP;
    }

    if (/not\s*picked|pickup\s*scheduled|open\s*pickup/i.test(rawText)) {
      return DeliveryStatus.PICKUP_SCHEDULED;
    }

    if (
      /in\s*transit|dispatched|reached|bagged|left\s*origin|pending\s*at\s*hub|\bpending\b/i.test(
        rawText,
      )
    ) {
      return hasPickUpDate ? DeliveryStatus.IN_TRANSIT : DeliveryStatus.IN_TRANSIT;
    }

    if (/manifest/i.test(rawText)) {
      return hasPickUpDate ? DeliveryStatus.PICKED_UP : DeliveryStatus.MANIFESTED;
    }

    if (hasPickUpDate) {
      return DeliveryStatus.PICKED_UP;
    }

    return DeliveryStatus.MANIFESTED;
  }

  /**
   * Cancel an active Delhivery shipment from Tohay Admin Dashboard
   * via POST /api/p/edit { waybill, cancellation: 'true' }.
   */
  async cancelShipment(orderId: string, reason = 'Cancelled from Admin Dashboard') {
    const order = await this.findOrderOrThrow(orderId);
    const awbNumber = String(order.awbNumber || '').trim();

    if (!awbNumber || order.deliveryProvider !== 'DELHIVERY') {
      throw new BadRequestException(
        `Order #${order.id} does not have an active Delhivery shipment to cancel.`,
      );
    }

    if (order.deliveryStatus === DeliveryStatus.CANCELLED) {
      let savedOrder = order;
      if (order.orderStatus !== OrderStatus.CANCELLED) {
        order.orderStatus = OrderStatus.CANCELLED;
        savedOrder = await order.save();
      }
      const existingShipment = await this.shipmentModel
        .findOne({ orderId: order.id })
        .exec();
      return {
        alreadyCancelled: true,
        awbNumber,
        remark: `Delhivery shipment (AWB ${awbNumber}) is already cancelled.`,
        order: savedOrder,
        shipment: existingShipment,
      };
    }

    if (order.deliveryStatus === DeliveryStatus.DELIVERED) {
      throw new BadRequestException(
        `Order #${order.id} (AWB ${awbNumber}) is already DELIVERED and cannot be cancelled.`,
      );
    }

    let delhiveryRes: Awaited<ReturnType<DelhiveryService['cancelShipment']>>;
    try {
      delhiveryRes = await this.delhiveryService.cancelShipment(awbNumber);
    } catch (err: any) {
      await this.shipmentModel
        .findOneAndUpdate(
          { orderId: order.id },
          {
            $set: {
              lastApiAction: 'cancelShipment',
              lastApiError: String(err?.message || 'Delhivery cancellation failed').slice(0, 500),
            },
          },
        )
        .exec()
        .catch(() => null);
      throw err;
    }

    const now = new Date();
    const cancelNote = delhiveryRes.remark || reason;

    const mergedEvents = this.mergeTrackingEvents(order.trackingEvents || [], [
      {
        status: 'Cancelled',
        statusCode: 'CN',
        statusType: 'CN',
        location: 'Admin Dashboard',
        instructions: cancelNote,
        timestamp: now.toISOString(),
      },
    ]);

    order.deliveryStatus = DeliveryStatus.CANCELLED;
    order.orderStatus = OrderStatus.CANCELLED;
    if (order.pickupRequestStatus && order.pickupRequestStatus !== 'CANCELLED') {
      order.pickupRequestStatus = 'CANCELLED';
    }
    order.trackingEvents = mergedEvents as any;
    order.lastTrackingUpdate = now;
    this.markOrderTimelineCancelled(order, now, cancelNote);

    const savedOrder = await order.save();

    const savedShipment = await this.shipmentModel
      .findOneAndUpdate(
        { orderId: order.id },
        {
          $set: {
            provider: 'DELHIVERY',
            awbNumber,
            status: DeliveryStatus.CANCELLED,
            trackingEvents: mergedEvents,
            lastTrackingUpdate: now,
            lastApiAction: 'cancelShipment',
            lastApiError: '',
            ...(order.pickupRequestStatus ? { pickupRequestStatus: 'CANCELLED' } : {}),
          },
          $setOnInsert: {
            orderId: order.id,
            environment: this.delhiveryService.getEnvironment(),
          },
        },
        { upsert: true, new: true },
      )
      .exec();

    return {
      alreadyCancelled: delhiveryRes.alreadyCancelled,
      awbNumber,
      remark: delhiveryRes.remark,
      order: savedOrder,
      shipment: savedShipment,
    };
  }

  private async applyTrackingUpdateToOrder(
    order: OrderDocument,
    shipmentDoc: DeliveryShipmentDocument | null,
    update: {
      awbNumber: string;
      currentStatus: {
        status: string;
        statusType?: string;
        statusCode?: string;
        location?: string;
        instructions?: string;
        timestamp?: string;
      } | null;
      scans: TrackingEventItem[];
      pickUpDate?: string | null;
      deliveryDate?: string | null;
      source: 'polling' | 'webhook';
    },
  ) {
    const current = update.currentStatus;
    const mappedStatus = current?.status
      ? this.mapDelhiveryStatusToDeliveryStatus(
          current.status,
          current.statusType,
          current.statusCode,
          Boolean(update.pickUpDate),
          false,
          current.instructions,
        )
      : order.deliveryStatus || DeliveryStatus.MANIFESTED;

    const mergedEvents = this.mergeTrackingEvents(
      order.trackingEvents || [],
      update.scans || [],
    );

    const now = new Date();
    order.deliveryProvider = 'DELHIVERY';
    if (update.awbNumber && !order.awbNumber) {
      order.awbNumber = update.awbNumber;
    }
    order.deliveryStatus = mappedStatus;
    order.trackingEvents = mergedEvents;
    order.lastTrackingUpdate = now;

    if (mappedStatus === DeliveryStatus.DELIVERED && !order.deliveredAt) {
      const parsedDeliveryDate = update.deliveryDate || current?.timestamp;
      order.deliveredAt = parsedDeliveryDate ? new Date(parsedDeliveryDate) : now;
    }

    // Update customer-facing orderStatus ONLY for clean forward fulfillment progression,
    // and NEVER touch order.paymentStatus (COD/Paid remains independent).
    const closedStatuses = new Set<OrderStatus>([
      OrderStatus.CANCELLED,
      OrderStatus.RETURN_REQUESTED,
      OrderStatus.RETURNED,
      OrderStatus.REFUNDED,
    ]);

    if (!closedStatuses.has(order.orderStatus)) {
      if (mappedStatus === DeliveryStatus.CANCELLED) {
        if (order.orderStatus !== OrderStatus.DELIVERED) {
          order.orderStatus = OrderStatus.CANCELLED;
        }
      } else if (mappedStatus === DeliveryStatus.DELIVERED) {
        order.orderStatus = OrderStatus.DELIVERED;
      } else if (
        mappedStatus === DeliveryStatus.OUT_FOR_DELIVERY &&
        order.orderStatus !== OrderStatus.DELIVERED
      ) {
        order.orderStatus = OrderStatus.OUT_FOR_DELIVERY;
      } else if (
        (mappedStatus === DeliveryStatus.PICKED_UP ||
          mappedStatus === DeliveryStatus.IN_TRANSIT) &&
        (order.orderStatus === OrderStatus.CONFIRMED ||
          order.orderStatus === OrderStatus.PROCESSING)
      ) {
        order.orderStatus = OrderStatus.SHIPPED;
      }
    }

    if (mappedStatus === DeliveryStatus.CANCELLED) {
      if (order.pickupRequestStatus && order.pickupRequestStatus !== 'CANCELLED') {
        order.pickupRequestStatus = 'CANCELLED';
      }
      this.markOrderTimelineCancelled(
        order,
        now,
        `Delhivery AWB ${order.awbNumber} cancelled${current?.instructions ? ` (${current.instructions})` : ''}`,
      );
    }

    if (Array.isArray(order.timeline)) {
      const markTimelineCompleted = (label: string, note: string) => {
        order.timeline = order.timeline.map((item) => {
          if (item.status.toLowerCase() === label.toLowerCase()) {
            return {
              ...item,
              completed: true,
              date: item.date && item.date !== 'Pending' ? item.date : now.toLocaleString(),
              note: note || item.note,
            };
          }
          return item;
        });
      };

      if (
        [
          DeliveryStatus.PICKED_UP,
          DeliveryStatus.IN_TRANSIT,
          DeliveryStatus.OUT_FOR_DELIVERY,
          DeliveryStatus.DELIVERED,
        ].includes(mappedStatus)
      ) {
        markTimelineCompleted(
          'Shipped',
          `Delhivery AWB ${order.awbNumber} (${mappedStatus.replace(/_/g, ' ')})`,
        );
      }
      if (mappedStatus === DeliveryStatus.DELIVERED) {
        markTimelineCompleted(
          'Delivered',
          `Delivered by Delhivery${current?.location ? ` at ${current.location}` : ''}`,
        );
      }
    }

    const savedOrder = await order.save();

    const savedShipment = await this.shipmentModel
      .findOneAndUpdate(
        { orderId: order.id },
        {
          $set: {
            provider: 'DELHIVERY',
            awbNumber: order.awbNumber,
            status: mappedStatus,
            trackingEvents: mergedEvents,
            lastTrackingUpdate: now,
            lastApiAction: `tracking:${update.source}`,
            lastApiError: '',
            ...(mappedStatus === DeliveryStatus.CANCELLED && order.pickupRequestStatus
              ? { pickupRequestStatus: 'CANCELLED' }
              : {}),
            ...(mappedStatus === DeliveryStatus.DELIVERED && order.deliveredAt
              ? { deliveredAt: order.deliveredAt }
              : {}),
          },
          $setOnInsert: {
            orderId: order.id,
            environment: this.delhiveryService.getEnvironment(),
          },
        },
        { upsert: true, new: true },
      )
      .exec();

    return { order: savedOrder, shipment: savedShipment || shipmentDoc };
  }

  private async applyReverseTrackingUpdateToOrder(
    order: OrderDocument,
    reverseShipmentDoc: DeliveryShipmentDocument | null,
    update: {
      awbNumber: string;
      currentStatus: {
        status: string;
        statusType?: string;
        statusCode?: string;
        location?: string;
        instructions?: string;
        timestamp?: string;
      } | null;
      scans: TrackingEventItem[];
      pickUpDate?: string | null;
      deliveryDate?: string | null;
      source: 'polling' | 'webhook';
    },
  ) {
    const current = update.currentStatus;
    const mappedStatus = current
      ? this.mapDelhiveryStatusToDeliveryStatus(
          current.status,
          current.statusType,
          current.statusCode,
          Boolean(update.pickUpDate),
          true,
          current.instructions,
        )
      : order.reverseDeliveryStatus || DeliveryStatus.PICKUP_SCHEDULED;

    const mergedEvents = this.mergeTrackingEvents(
      order.reverseTrackingEvents || [],
      update.scans || [],
    );

    const now = new Date();
    order.reverseDeliveryProvider = 'DELHIVERY';
    if (update.awbNumber && !order.reverseAwbNumber) {
      order.reverseAwbNumber = update.awbNumber;
    }
    order.reverseDeliveryStatus = mappedStatus;
    order.reverseTrackingEvents = mergedEvents as any;
    order.lastReverseTrackingUpdate = now;

    if (mappedStatus === DeliveryStatus.DELIVERED) {
      if (!order.reverseDeliveredAt) {
        const parsedDate = update.deliveryDate || current?.timestamp;
        order.reverseDeliveredAt = parsedDate ? new Date(parsedDate) : now;
      }
      if (
        order.orderStatus === OrderStatus.DELIVERED ||
        order.orderStatus === OrderStatus.RETURN_REQUESTED
      ) {
        order.orderStatus = OrderStatus.RETURNED;
      }
    }

    const savedOrder = await order.save();
    const rvpOrderKey = `RVP-${order.id}`;
    const savedShipment = await this.shipmentModel
      .findOneAndUpdate(
        { orderId: rvpOrderKey },
        {
          $set: {
            shipmentType: 'REVERSE',
            parentOrderId: order.id,
            provider: 'DELHIVERY',
            awbNumber: savedOrder.reverseAwbNumber,
            status: mappedStatus,
            trackingEvents: mergedEvents,
            lastTrackingUpdate: now,
            lastApiAction: `reverseTracking:${update.source}`,
            lastApiError: '',
            ...(mappedStatus === DeliveryStatus.DELIVERED && savedOrder.reverseDeliveredAt
              ? { deliveredAt: savedOrder.reverseDeliveredAt }
              : {}),
          },
          $setOnInsert: {
            orderId: rvpOrderKey,
            environment: this.delhiveryService.getEnvironment(),
          },
        },
        { upsert: true, new: true },
      )
      .exec();

    const linkedReturnStatus =
      mappedStatus === DeliveryStatus.DELIVERED
        ? ReturnStatus.RECEIVED
        : mappedStatus === DeliveryStatus.CANCELLED
          ? ReturnStatus.CANCELLED
          : undefined;

    const returnRequest = await this.syncLinkedReturnRequest(savedOrder, {
      reverseAwbNumber: savedOrder.reverseAwbNumber,
      reverseDeliveryStatus: mappedStatus,
      ...(linkedReturnStatus ? { status: linkedReturnStatus } : {}),
    });

    return {
      order: savedOrder,
      shipment: savedShipment || reverseShipmentDoc,
      returnRequest,
    };
  }

  private async syncLinkedReturnRequest(
    order: OrderDocument,
    updates: {
      returnId?: string;
      status?: ReturnStatus;
      reverseAwbNumber?: string;
      reverseDeliveryStatus?: string;
      type?: string;
      reason?: string;
      createIfMissing?: boolean;
    },
  ) {
    if (!this.returnModel) return null;

    let ret: ReturnRequestDocument | null = null;
    if (updates.returnId) {
      ret = await this.returnModel.findOne({ id: updates.returnId }).exec();
    }
    if (!ret) {
      ret = await this.returnModel
        .findOne({
          orderId: order.id,
          status: {
            $nin: [ReturnStatus.REJECTED, ReturnStatus.CANCELLED, ReturnStatus.REFUNDED],
          },
        })
        .sort({ createdAt: -1 })
        .exec();
    }

    if (ret) {
      if (updates.reverseAwbNumber) ret.reverseAwbNumber = updates.reverseAwbNumber;
      if (updates.reverseDeliveryStatus) ret.reverseDeliveryStatus = updates.reverseDeliveryStatus;
      if (updates.type) ret.type = updates.type;
      if (updates.status && ret.status !== ReturnStatus.REFUNDED) {
        ret.status = updates.status;
      }
      return await ret.save();
    }

    if (!updates.createIfMissing) return null;

    const productSummary =
      (order.items || [])
        .map((item) => `${item.name}${item.size ? ` (${item.size})` : ''} x${item.qty}`)
        .join(', ') || `Order #${order.id}`;

    const newReturn = new this.returnModel({
      id: `RET-${Date.now().toString().slice(-5)}`,
      orderId: order.id,
      user: (order.user as any) || undefined,
      customerName: order.customerName,
      customerEmail: order.customerEmail,
      productName: productSummary.slice(0, 120),
      refundAmount: Number(order.totalAmount || 0),
      type: updates.type || 'RETURN',
      reason: updates.reason || 'Reverse pickup initiated from Admin Dashboard',
      status: updates.status || ReturnStatus.PICKUP_SCHEDULED,
      reverseAwbNumber: updates.reverseAwbNumber || '',
      reverseDeliveryStatus: updates.reverseDeliveryStatus || '',
    });

    return await newReturn.save();
  }

  evaluateReverseEligibility(order: OrderDocument): {
    eligible: boolean;
    reasons: string[];
  } {
    const reasons: string[] = [];
    const normalizedOrderStatus = String(order.orderStatus || '').toUpperCase().trim();
    const normalizedDeliveryStatus = String(order.deliveryStatus || '').toUpperCase().trim();

    const allowedOrderStatuses = ['DELIVERED', 'RETURN_REQUESTED', 'RETURNED'];
    const isDelivered =
      allowedOrderStatuses.includes(normalizedOrderStatus) ||
      normalizedDeliveryStatus === DeliveryStatus.DELIVERED;

    if (!isDelivered) {
      reasons.push(
        `Order #${order.id} has status ${order.orderStatus}. Reverse pickup can only be created after delivery.`,
      );
    }

    if (
      normalizedOrderStatus === OrderStatus.CANCELLED ||
      normalizedOrderStatus === OrderStatus.REFUNDED
    ) {
      reasons.push(
        `Order #${order.id} is ${order.orderStatus} and cannot schedule a reverse pickup.`,
      );
    }

    if (!order.shippingAddress?.pincode) {
      reasons.push(`Order #${order.id} is missing customer pickup pincode.`);
    }

    return {
      eligible: reasons.length === 0,
      reasons,
    };
  }

  evaluateOrderEligibility(order: OrderDocument): {
    eligible: boolean;
    reasons: string[];
  } {
    const reasons: string[] = [];
    const requireExplicitConfirmed =
      this.configService.get<string>('DELHIVERY_REQUIRE_EXPLICIT_CONFIRMED') === 'true';

    const allowedStatuses = requireExplicitConfirmed
      ? ['CONFIRMED']
      : ['CONFIRMED', 'PROCESSING'];

    const normalizedOrderStatus = String(order.orderStatus || '').toUpperCase().trim();
    const normalizedDeliveryStatus = String(order.deliveryStatus || '').toUpperCase().trim();
    const normalizedPaymentStatus = String(order.paymentStatus || '').toUpperCase().trim();

    if (normalizedDeliveryStatus === DeliveryStatus.CANCELLED) {
      reasons.push(
        `Order #${order.id} Delhivery shipment${order.awbNumber ? ` (AWB ${order.awbNumber})` : ''} is cancelled and cannot be re-dispatched.`,
      );
    }

    if (!allowedStatuses.includes(normalizedOrderStatus)) {
      reasons.push(
        `Order #${order.id} has status ${order.orderStatus}. Only ${allowedStatuses.join('/')} orders can create a Delhivery shipment.`,
      );
    }

    if (normalizedPaymentStatus === 'FAILED' || normalizedPaymentStatus === 'REFUNDED') {
      reasons.push(
        `Order #${order.id} payment status is ${order.paymentStatus}. Shipment blocked.`,
      );
    }

    const paymentInfo = this.resolvePaymentInfo(order);
    if (!paymentInfo.isCod && normalizedPaymentStatus === 'PENDING') {
      reasons.push(
        `Order #${order.id} online payment is still PENDING confirmation. Shipment blocked.`,
      );
    }

    if (!order.shippingAddress?.pincode) {
      reasons.push(`Order #${order.id} is missing a delivery pincode.`);
    }

    return {
      eligible: reasons.length === 0,
      reasons,
    };
  }

  resolvePaymentInfo(order: OrderDocument): {
    isCod: boolean;
    paymentMode: 'COD' | 'Pre-paid';
    codAmount: number;
  } {
    const normalizedPaymentStatus = String(order.paymentStatus || '').toUpperCase().trim();
    if (['PAID', 'SUCCESSFUL', 'CAPTURED'].includes(normalizedPaymentStatus)) {
      return {
        isCod: false,
        paymentMode: 'Pre-paid',
        codAmount: 0,
      };
    }

    const pm = String(order.paymentMethod || '').trim();
    const isCodMethod = /\b(cod|cash\s*on\s*delivery)\b/i.test(pm) || normalizedPaymentStatus === 'COD';
    if (isCodMethod) {
      return {
        isCod: true,
        paymentMode: 'COD',
        codAmount: Number(order.totalAmount || 0),
      };
    }

    return {
      isCod: false,
      paymentMode: 'Pre-paid',
      codAmount: 0,
    };
  }

  private markOrderTimelineCancelled(order: OrderDocument, now: Date, cancelNote: string) {
    const timeline = Array.isArray(order.timeline) ? [...order.timeline] : [];
    const hasCancelledEntry = timeline.some(
      (item) => String(item.status || '').toLowerCase() === 'cancelled',
    );
    if (hasCancelledEntry) {
      order.timeline = timeline.map((item) =>
        String(item.status || '').toLowerCase() === 'cancelled'
          ? {
              ...item,
              completed: true,
              date: now.toLocaleString(),
              note: cancelNote || item.note,
            }
          : item,
      );
      return;
    }

    order.timeline = [
      ...timeline,
      {
        status: 'Cancelled',
        date: now.toLocaleString(),
        completed: true,
        note: cancelNote,
      },
    ];
  }

  private mergeTrackingEvents(
    existing: TrackingEventItem[],
    incoming: TrackingEventItem[],
  ): TrackingEventItem[] {
    const seen = new Set<string>();
    const combined: TrackingEventItem[] = [];

    for (const item of [...existing, ...incoming]) {
      if (!item || (!item.status && !item.timestamp)) continue;
      const key = `${item.status}|${item.statusCode}|${item.location}|${item.timestamp}`;
      if (!seen.has(key)) {
        seen.add(key);
        combined.push({
          status: item.status || '',
          statusCode: item.statusCode || '',
          statusType: item.statusType || '',
          location: item.location || '',
          instructions: item.instructions || '',
          timestamp: item.timestamp || '',
        });
      }
    }

    return combined.sort((a, b) => {
      const ta = Date.parse(a.timestamp || '') || 0;
      const tb = Date.parse(b.timestamp || '') || 0;
      return tb - ta;
    });
  }

  private sanitizeLabelData(raw: any): any {
    if (!raw || typeof raw !== 'object') return raw;
    const clone = JSON.parse(JSON.stringify(raw));
    for (const secretKey of ['token', 'authorization', 'api_key', 'apiKey']) {
      if (secretKey in clone) delete clone[secretKey];
    }
    return clone;
  }

  private sanitizeIndianPhone(raw: string): string {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length === 10) return digits;
    if (digits.length > 10) {
      const last10 = digits.slice(-10);
      if (/^[6-9]\d{9}$/.test(last10) || last10.length === 10) return last10;
    }
    return '';
  }

  private async assertAwbUniqueForOrder(awbNumber: string, orderId: string) {
    const cleanAwb = String(awbNumber || '').trim();
    if (!cleanAwb) return;
    const conflictingOrder = await this.orderModel
      .findOne({ awbNumber: cleanAwb, id: { $ne: orderId } })
      .exec();
    if (conflictingOrder) {
      throw new ConflictException(
        `AWB ${cleanAwb} is already assigned to another order (#${conflictingOrder.id}). Duplicate AWB assignment blocked.`,
      );
    }
  }

  private async findOrderOrThrow(orderId: string): Promise<OrderDocument> {
    const trimmed = String(orderId || '').trim();
    if (!trimmed) {
      throw new BadRequestException('Order ID is required.');
    }

    let order = await this.orderModel.findOne({ id: trimmed }).exec();
    if (!order && Types.ObjectId.isValid(trimmed)) {
      order = await this.orderModel.findById(trimmed).exec();
    }

    if (!order) {
      throw new NotFoundException(`Order #${trimmed} not found.`);
    }
    return order;
  }
}
