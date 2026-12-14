import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';
import { DeliveryStatus } from '../common/enums';

export type DeliveryShipmentDocument = DeliveryShipment & Document;

@Schema({ timestamps: true })
export class DeliveryShipment {
  @Prop({ required: true, unique: true, index: true })
  orderId: string;

  @Prop({ default: 'FORWARD' })
  shipmentType: string; // 'FORWARD' | 'REVERSE'

  @Prop({ default: '', index: true })
  parentOrderId: string;

  @Prop({ default: 'DELHIVERY', index: true })
  provider: string;

  @Prop({ default: 'staging' })
  environment: string;

  @Prop({ index: true, sparse: true })
  awbNumber?: string;

  @Prop({ default: '' })
  shipmentId: string;

  @Prop({ default: '' })
  idempotencyKey: string;

  @Prop({ default: false })
  isCreatingLock: boolean;

  @Prop({ type: String, enum: DeliveryStatus, default: DeliveryStatus.NOT_SHIPPED, index: true })
  status: DeliveryStatus;

  @Prop({ default: '' })
  pickupLocation: string;

  @Prop({ default: 'Pre-paid' })
  paymentMode: string;

  @Prop({ default: 0, type: Number })
  codAmount: number;

  @Prop({ default: 'Express' })
  shippingMode: string;

  @Prop({ default: 0, type: Number })
  packageWeight: number;

  @Prop({ default: 0, type: Number })
  packageLength: number;

  @Prop({ default: 0, type: Number })
  packageBreadth: number;

  @Prop({ default: 0, type: Number })
  packageHeight: number;

  @Prop({ default: 0, type: Number })
  estimatedShippingCharges: number;

  @Prop({ default: 0, type: Number })
  shippingCharges: number;

  @Prop({ type: Object, default: null })
  shippingLabel: any;

  @Prop({ default: '' })
  pickupRequestId: string;

  @Prop({ default: '' })
  pickupRequestStatus: string;

  @Prop({ default: '' })
  pickupScheduledDate: string;

  @Prop({ type: Object, default: null })
  pickupRequestResponse: any;

  @Prop({ type: [Object], default: [] })
  trackingEvents: Record<string, any>[];

  @Prop({ type: Object, default: null })
  manifestResponse: any;

  @Prop({ default: '' })
  lastApiAction: string;

  @Prop({ default: '' })
  lastApiError: string;

  @Prop({ type: Date, default: null })
  shipmentCreatedAt: Date;

  @Prop({ type: Date, default: null })
  deliveredAt: Date;

  @Prop({ type: Date, default: null })
  lastTrackingUpdate: Date;
}

export const DeliveryShipmentSchema = SchemaFactory.createForClass(DeliveryShipment);
