
import { Injectable, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Order, OrderDocument } from './schemas/order.schema';
import { Cart, CartDocument } from '../cart/schemas/cart.schema';
import { Product, ProductDocument } from '../products/schemas/product.schema';
import { User, UserDocument } from '../users/schemas/user.schema';
import { InventoryAdjustment, InventoryAdjustmentDocument } from '../inventory/schemas/inventory-adjustment.schema';
import { StoreSettings, StoreSettingsDocument } from '../settings/schemas/settings.schema';
import { CreateOrderDto } from './dto/create-order.dto';
import { DeliveryStatus, OrderStatus, PaymentStatus, StockAdjustmentType } from '../common/enums';
import { calculateDeliveryInclusivePricing } from '../common/utils/pricing.util';
import { DeliveryService } from '../delivery/delivery.service';

@Injectable()
export class OrdersService {
  constructor(
    @InjectModel(Order.name) private orderModel: Model<OrderDocument>,
    @InjectModel(Cart.name) private cartModel: Model<CartDocument>,
    @InjectModel(Product.name) private productModel: Model<ProductDocument>,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(InventoryAdjustment.name) private inventoryModel: Model<InventoryAdjustmentDocument>,
    @InjectModel(StoreSettings.name) private settingsModel: Model<StoreSettingsDocument>,
    @Optional() private readonly deliveryService?: DeliveryService,
  ) { }

  private normalizeSizeKey(size?: string): string {
    return String(size || '').trim().toLowerCase().replace(/\s+/g, '');
  }

  private async findProductByIdentifier(pId: any): Promise<ProductDocument | null> {
    if (!pId) return null;
    let product = await this.productModel.findOne({ id: String(pId) }).exec();
    if (!product && /^[a-f\d]{24}$/i.test(String(pId))) {
      try {
        product = await this.productModel.findById(pId).exec();
      } catch (_) { }
    }
    return product;
  }

  private getAvailableStockForSize(product: ProductDocument, size: string): {
    availableStock: number;
    matchedVariant: any | null;
  } {
    if (!product || product.isActive === false) {
      return { availableStock: 0, matchedVariant: null };
    }

    const targetNorm = this.normalizeSizeKey(size);
    const hasExplicitSizes = Array.isArray(product.sizes) && product.sizes.length > 0;
    const inSizesList = hasExplicitSizes
      ? product.sizes.some((s) => this.normalizeSizeKey(s) === targetNorm)
      : false;

    if (hasExplicitSizes && !inSizesList) {
      return { availableStock: 0, matchedVariant: null };
    }

    if (Array.isArray(product.sizeVariants) && product.sizeVariants.length > 0) {
      const matched = product.sizeVariants.find(
        (v) => this.normalizeSizeKey(v.size) === targetNorm,
      );
      if (matched) {
        if (matched.isAvailable === false) {
          return { availableStock: 0, matchedVariant: matched };
        }
        return {
          availableStock: Math.max(0, Math.floor(Number(matched.stock ?? 0))),
          matchedVariant: matched,
        };
      }
      return {
        availableStock: hasExplicitSizes ? Math.max(0, Math.floor(Number(product.stock ?? 0))) : 0,
        matchedVariant: null,
      };
    }

    return {
      availableStock: Math.max(0, Math.floor(Number(product.stock ?? 0))),
      matchedVariant: null,
    };
  }

