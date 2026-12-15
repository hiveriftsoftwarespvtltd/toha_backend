import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Order, OrderDocument } from '../orders/schemas/order.schema';
import { Product, ProductDocument } from '../products/schemas/product.schema';
import { User, UserDocument } from '../users/schemas/user.schema';

@Injectable()
export class AnalyticsService {
  constructor(
    @InjectModel(Order.name) private orderModel: Model<OrderDocument>,
    @InjectModel(Product.name) private productModel: Model<ProductDocument>,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
  ) {}

  private buildSalesTrends(activeOrders: any[]) {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    // 1. Today (4 x 6-hour windows)
    const todaySlots = [
      { label: '12AM-6AM', startH: 0, endH: 6, value: 0, orders: 0 },
      { label: '6AM-12PM', startH: 6, endH: 12, value: 0, orders: 0 },
      { label: '12PM-6PM', startH: 12, endH: 18, value: 0, orders: 0 },
      { label: '6PM-12AM', startH: 18, endH: 24, value: 0, orders: 0 },
    ];
    for (const o of activeOrders) {
      const dt = new Date(o?.createdAt || 0);
      if (Number.isNaN(dt.getTime()) || dt < startOfToday) continue;
      const hr = dt.getHours();
      const slot = todaySlots.find((s) => hr >= s.startH && hr < s.endH);
      if (slot) {
        slot.value += Number(o.totalAmount || 0);
        slot.orders += 1;
      }
    }

    // 2. Last 7 Days (chronological)
    const dayFormatter = new Intl.DateTimeFormat('en-IN', {
      weekday: 'short',
      day: 'numeric',
    });
    const last7Days: { key: string; label: string; value: number; orders: number }[] = [];
    const dayBucketMap = new Map<string, any>();
    for (let i = 6; i >= 0; i--) {
      const d = new Date(startOfToday);
      d.setDate(d.getDate() - i);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const bucket = { key, label: dayFormatter.format(d), value: 0, orders: 0 };
      last7Days.push(bucket);
      dayBucketMap.set(key, bucket);
    }
    for (const o of activeOrders) {
      const dt = new Date(o?.createdAt || 0);
      if (Number.isNaN(dt.getTime())) continue;
      const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
      const bucket = dayBucketMap.get(key);
      if (bucket) {
        bucket.value += Number(o.totalAmount || 0);
        bucket.orders += 1;
      }
    }

    // 3. Last 30 Days (4 weekly buckets)
    const weeks30 = [
      { label: 'Days 1-7', minAge: 22, maxAge: 29, value: 0, orders: 0 },
      { label: 'Days 8-14', minAge: 15, maxAge: 21, value: 0, orders: 0 },
      { label: 'Days 15-21', minAge: 8, maxAge: 14, value: 0, orders: 0 },
      { label: 'Last 7d', minAge: 0, maxAge: 7, value: 0, orders: 0 },
    ];
    for (const o of activeOrders) {
      const dt = new Date(o?.createdAt || 0);
      if (Number.isNaN(dt.getTime())) continue;
      const ageDays = Math.floor((startOfToday.getTime() - new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime()) / 86400000);
      const wk = weeks30.find((w) => ageDays >= w.minAge && ageDays <= w.maxAge);
      if (wk) {
        wk.value += Number(o.totalAmount || 0);
        wk.orders += 1;
      }
    }

    // 4. Last 3 Months & 1 Year (chronological calendar months)
    const monthLabelFmt = new Intl.DateTimeFormat('en-IN', { month: 'short' });
    const buildMonthlyBuckets = (monthsCount: number) => {
      const list: { key: string; label: string; value: number; orders: number }[] = [];
      const map = new Map<string, any>();
      for (let i = monthsCount - 1; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        const bucket = { key, label: monthLabelFmt.format(d), value: 0, orders: 0 };
        list.push(bucket);
        map.set(key, bucket);
      }
      for (const o of activeOrders) {
        const dt = new Date(o?.createdAt || 0);
        if (Number.isNaN(dt.getTime())) continue;
        const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
        const bucket = map.get(key);
        if (bucket) {
          bucket.value += Number(o.totalAmount || 0);
          bucket.orders += 1;
        }
      }
      return list.map(({ label, value, orders }) => ({ label, value, orders }));
    };

    return {
      Today: todaySlots.map(({ label, value, orders }) => ({ label, value, orders })),
      '7 Days': last7Days.map(({ label, value, orders }) => ({ label, value, orders })),
      '30 Days': weeks30.map(({ label, value, orders }) => ({ label, value, orders })),
      '3 Months': buildMonthlyBuckets(3),
      '1 Year': buildMonthlyBuckets(12),
    };
  }

