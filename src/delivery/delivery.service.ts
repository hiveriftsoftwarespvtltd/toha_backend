import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { DeliveryStatus, OrderStatus, PaymentStatus } from '../common/enums';
import { Order, OrderDocument } from '../orders/schemas/order.schema';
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
import { CreateShipmentDto, PickupRequestDto } from './dto/create-shipment.dto';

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
    const shipment = await this.shipmentModel.findOne({ orderId: order.id }).exec();
    const eligibility = this.evaluateOrderEligibility(order);
    const configStatus = this.delhiveryService.getConfigurationStatus();
    const paymentInfo = this.resolvePaymentInfo(order);

    return {
      order,
      shipment: shipment || null,
      eligibility,
      paymentInfo,
      configStatus,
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
      order.pickupRequestStatus &&
      ['SCHEDULED', 'REQUESTED', 'PICKED_UP'].includes(
        order.pickupRequestStatus.toUpperCase(),
      )
    ) {
      throw new ConflictException(
        `Pickup request already raised for Order #${order.id} (Pickup ID: ${order.pickupRequestId || 'N/A'}, Scheduled: ${order.pickupScheduledDate || 'N/A'}).`,
      );
    }

    const todayStr = new Date().toISOString().split('T')[0];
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
      pickupScheduledDate: synced.order.pickupScheduledDate || '',
      trackingEvents: synced.order.trackingEvents || [],
      lastTrackingUpdate: synced.order.lastTrackingUpdate,
      deliveredAt: synced.order.deliveredAt || null,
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
    if (awb) {
      order = await this.orderModel.findOne({ awbNumber: awb }).exec();
    }
    if (!order && refNo) {
      order = await this.orderModel.findOne({ id: refNo }).exec();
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

    const shipmentDoc = await this.shipmentModel
      .findOne({ orderId: order.id })
      .exec();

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
  ): DeliveryStatus {
    const rawText = String(statusText || '').toLowerCase();
    const rawType = String(statusType || '').toUpperCase().trim();
    const rawCode = String(statusCode || '').toUpperCase().trim();

    if (rawType === 'RT' || /\brto\b|return\s*to\s*origin|returned\s*to\s*origin/i.test(rawText)) {
      return DeliveryStatus.RTO;
    }

    if (rawType === 'CN' || /\bcancel/i.test(rawText)) {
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
      if (mappedStatus === DeliveryStatus.DELIVERED) {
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
    const normalizedPaymentStatus = String(order.paymentStatus || '').toUpperCase().trim();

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
