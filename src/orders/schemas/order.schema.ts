import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';
import { OrderStatus, PaymentStatus, DeliveryStatus } from '../../common/enums';

export type OrderDocument = Order & Document;

@Schema({ _id: false })
export class OrderItem {
  @Prop({ required: true })
  productId: string;

  @Prop({ required: true })
  name: string;

  @Prop({ required: true, type: Number })
  price: number;

  @Prop({ required: true, type: Number })
  qty: number;

  @Prop({ required: true })
  size: string;

  @Prop({ default: '' })
  image: string;
}

const OrderItemSchema = SchemaFactory.createForClass(OrderItem);

@Schema({ _id: false })
export class OrderTimeline {
  @Prop({ required: true })
  status: string;

  @Prop({ required: true })
  date: string;

  @Prop({ default: false })
  completed: boolean;

  @Prop({ default: '' })
  note: string;
}

const OrderTimelineSchema = SchemaFactory.createForClass(OrderTimeline);

@Schema({ _id: false })
export class OrderCourier {
  @Prop({ default: 'BlueDart / Delhivery' })
  name: string;

  @Prop({ default: '' })
  trackingNumber: string;
}

const OrderCourierSchema = SchemaFactory.createForClass(OrderCourier);

@Schema({ _id: false })
export class OrderAddress {
  @Prop({ default: '' })
  flat: string;

  @Prop({ default: '' })
  street: string;

  @Prop({ default: '' })
  city: string;

  @Prop({ default: '' })
  state: string;

  @Prop({ default: '' })
  pincode: string;
}

const OrderAddressSchema = SchemaFactory.createForClass(OrderAddress);

@Schema({ _id: false })
export class OrderTrackingEvent {
  @Prop({ required: true })
  status: string;

  @Prop({ default: '' })
  statusCode: string;

  @Prop({ default: '' })
  statusType: string;

  @Prop({ default: '' })
  location: string;

  @Prop({ default: '' })
  instructions: string;

  @Prop({ required: true })
  timestamp: string;
}

const OrderTrackingEventSchema = SchemaFactory.createForClass(OrderTrackingEvent);

@Schema({ timestamps: true })
export class Order {
  @Prop({ required: true, unique: true, index: true })
  id: string; // e.g. TK10482 or TH-10495

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: false, default: null, index: true })
  user: MongooseSchema.Types.ObjectId | null;

  @Prop({ required: true })
  customerName: string;

  @Prop({ required: true, index: true })
  customerEmail: string;

  @Prop({ default: '', index: true })
  customerPhone: string;

  @Prop({ type: [OrderItemSchema], required: true })
  items: OrderItem[];

  @Prop({ required: true, type: Number })
  itemsCount: number;

  @Prop({ required: true, type: Number })
  subtotal: number;

  @Prop({ default: 0, type: Number })
  discount: number;

  @Prop({ default: 0, type: Number })
  shipping: number;

  @Prop({ default: 0, type: Number })
  tax: number;

  @Prop({ required: true, type: Number })
  totalAmount: number;

  @Prop({ default: 'Cash on Delivery' })
  paymentMethod: string;

  @Prop({ type: String, enum: PaymentStatus, default: PaymentStatus.PENDING, index: true })
  paymentStatus: PaymentStatus;

  @Prop({ type: String, enum: OrderStatus, default: OrderStatus.PROCESSING, index: true })
  orderStatus: OrderStatus;

  @Prop({ type: OrderAddressSchema, required: true })
  shippingAddress: OrderAddress;

  @Prop({ type: [OrderTimelineSchema], default: [] })
  timeline: OrderTimeline[];

  @Prop({ type: OrderCourierSchema, default: () => ({ name: 'BlueDart Express', trackingNumber: '' }) })
  courier: OrderCourier;

  @Prop({ default: '' })
  razorpayOrderId: string;

  @Prop({ default: '' })
  razorpayPaymentId: string;

  @Prop({ default: '' })
  pricingHash: string;

  @Prop({ default: '' })
  notes: string;

  @Prop({ default: '' })
  gstin: string;

  @Prop({ default: false })
  marketingConsent: boolean;

  @Prop({ type: Object, default: null })
  billingAddress: any;

  @Prop({ type: Object, default: null })
  selection: any;

  // --- DELHIVERY B2C FORWARD DELIVERY FIELDS ---
  @Prop({ default: '', index: true })
  deliveryProvider: string;

  @Prop({ type: String, enum: DeliveryStatus, default: DeliveryStatus.NOT_SHIPPED, index: true })
  deliveryStatus: DeliveryStatus;

  @Prop({ default: '', index: true })
  awbNumber: string;

  @Prop({ default: '', index: true })
  shipmentId: string;

  @Prop({ default: '' })
  pickupLocation: string;

  @Prop({ default: 0, type: Number })
  shippingCharges: number;

  @Prop({ default: 0, type: Number })
  estimatedShippingCharges: number;

  @Prop({ default: 0, type: Number })
  packageWeight: number;

  @Prop({ default: 0, type: Number })
  packageLength: number;

  @Prop({ default: 0, type: Number })
  packageBreadth: number;

  @Prop({ default: 0, type: Number })
  packageHeight: number;

  @Prop({ type: Object, default: null })
  shippingLabel: any;

  @Prop({ default: '' })
  pickupRequestStatus: string;

  @Prop({ default: '' })
  pickupRequestId: string;

  @Prop({ default: '' })
  pickupScheduledDate: string;

  @Prop({ type: [OrderTrackingEventSchema], default: [] })
  trackingEvents: OrderTrackingEvent[];

  @Prop({ type: Date, default: null })
  shipmentCreatedAt: Date;

  @Prop({ type: Date, default: null })
  deliveredAt: Date;

  @Prop({ type: Date, default: null })
  lastTrackingUpdate: Date;

  // --- DELHIVERY B2C REVERSE PICKUP (RVP) FIELDS ---
  @Prop({ default: '' })
  reverseDeliveryProvider: string;

  @Prop({ type: String, enum: DeliveryStatus, default: DeliveryStatus.NOT_SHIPPED })
  reverseDeliveryStatus: DeliveryStatus;

  @Prop({ default: '', index: true })
  reverseAwbNumber: string;

  @Prop({ default: '' })
  reverseShipmentId: string;

  @Prop({ default: '' })
  reverseType: string; // 'RETURN' | 'EXCHANGE'

  @Prop({ default: '' })
  reverseReason: string;

  @Prop({ type: [OrderTrackingEventSchema], default: [] })
  reverseTrackingEvents: OrderTrackingEvent[];

  @Prop({ type: Date, default: null })
  reverseCreatedAt: Date;

  @Prop({ type: Date, default: null })
  reverseDeliveredAt: Date;

  @Prop({ type: Date, default: null })
  lastReverseTrackingUpdate: Date;
}

export const OrderSchema = SchemaFactory.createForClass(Order);

OrderSchema.index({ deliveryProvider: 1, deliveryStatus: 1 });