  /**
   * Validates aggregated stock across all items (including duplicate product+size rows)
   * before payment initiation or order placement.
   */
  async validateStockForItems(items: any[]) {
    if (!Array.isArray(items) || items.length === 0) return;

    const aggregated = new Map<string, { pId: string; size: string; qty: number }>();
    for (const item of items) {
      const pId = String(
        item.productId || item.sku || item.product?.id || item.product?._id || item.id || '',
      ).trim();
      if (!pId) continue;
      const size = String(item.size || item.variant_id || 'Standard').trim();
      const qty = Math.max(1, Math.floor(Number(item.qty ?? item.quantity ?? 1) || 1));
      const key = `${pId}::${this.normalizeSizeKey(size)}`;
      const prev = aggregated.get(key);
      if (prev) {
        prev.qty += qty;
      } else {
        aggregated.set(key, { pId, size, qty });
      }
    }

    for (const entry of aggregated.values()) {
      const product = await this.findProductByIdentifier(entry.pId);
      if (!product) continue;

      const { availableStock } = this.getAvailableStockForSize(product, entry.size);
      if (availableStock <= 0) {
        throw new BadRequestException(
          `Sorry, size "${entry.size}" of "${product.name}" is out of stock.`,
        );
      }
      if (availableStock < entry.qty) {
        throw new BadRequestException(
          `Only ${availableStock} unit(s) available for "${product.name}" (Size: ${entry.size}).`,
        );
      }
    }
  }

