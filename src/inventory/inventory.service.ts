import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { InventoryAdjustment, InventoryAdjustmentDocument } from './schemas/inventory-adjustment.schema';
import { Product, ProductDocument } from '../products/schemas/product.schema';
import { StockAdjustmentType } from '../common/enums';

@Injectable()
export class InventoryService {
  constructor(
    @InjectModel(InventoryAdjustment.name) private inventoryModel: Model<InventoryAdjustmentDocument>,
    @InjectModel(Product.name) private productModel: Model<ProductDocument>,
  ) {}

  private normalizeSizeKey(size?: string): string {
    return String(size || '').trim().toLowerCase().replace(/\s+/g, '');
  }

  private async findProductOrThrow(productId: string): Promise<ProductDocument> {
    const cleanId = String(productId || '').trim();
    let product = await this.productModel.findOne({ id: cleanId }).exec();
    if (!product && /^[a-f\d]{24}$/i.test(cleanId)) {
      try {
        product = await this.productModel.findById(cleanId).exec();
      } catch {
        // ignore
      }
    }
    if (!product) {
      throw new NotFoundException(`Product #${productId} not found`);
    }
    return product;
  }

  private computeTotalVariantStock(variants: any[]): number {
    return (variants || []).reduce((sum, v) => {
      if (v?.isAvailable === false) return sum;
      return sum + Math.max(0, Math.floor(Number(v?.stock) || 0));
    }, 0);
  }

  async getInventoryList() {
    const products = await this.productModel
      .find()
      .select('id name category subcategory price mrp stock lowStockThreshold sizes sizeVariants images isSale rating isActive')
      .sort({ stock: 1, name: 1 })
      .exec();

    return products.map((p: any) => {
      const obj = typeof p.toObject === 'function' ? p.toObject() : { ...p };
      const variants = Array.isArray(obj.sizeVariants) ? obj.sizeVariants : [];
      const syncedStock =
        variants.length > 0
          ? this.computeTotalVariantStock(variants)
          : Math.max(0, Math.floor(Number(obj.stock) || 0));
      return {
        ...obj,
        stock: syncedStock,
        lowStockThreshold:
          obj.lowStockThreshold !== undefined && obj.lowStockThreshold !== null
            ? Math.max(0, Number(obj.lowStockThreshold))
            : 10,
      };
    });
  }

  async getLowStockProducts(threshold = 10) {
    const list = await this.getInventoryList();
    return list.filter((p) => {
      const limit = p.lowStockThreshold ?? threshold;
      return (p.stock || 0) <= limit;
    });
  }

  async adjustStock(
    productId: string,
    adjustmentQty: number,
    reason = 'Manual Adjustment',
    options?: {
      size?: string;
      mode?: 'delta' | 'set';
      exactStock?: number;
      lowStockThreshold?: number;
      adminId?: string;
    },
  ) {
    const product = await this.findProductOrThrow(productId);
    const mode = options?.mode === 'set' ? 'set' : 'delta';
    const cleanSize = String(options?.size || '').trim();
    const targetSizeKey = this.normalizeSizeKey(cleanSize);

    let prevStockForLog = Math.max(0, Math.floor(Number(product.stock) || 0));
    let newStockForLog = prevStockForLog;
    let deltaForLog = 0;

    if (
      options?.lowStockThreshold !== undefined &&
      options?.lowStockThreshold !== null &&
      Number.isFinite(Number(options.lowStockThreshold))
    ) {
      product.lowStockThreshold = Math.max(0, Math.floor(Number(options.lowStockThreshold)));
    }

    const variants = Array.isArray(product.sizeVariants) ? product.sizeVariants : [];
    const hasVariants = variants.length > 0;

    if (hasVariants && targetSizeKey) {
      const matched = variants.find(
        (v: any) => this.normalizeSizeKey(v?.size) === targetSizeKey,
      );
      if (!matched) {
        throw new BadRequestException(`Size "${cleanSize}" not found on Product #${product.id}`);
      }

      prevStockForLog = Math.max(0, Math.floor(Number(matched.stock) || 0));
      if (mode === 'set') {
        const target = Number(options?.exactStock);
        if (!Number.isFinite(target) || target < 0) {
          throw new BadRequestException('Stock quantity must be 0 or higher.');
        }
        newStockForLog = Math.floor(target);
      } else {
        const delta = Number(adjustmentQty);
        if (!Number.isFinite(delta)) {
          throw new BadRequestException('Adjustment quantity must be a valid number.');
        }
        newStockForLog = Math.max(0, prevStockForLog + Math.trunc(delta));
      }

      deltaForLog = newStockForLog - prevStockForLog;
      matched.stock = newStockForLog;
      matched.isAvailable = newStockForLog > 0;
      product.markModified('sizeVariants');
      product.stock = this.computeTotalVariantStock(variants);
    } else {
      prevStockForLog = hasVariants
        ? this.computeTotalVariantStock(variants)
        : Math.max(0, Math.floor(Number(product.stock) || 0));

      if (mode === 'set') {
        const target = Number(options?.exactStock);
        if (!Number.isFinite(target) || target < 0) {
          throw new BadRequestException('Stock quantity must be 0 or higher.');
        }
        newStockForLog = Math.floor(target);
      } else {
        const delta = Number(adjustmentQty);
        if (!Number.isFinite(delta)) {
          throw new BadRequestException('Adjustment quantity must be a valid number.');
        }
        newStockForLog = Math.max(0, prevStockForLog + Math.trunc(delta));
      }

      deltaForLog = newStockForLog - prevStockForLog;
      product.stock = newStockForLog;
    }

    await product.save();

    const logType =
      deltaForLog > 0
        ? StockAdjustmentType.ADD
        : deltaForLog < 0
          ? StockAdjustmentType.REMOVE
          : StockAdjustmentType.MANUAL_ADJUSTMENT;

    const log = await new this.inventoryModel({
      productId: product.id,
      productName: product.name,
      size: cleanSize,
      previousStock: prevStockForLog,
      adjustment: deltaForLog,
      newStock: newStockForLog,
      type: logType,
      reason: String(reason || 'Manual Adjustment').trim(),
      ...(options?.adminId && /^[a-f\d]{24}$/i.test(options.adminId)
        ? { admin: options.adminId }
        : {}),
      ...(options?.adminId === 'env-admin' ? { adminActor: options.adminId } : {}),
    }).save();

    return { product, log };
  }

  async updateThreshold(productId: string, threshold: number) {
    const num = Math.floor(Number(threshold));
    if (!Number.isFinite(num) || num < 0) {
      throw new BadRequestException('Reorder threshold must be 0 or higher.');
    }
    const product = await this.findProductOrThrow(productId);
    product.lowStockThreshold = num;
    await product.save();
    return product;
  }

  async getAllLogs(limit = 50) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    return await this.inventoryModel
      .find()
      .sort({ createdAt: -1 })
      .limit(safeLimit)
      .exec();
  }

  async getLogsForProduct(productId: string) {
    return await this.inventoryModel.find({ productId }).sort({ createdAt: -1 }).exec();
  }
}
