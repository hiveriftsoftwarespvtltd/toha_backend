import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type ProductDocument = Product & Document;

@Schema({ _id: false })
export class ProductColor {
  @Prop({ required: true })
  name: string;

  @Prop({ required: true })
  hex: string;
}

const ProductColorSchema = SchemaFactory.createForClass(ProductColor);

@Schema({ _id: false })
export class SizeVariant {
  @Prop({ required: true })
  size: string; // e.g. "6-12m", "1-2 Y", "4-5 Y"

  @Prop({ required: true, type: Number })
  price: number; // Selling price for this size

  @Prop({ type: Number })
  mrp: number; // MRP for this size

  @Prop({ default: 10, type: Number })
  stock: number; // Stock units for this size

  @Prop({ default: true })
  isAvailable: boolean; // Availability flag (Y/N)
}

const SizeVariantSchema = SchemaFactory.createForClass(SizeVariant);

@Schema({ timestamps: true })
export class Product {
  @Prop({ required: true, unique: true, index: true })
  id: string;

  @Prop({ required: true, trim: true })
  name: string;

  @Prop({ required: true, index: true, lowercase: true })
  slug: string;

  @Prop({ required: true, index: true })
  category: string; // e.g. Girls, Boys, Siblings

  @Prop({ default: '', index: true })
  subcategory: string; // e.g. Lehenga Choli, Party Gowns, Kurta Sets

  @Prop({ default: '', index: true })
  collectionName: string; // e.g. Festive, Wedding, Party

  @Prop({ default: 'TH-HERITAGE', index: true })
  brand: string;

  @Prop({ required: true, index: true })
  ageRange: string; // e.g. 0-8, 9-12, 13-16

  @Prop({ type: [String], default: [] })
  sizes: string[];

  @Prop({ type: [SizeVariantSchema], default: [] })
  sizeVariants: SizeVariant[];

  @Prop({ type: [ProductColorSchema], default: [] })
  colors: ProductColor[];

  @Prop({ required: true, type: Number, index: true })
  price: number;

  @Prop({ required: true, type: Number })
  mrp: number;

  @Prop({ default: 0, type: Number, min: 0, max: 5 })
  rating: number;

  // Keep historical counts out of catalog responses without modifying old records.
  @Prop({ type: Number, select: false })
  reviewsCount: number;

  @Prop({ default: false, index: true })
  isNew: boolean;

  @Prop({ default: false, index: true })
  isTrending: boolean;

  @Prop({ default: false, index: true })
  isBestseller: boolean;

  @Prop({ default: false, index: true })
  isSale: boolean;

  @Prop({ default: false, index: true })
  isDealOfTheDay: boolean;

  @Prop({ default: 10, type: Number, index: true })
  stock: number;

  @Prop({ default: 10, type: Number })
  lowStockThreshold: number;

  @Prop({ type: [String], required: true })
  images: string[];

  @Prop({ default: '' })
  shortDescription: string;

  @Prop({ default: 'Pure Silk Blend' })
  fabric: string;

  @Prop({ default: 'Dry Clean Only' })
  care: string;

  @Prop({ default: 'Festive' })
  occasion: string;

  @Prop({ default: true, index: true })
  isActive: boolean;
}

export const ProductSchema = SchemaFactory.createForClass(Product);

ProductSchema.index({ createdAt: -1 });
ProductSchema.index({ isActive: 1, createdAt: -1 });
ProductSchema.index({ category: 1, isActive: 1 });
ProductSchema.index({ isSale: 1, isActive: 1 });
ProductSchema.index({ isNew: 1, isActive: 1 });
ProductSchema.index({ isTrending: 1, isActive: 1 });
ProductSchema.index({ price: 1 });
ProductSchema.index({ price: -1 });
ProductSchema.index({ rating: -1 });
ProductSchema.index({ name: 'text', shortDescription: 'text', fabric: 'text' });