  async createOrder(userId: string, createOrderDto: CreateOrderDto) {
    let user: UserDocument | null = null;
    if (userId && /^[a-f\d]{24}$/i.test(String(userId))) {
      try {
        user = await this.userModel.findById(userId).exec();
      } catch (_) {
        user = null;
      }
    }

    const rawItems = (createOrderDto.items && createOrderDto.items.length > 0)
      ? createOrderDto.items
      : null;

    let dbCart: any = null;
    if (!rawItems && userId) {
      dbCart = await this.cartModel.findOne({ user: userId }).exec();
    }

    const itemsToProcess = rawItems || (dbCart ? dbCart.items : []);

    if (!itemsToProcess || itemsToProcess.length === 0) {
      throw new BadRequestException('Cart is empty. Please add items before checking out.');
    }

    // Validate all requested quantities against size-wise stock before deducting anything
    await this.validateStockForItems(itemsToProcess);

    const orderItems: any[] = [];
    let subtotal = 0;

    for (const item of itemsToProcess) {
      const pId = item.productId || item.product?.id || item.product?._id || item.id;
      const product = await this.findProductByIdentifier(pId);

      const itemQty = Math.max(1, Math.floor(Number(item.qty) || 1));
      const itemSize = item.size || 'Standard';
      let itemPrice = product
        ? product.price
        : (Number(item.baseUnitPrice) || Number(item.product?.price) || Number(item.price) || 0);

      // Check for size-specific variant price & stock
      let matchedVariant: any = null;
      if (product && Array.isArray(product.sizeVariants) && product.sizeVariants.length > 0) {
        matchedVariant = product.sizeVariants.find(
          (v) => this.normalizeSizeKey(v.size) === this.normalizeSizeKey(itemSize),
        );
        if (matchedVariant && matchedVariant.price) {
          itemPrice = matchedVariant.price;
        }
      }

      const itemName = product ? product.name : (item.name || item.product?.name || 'Festive Outfit');
      const itemImage = product && product.images && product.images.length > 0
        ? product.images[0]
        : (item.image || item.product?.images?.[0] || item.product?.image || '');

      subtotal += itemPrice * itemQty;

      orderItems.push({
        productId: product?.id || pId || 'P1001',
        name: itemName,
        price: itemPrice,
        qty: itemQty,
        size: itemSize,
        image: itemImage,
      });

      if (product) {
        const prevProductStock = Math.max(0, Math.floor(Number(product.stock ?? 0)));
        let prevTrackedStock = prevProductStock;
        let newTrackedStock = prevProductStock;

        if (Array.isArray(product.sizeVariants) && product.sizeVariants.length > 0 && matchedVariant) {
          if (matchedVariant.isAvailable === false || Number(matchedVariant.stock ?? 0) < itemQty) {
            throw new BadRequestException(
              `Sorry, size "${itemSize}" of "${product.name}" has only ${Math.max(0, Number(matchedVariant.stock ?? 0))} unit(s) available.`,
            );
          }
          prevTrackedStock = Math.max(0, Math.floor(Number(matchedVariant.stock ?? 0)));
          newTrackedStock = Math.max(0, prevTrackedStock - itemQty);
          matchedVariant.stock = newTrackedStock;
          if (newTrackedStock <= 0) {
            matchedVariant.isAvailable = false;
          }
          product.markModified('sizeVariants');

          // Keep product.stock synchronized as total available stock across all sizes
          product.stock = product.sizeVariants.reduce((sum, v: any) => {
            if (v.isAvailable === false) return sum;
            return sum + Math.max(0, Math.floor(Number(v.stock) || 0));
          }, 0);
        } else {
          if (prevProductStock < itemQty) {
            throw new BadRequestException(
              `Sorry, "${product.name}" is currently out of stock (Available: ${prevProductStock} units).`,
            );
          }
          newTrackedStock = Math.max(0, prevProductStock - itemQty);
          product.stock = newTrackedStock;
        }

        await product.save();

        await new this.inventoryModel({
          productId: product.id,
          productName: product.name,
          previousStock: prevTrackedStock,
          adjustment: -itemQty,
          newStock: newTrackedStock,
          type: StockAdjustmentType.SALE,
          reason: `Customer Order Placement (${itemSize})`,
        }).save();
      }
    }

    const settings = await this.settingsModel.findOne().lean().exec();
    const pricing = calculateDeliveryInclusivePricing(
      orderItems.map((oi) => ({ baseUnitPrice: oi.price, qty: oi.qty })),
      {
        freeShippingThreshold: settings?.freeShippingThreshold,
        standardShippingFee: settings?.standardShippingFee,
      },
    );

    orderItems.forEach((oi, idx) => {
      oi.price = pricing.items[idx].effectiveUnitPrice;
    });

    subtotal = pricing.subtotal;
    const discount = Math.min(subtotal, Math.max(0, Number(createOrderDto.discount) || 0));
    const shipping = pricing.shippingFee;
    const tax = createOrderDto.tax ?? Math.round((subtotal - discount) * 0.05);
    const totalAmount = Math.max(0, subtotal - discount + shipping);

    const orderId = `TK${Math.floor(10000 + Math.random() * 90000)}`;
    const isRazorpay = (createOrderDto.paymentMethod || '').toUpperCase().includes('RAZORPAY') || (createOrderDto.paymentMethod || '').toUpperCase().includes('CARD') || (createOrderDto.paymentMethod || '').toUpperCase().includes('UPI');
    const paymentStatus = isRazorpay ? PaymentStatus.PAID : PaymentStatus.PENDING;

    const timeline = [
      { status: 'Placed', date: new Date().toLocaleString(), completed: true, note: 'Order placed successfully' },
      { status: 'Confirmed', date: new Date().toLocaleString(), completed: true, note: 'Order verified' },
      { status: 'Processing', date: new Date().toLocaleString(), completed: true, note: 'Packing at warehouse' },
      { status: 'Shipped', date: 'Pending', completed: false, note: 'Awaiting courier dispatch' },
      { status: 'Delivered', date: 'Pending', completed: false, note: 'Estimated delivery in 2-3 days' },
    ];

    const customerName = createOrderDto.shippingAddress?.name || user?.name || 'Valued Parent';
    const customerEmail = createOrderDto.shippingAddress?.email || user?.email || 'parent@tohaykids.com';
    const customerPhone = createOrderDto.shippingAddress?.phone || user?.phone || '+91 98765 43210';

    const newOrder = new this.orderModel({
      id: orderId,
      user: user ? user._id : null,
      customerName,
      customerEmail,
      customerPhone,
      items: orderItems,
      itemsCount: orderItems.reduce((acc, i) => acc + i.qty, 0),
      subtotal,
      discount,
      shipping,
      tax,
      totalAmount,
      paymentMethod: createOrderDto.paymentMethod || 'COD',
      paymentStatus,
      orderStatus: OrderStatus.PROCESSING,
      shippingAddress: createOrderDto.shippingAddress,
      timeline,
      courier: { name: 'Delhivery B2C', trackingNumber: '' },
      razorpayOrderId: createOrderDto.razorpayOrderId || '',
      razorpayPaymentId: createOrderDto.razorpayPaymentId || '',
    });

    const savedOrder = await newOrder.save();

    if (userId) {
      await this.cartModel.findOneAndUpdate({ user: userId }, { items: [], discountPercent: 0 }).exec();
    }

    return savedOrder;
  }