  async getDashboardOverview() {
    const [orders, products, totalCustomers] = await Promise.all([
      this.orderModel.find().sort({ createdAt: -1 }).lean().exec(),
      this.productModel.find().lean().exec(),
      this.userModel.countDocuments({ role: 'CUSTOMER' }).exec(),
    ]);

    const totalOrders = orders.length;
    const isCancelled = (o: any) =>
      String(o?.orderStatus || '').trim().toUpperCase() === 'CANCELLED';
    const isDelivered = (o: any) =>
      String(o?.orderStatus || '').trim().toUpperCase() === 'DELIVERED';
    const isActionPending = (o: any) => {
      const st = String(o?.orderStatus || '').trim().toUpperCase();
      return st === 'PENDING' || st === 'CONFIRMED' || st === 'PROCESSING';
    };

    const activeOrders = orders.filter((o) => !isCancelled(o));
    const cancelledOrdersList = orders.filter((o) => isCancelled(o));

    const totalRevenue = activeOrders.reduce(
      (sum, o) => sum + Number(o.totalAmount || 0),
      0,
    );
    const pendingOrders = orders.filter(isActionPending).length;
    const deliveredOrders = orders.filter(isDelivered).length;
    const cancelledOrders = cancelledOrdersList.length;
    const refundAmountTotal = cancelledOrdersList.reduce(
      (sum, o) => sum + Number(o.totalAmount || 0),
      0,
    );

    // Build real category sales exclusively from non-cancelled order items
    const productById = new Map<string, any>();
    for (const p of products) {
      if (p?.id) productById.set(String(p.id), p);
      if (p?._id) productById.set(String(p._id), p);
    }

    const categorySalesMap: Record<string, number> = {};
    let totalCategorySales = 0;
    for (const o of activeOrders) {
      for (const item of o.items || []) {
        const prod = productById.get(String(item?.productId || ''));
        const cat = String(prod?.category || 'Festive Wear').trim() || 'Other';
        const lineTotal = (Number(item?.price) || 0) * Math.max(1, Number(item?.qty) || 1);
        categorySalesMap[cat] = (categorySalesMap[cat] || 0) + lineTotal;
        totalCategorySales += lineTotal;
      }
    }

    const categorySales = Object.entries(categorySalesMap)
      .map(([category, sales]) => ({
        category,
        sales,
        percentage:
          totalCategorySales > 0 ? Math.round((sales / totalCategorySales) * 100) : 0,
      }))
      .sort((a, b) => b.sales - a.sales);

    // Real payment method split across all orders
    const pmCounts: Record<string, { count: number; amount: number }> = {};
    for (const o of orders) {
      const method = String(o?.paymentMethod || 'Prepaid').trim() || 'Prepaid';
      if (!pmCounts[method]) pmCounts[method] = { count: 0, amount: 0 };
      pmCounts[method].count += 1;
      pmCounts[method].amount += Number(o?.totalAmount || 0);
    }
    const paymentMethodSplit = Object.entries(pmCounts)
      .map(([method, stats]) => ({
        method,
        count: stats.count,
        amount: stats.amount,
        percentage: totalOrders > 0 ? Math.round((stats.count / totalOrders) * 100) : 0,
      }))
      .sort((a, b) => b.count - a.count);

    const lowStockProducts = products
      .filter((p: any) => {
        const threshold =
          p?.lowStockThreshold !== undefined && p?.lowStockThreshold !== null
            ? Math.max(0, Number(p.lowStockThreshold))
            : 10;
        return Number(p?.stock || 0) <= threshold;
      })
      .slice(0, 8);

    const recentOrders = orders.slice(0, 10);
    const salesTrend = this.buildSalesTrends(activeOrders);

    return {
      totalRevenue,
      totalOrders,
      totalCustomers,
      activeCustomers: totalCustomers,
      pendingOrders,
      processingOrders: pendingOrders,
      deliveredOrders,
      cancelledOrders,
      refundAmountTotal,
      lowStockProducts,
      recentOrders,
      categorySales,
      paymentMethodSplit,
      salesTrend,
      averageOrderValue:
        activeOrders.length > 0 ? Math.round(totalRevenue / activeOrders.length) : 0,
      generatedAt: new Date().toISOString(),
    };
  }

  async getAnalyticsData(period = '30d') {
    const overview = await this.getDashboardOverview();
    return {
      period,
      metrics: overview,
      categoryShare: overview.categorySales,
      monthlyRevenue: (overview.salesTrend['1 Year'] || []).map((m) => ({
        month: m.label,
        revenue: m.value,
        orders: m.orders,
      })),
    };
  }
}
