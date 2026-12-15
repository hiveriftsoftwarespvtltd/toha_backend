import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type StoreSettingsDocument = StoreSettings & Document;

@Schema({ timestamps: true })
export class StoreSettings {
  @Prop({ default: 'Tohay Kids Festive Wear' })
  storeName: string;

  @Prop({ default: 'Tohay Kids' })
  legalEntityName: string;

  @Prop({ default: '08AXXPK4042L1ZU' })
  gstin: string;

  @Prop({ default: 'AXXPK4042L' })
  pan: string;

  @Prop({ default: 'Rajasthan' })
  state: string;

  @Prop({ default: '6209' })
  hsnCode: string;

  @Prop({ default: 'INV-' })
  invoicePrefix: string;

  @Prop({ default: 'info@tohaykids.com' })
  contactEmail: string;

  @Prop({ default: '+91 92618 74142' })
  supportPhone: string;

  @Prop({ default: '₹' })
  currencySymbol: string;

  @Prop({ default: 'INR' })
  currencyCode: string;

  @Prop({ default: '7-KHA-9 Jaipur Jawahar Nagar Sector 7 behind old Antra Hospital, Jaipur, Rajasthan, India 302004' })
  address: string;

  @Prop({ default: 1500, type: Number })
  freeShippingThreshold: number;

  @Prop({ default: 99, type: Number })
  standardShippingFee: number;

  @Prop({ default: 5, type: Number })
  gstTaxRate: number;

  @Prop({ type: [String], default: [] })
  customSizes: string[];

  @Prop({ type: Object, default: {} })
  customSizeAges: Record<string, string>;
}

export const StoreSettingsSchema = SchemaFactory.createForClass(StoreSettings);