  private escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  private isPlaceholderEmail(email?: string): boolean {
    const clean = String(email || '').trim().toLowerCase();
    return (
      !clean ||
      clean === 'parent@tohaykids.com' ||
      clean === 'tohaykids@gmail.com'
    );
  }

  private normalizeIndianPhone10(phone?: string): string {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 10) return '';
    const last10 = digits.slice(-10);
    if (last10 === '9876543210' || /^0+$/.test(last10)) return '';
    return last10;
  }

  private buildFlexiblePhoneRegex(last10: string): RegExp {
    const pattern = last10.split('').join('\\D*');
    return new RegExp(`${pattern}$`);
  }

  private buildGuestOrderConditions(user: UserDocument | null): any[] {
    if (!user) return [];
    const identityFilters: any[] = [];

    const cleanEmail = String(user.email || '').trim().toLowerCase();
    if (!this.isPlaceholderEmail(cleanEmail)) {
      identityFilters.push({
        customerEmail: new RegExp(`^${this.escapeRegex(cleanEmail)}$`, 'i'),
      });
    }

    const phone10 = this.normalizeIndianPhone10(user.phone);
    if (phone10) {
      identityFilters.push({
        customerPhone: this.buildFlexiblePhoneRegex(phone10),
      });
    }

    if (identityFilters.length === 0) return [];

    // Only match unclaimed guest orders so an order owned by another account is never exposed
    return [
      {
        $and: [
          { $or: [{ user: null }, { user: { $exists: false } }] },
          { $or: identityFilters },
        ],
      },
    ];
  }

  async findCustomerOrders(userId: string) {
    let user: UserDocument | null = null;
    if (userId && /^[a-f\d]{24}$/i.test(String(userId))) {
      try {
        user = await this.userModel.findById(userId).exec();
      } catch (_) {
        user = null;
      }
    }

    const ownerFilter = user ? user._id : userId;
    const guestConditions = this.buildGuestOrderConditions(user);

    // Claim any matching guest orders onto this authenticated user's account
    if (user && guestConditions.length > 0) {
      await this.orderModel
        .updateMany({ $or: guestConditions }, { $set: { user: user._id } })
        .exec();
    }

    const queryFilter =
      guestConditions.length > 0
        ? { $or: [{ user: ownerFilter }, ...guestConditions] }
        : { user: ownerFilter };

    return await this.orderModel.find(queryFilter).sort({ createdAt: -1 }).exec();
  }

  async findOrderById(id: string) {
    const order = await this.orderModel.findOne({ id }).exec();
    if (!order) throw new NotFoundException(`Order #${id} not found`);
    return order;
  }

  private async syncOrderLiveTrackingBestEffort(order: any): Promise<any> {
    const isTerminalStatus =
      order.orderStatus === OrderStatus.DELIVERED ||
      order.orderStatus === OrderStatus.CANCELLED ||
      order.deliveryStatus === DeliveryStatus.DELIVERED ||
      order.deliveryStatus === DeliveryStatus.CANCELLED;

    if (
      !isTerminalStatus &&
      order.awbNumber &&
      order.deliveryProvider === 'DELHIVERY' &&
      typeof this.deliveryService?.getTracking === 'function'
    ) {
      try {
        const synced = await this.deliveryService.getTracking(order.id, false);
        if (synced && (synced as any).order) {
          return (synced as any).order;
        }
      } catch {
        // Keep public order tracking resilient even if Delhivery live sync fails
      }
    }
    return order;
  }

  private formatPublicTrackingOrder(order: any, settings: any) {
    const rawPhone = String(order.customerPhone || '').replace(/\D/g, '');
    const maskedPhone =
      rawPhone.length >= 4 ? `******${rawPhone.slice(-4)}` : '';

    const rawPan = String(settings?.pan || 'AXXPK4042L').trim().toUpperCase();
    const maskedPan =
      rawPan.length > 4
        ? `${'X'.repeat(rawPan.length - 4)}${rawPan.slice(-4)}`
        : rawPan;

    const awbNumber = String(order.awbNumber || '').trim();
    const isDelhivery = order.deliveryProvider === 'DELHIVERY' || Boolean(awbNumber);
    const trackingUrl =
      awbNumber && isDelhivery
        ? `https://www.delhivery.com/track/package/${encodeURIComponent(awbNumber)}`
        : '';

    return {
      id: order.id,
      orderNumber: order.id,
      customerName: order.customerName,
      customerPhone: maskedPhone,
      seller: {
        name: settings?.storeName || 'Tohay Kids Festive Wear',
        legalEntityName: settings?.legalEntityName || 'Tohay Kids',
        address:
          settings?.address ||
          '7-KHA-9 Jaipur Jawahar Nagar Sector 7 behind old Antra Hospital, Jaipur, Rajasthan, India 302004',
        pan: maskedPan,
        gstin: settings?.gstin || '08AXXPK4042L1ZU',
        email: settings?.contactEmail || 'info@tohaykids.com',
        phone: settings?.supportPhone || '+91 92618 74142',
      },
      status: order.orderStatus,
      orderStatus: order.orderStatus,
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod,
      subtotal: order.subtotal,
      discount: order.discount,
      shipping: order.shipping,
      tax: order.tax,
      total: order.totalAmount,
      totalAmount: order.totalAmount,
      couponCode: (order as any).couponCode || '',
      gstin: order.gstin || '',
      itemsCount: order.itemsCount,
      address: `${order.shippingAddress?.flat || ''}, ${order.shippingAddress?.street || ''}, ${order.shippingAddress?.city || ''}`,
      shippingAddress: {
        flat: order.shippingAddress?.flat || '',
        street: order.shippingAddress?.street || '',
        city: order.shippingAddress?.city || '',
        state: order.shippingAddress?.state || '',
        pincode: order.shippingAddress?.pincode || '',
        country: (order.shippingAddress as any)?.country || 'India',
      },
      deliveryProvider: order.deliveryProvider || '',
      deliveryStatus: order.deliveryStatus || '',
      awbNumber,
      trackingUrl,
      trackingEvents: Array.isArray(order.trackingEvents) ? order.trackingEvents : [],
      lastTrackingUpdate: order.lastTrackingUpdate || null,
      pickupScheduledDate: order.pickupScheduledDate || '',
      deliveredAt: (order as any).deliveredAt || null,
      reverseAwbNumber: order.reverseAwbNumber || '',
      reverseDeliveryStatus: order.reverseDeliveryStatus || '',
      reverseTrackingEvents: Array.isArray((order as any).reverseTrackingEvents)
        ? (order as any).reverseTrackingEvents
        : [],
      courier: order.courier,
      timeline: order.timeline,
      items: order.items,
      createdAt: (order as any).createdAt || null,
    };
  }

  async trackOrder(orderNumber: string) {
    const cleanRef = String(orderNumber || '').trim().replace(/^#+/, '').trim();
    if (!cleanRef) {
      throw new NotFoundException('Please provide a valid Order ID or AWB number');
    }
    const upperRef = cleanRef.toUpperCase();
    const escapedRef = this.escapeRegex(cleanRef);

    let order: any = await this.orderModel
      .findOne({
        $or: [
          { id: upperRef },
          { id: new RegExp(`^${escapedRef}$`, 'i') },
          { awbNumber: cleanRef },
        ],
      })
      .exec();
    if (!order) {
      throw new NotFoundException(`Order #${upperRef} not found`);
    }

    order = await this.syncOrderLiveTrackingBestEffort(order);
    const settings = await this.settingsModel.findOne().lean().exec();
    return this.formatPublicTrackingOrder(order, settings);
  }

  async trackOrdersByPhoneAndPincode(phone: string, pincode: string) {
    const phone10 = this.normalizeIndianPhone10(phone);
    if (!phone10) {
      throw new BadRequestException('Please enter a valid 10-digit mobile number.');
    }

    const cleanPincode = String(pincode || '').replace(/\D/g, '').trim();
    if (!/^\d{6}$/.test(cleanPincode)) {
      throw new BadRequestException('Please enter a valid 6-digit delivery pincode.');
    }

    const phoneRegex = this.buildFlexiblePhoneRegex(phone10);
    let matchingUserIds: any[] = [];
    if (typeof (this.userModel as any)?.find === 'function') {
      try {
        const matchedUsers = await this.userModel
          .find({ phone: phoneRegex })
          .select('_id')
          .lean()
          .exec();
        matchingUserIds = (matchedUsers || []).map((u: any) => u._id).filter(Boolean);
      } catch {
        matchingUserIds = [];
      }
    }

    const phoneFilters: any[] = [
      { customerPhone: phoneRegex },
      { 'shippingAddress.phone': phoneRegex },
    ];
    if (matchingUserIds.length > 0) {
      phoneFilters.push({ user: { $in: matchingUserIds } });
    }

    const orders = await this.orderModel
      .find({
        'shippingAddress.pincode': cleanPincode,
        $or: phoneFilters,
      })
      .sort({ createdAt: -1 })
      .limit(20)
      .exec();

    if (!orders || orders.length === 0) {
      return [];
    }

    const settings = await this.settingsModel.findOne().lean().exec();
    const syncedOrders = await Promise.all(
      orders.map((ord, index) =>
        index < 3 ? this.syncOrderLiveTrackingBestEffort(ord) : Promise.resolve(ord),
      ),
    );

    return syncedOrders.map((ord) => this.formatPublicTrackingOrder(ord, settings));
  }

  async findAllAdminOrders(query: { status?: string; search?: string; page?: number; limit?: number }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Number(query.limit) || 50);
    const skip = (page - 1) * limit;

    const filter: any = {};
    if (query.status && query.status.toLowerCase() !== 'all') {
      filter.orderStatus = new RegExp(`^${query.status}$`, 'i');
    }
    if (query.search) {
      filter.$or = [
        { id: new RegExp(query.search, 'i') },
        { customerName: new RegExp(query.search, 'i') },
        { customerEmail: new RegExp(query.search, 'i') },
        { customerPhone: new RegExp(query.search, 'i') },
      ];
    }

    const [total, orders] = await Promise.all([
      this.orderModel.countDocuments(filter).exec(),
      this.orderModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).exec(),
    ]);

    return {
      data: orders,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async updateOrderStatus(orderId: string, newStatus: OrderStatus) {
    const order = await this.orderModel.findOne({ id: orderId }).exec();
    if (!order) throw new NotFoundException(`Order #${orderId} not found`);

    const currentOrderStatus = String(order.orderStatus || '').toUpperCase().trim() as OrderStatus;
    const targetStatus = String(newStatus || '').toUpperCase().trim() as OrderStatus;
    const deliveryStatus = String(order.deliveryStatus || DeliveryStatus.NOT_SHIPPED).toUpperCase().trim();

    if (!targetStatus) {
      throw new BadRequestException('Target order status is required.');
    }

    if (targetStatus === currentOrderStatus) {
      return order;
    }

    const hasActiveDelhiveryAwb =
      order.deliveryProvider === 'DELHIVERY' &&
      Boolean(String(order.awbNumber || '').trim()) &&
      deliveryStatus !== DeliveryStatus.NOT_SHIPPED &&
      deliveryStatus !== DeliveryStatus.CANCELLED;

    // 1. Cancelled orders/shipments are terminal (only allow reconciling stale non-cancelled orderStatus -> CANCELLED)
    if (currentOrderStatus === OrderStatus.CANCELLED || deliveryStatus === DeliveryStatus.CANCELLED) {
      if (deliveryStatus === DeliveryStatus.CANCELLED && targetStatus === OrderStatus.CANCELLED) {
        order.orderStatus = OrderStatus.CANCELLED;
        order.timeline = [
          ...(Array.isArray(order.timeline) ? order.timeline : []).filter(
            (t) => String(t.status || '').toLowerCase() !== 'cancelled',
          ),
          {
            status: 'Cancelled',
            date: new Date().toLocaleString(),
            completed: true,
            note: order.awbNumber
              ? `Delhivery AWB ${order.awbNumber} cancelled`
              : 'Order cancelled by admin',
          },
        ];
        return await order.save();
      }
      throw new BadRequestException(
        `Order #${order.id} is already cancelled and its status cannot be changed.`,
      );
    }

    // 2. Delivered / post-delivery orders cannot revert to pre-delivery states or be cancelled manually
    const postDeliveryStatuses = new Set<string>([
      OrderStatus.DELIVERED,
      OrderStatus.RETURN_REQUESTED,
      OrderStatus.RETURNED,
      OrderStatus.REFUNDED,
    ]);
    if (postDeliveryStatuses.has(currentOrderStatus) || deliveryStatus === DeliveryStatus.DELIVERED) {
      const allowedPostDelivery = new Set<string>([
        OrderStatus.RETURN_REQUESTED,
        OrderStatus.RETURNED,
        OrderStatus.REFUNDED,
      ]);
      if (!allowedPostDelivery.has(targetStatus)) {
        throw new BadRequestException(
          `Order #${order.id} is already delivered (${currentOrderStatus}). Use Returns & Refunds for post-delivery updates.`,
        );
      }
    }

    // 3. Active Delhivery shipment: transit milestones are auto-synced by Delhivery; only cancellation is allowed manually
    if (hasActiveDelhiveryAwb) {
      if (targetStatus !== OrderStatus.CANCELLED) {
        throw new BadRequestException(
          `Order #${order.id} has active Delhivery AWB ${order.awbNumber}. Transit status updates automatically via Delhivery; only cancellation is permitted manually.`,
        );
      }
      if (deliveryStatus === DeliveryStatus.RTO) {
        throw new BadRequestException(
          `Order #${order.id} (AWB ${order.awbNumber}) is in RTO and cannot be cancelled manually.`,
        );
      }
      if (this.deliveryService) {
        const cancelled = await this.deliveryService.cancelShipment(
          order.id,
          'Order cancelled from Admin Dashboard',
        );
        return cancelled.order;
      }
    }

    order.orderStatus = targetStatus;
    if (targetStatus === OrderStatus.DELIVERED) {
      order.paymentStatus = PaymentStatus.PAID;
    }

    const timeline = Array.isArray(order.timeline) ? [...order.timeline] : [];
    const hasMatch = timeline.some((t) => t.status.toLowerCase() === targetStatus.toLowerCase());
    if (hasMatch) {
      order.timeline = timeline.map((t) => {
        if (t.status.toLowerCase() === targetStatus.toLowerCase()) {
          return { ...t, completed: true, date: new Date().toLocaleString() };
        }
        return t;
      });
    } else if (targetStatus === OrderStatus.CANCELLED) {
      order.timeline = [
        ...timeline,
        {
          status: 'Cancelled',
          date: new Date().toLocaleString(),
          completed: true,
          note: 'Order cancelled by admin',
        },
      ];
    }

    return await order.save();
  }

  async cancelOrder(userId: string, orderId: string) {
    let user: UserDocument | null = null;
    if (userId && /^[a-f\d]{24}$/i.test(String(userId))) {
      try {
        user = await this.userModel.findById(userId).exec();
      } catch (_) {
        user = null;
      }
    }

    const ownerFilter = user ? user._id : userId;
    const guestConditions = this.buildGuestOrderConditions(user);
    const ownershipFilter =
      guestConditions.length > 0
        ? { id: orderId, $or: [{ user: ownerFilter }, ...guestConditions] }
        : { id: orderId, user: ownerFilter };

    const order = await this.orderModel.findOne(ownershipFilter).exec();
    if (!order) throw new NotFoundException(`Order #${orderId} not found`);

    if (!order.user && user) {
      order.user = user._id as any;
    }

    order.orderStatus = OrderStatus.CANCELLED;
    order.timeline.push({
      status: 'Cancelled',
      date: new Date().toLocaleString(),
      completed: true,
      note: 'Order cancelled by customer',
    });

    return await order.save();
  }
}
