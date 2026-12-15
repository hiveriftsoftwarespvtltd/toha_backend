import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { DeliveryStatus, OrderStatus, PaymentStatus } from '../common/enums';
import { OrdersService } from './orders.service';

describe('OrdersService.updateOrderStatus state-based locks', () => {
  const createService = (initialOrder: Record<string, any>, cancelCalls: string[] = []) => {
    let stored: Record<string, any> = {
      ...initialOrder,
      save: async () => stored,
    };

    const orderModelMock: any = {
      findOne: ({ id }: any) => ({
        exec: async () => (stored.id === id ? stored : null),
      }),
    };

    const deliveryServiceMock: any = {
      cancelShipment: async (orderId: string) => {
        cancelCalls.push(orderId);
        stored.orderStatus = OrderStatus.CANCELLED;
        stored.deliveryStatus = DeliveryStatus.CANCELLED;
        return { order: stored };
      },
    };

    const service = new OrdersService(
      orderModelMock,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      deliveryServiceMock,
    );

    return { service, getOrder: () => stored };
  };

  it('allows pre-dispatch transitions when no Delhivery AWB is active', async () => {
    const { service, getOrder } = createService({
      id: 'TK10001',
      orderStatus: OrderStatus.PENDING,
      deliveryStatus: DeliveryStatus.NOT_SHIPPED,
      paymentStatus: PaymentStatus.COD,
      timeline: [],
    });

    await service.updateOrderStatus('TK10001', OrderStatus.CONFIRMED);
    assert.equal(getOrder().orderStatus, OrderStatus.CONFIRMED);

    await service.updateOrderStatus('TK10001', OrderStatus.PROCESSING);
    assert.equal(getOrder().orderStatus, OrderStatus.PROCESSING);
  });

  it('blocks manual transit changes when active Delhivery AWB exists, but routes CANCELLED to Delhivery cancelShipment', async () => {
    const cancelCalls: string[] = [];
    const { service, getOrder } = createService(
      {
        id: 'TK10002',
        orderStatus: OrderStatus.CONFIRMED,
        deliveryProvider: 'DELHIVERY',
        deliveryStatus: DeliveryStatus.MANIFESTED,
        awbNumber: '75433210000099',
        timeline: [],
      },
      cancelCalls,
    );

    await assert.rejects(
      () => service.updateOrderStatus('TK10002', OrderStatus.SHIPPED),
      BadRequestException,
    );
    await assert.rejects(
      () => service.updateOrderStatus('TK10002', OrderStatus.DELIVERED),
      BadRequestException,
    );

    await service.updateOrderStatus('TK10002', OrderStatus.CANCELLED);
    assert.deepEqual(cancelCalls, ['TK10002']);
    assert.equal(getOrder().orderStatus, OrderStatus.CANCELLED);
    assert.equal(getOrder().deliveryStatus, DeliveryStatus.CANCELLED);
  });

  it('blocks transitions on cancelled orders while allowing stale CONFIRMED -> CANCELLED reconciliation', async () => {
    const { service, getOrder } = createService({
      id: 'TK87833',
      orderStatus: OrderStatus.CONFIRMED,
      deliveryProvider: 'DELHIVERY',
      deliveryStatus: DeliveryStatus.CANCELLED,
      awbNumber: '75433210000055',
      timeline: [],
    });

    await assert.rejects(
      () => service.updateOrderStatus('TK87833', OrderStatus.PROCESSING),
      BadRequestException,
    );

    await service.updateOrderStatus('TK87833', OrderStatus.CANCELLED);
    assert.equal(getOrder().orderStatus, OrderStatus.CANCELLED);

    await assert.rejects(
      () => service.updateOrderStatus('TK87833', OrderStatus.CONFIRMED),
      BadRequestException,
    );
  });

  it('blocks reverting or cancelling already DELIVERED orders', async () => {
    const { service } = createService({
      id: 'TK10003',
      orderStatus: OrderStatus.DELIVERED,
      deliveryProvider: 'DELHIVERY',
      deliveryStatus: DeliveryStatus.DELIVERED,
      awbNumber: '75433210000100',
      timeline: [],
    });

    await assert.rejects(
      () => service.updateOrderStatus('TK10003', OrderStatus.SHIPPED),
      BadRequestException,
    );
    await assert.rejects(
      () => service.updateOrderStatus('TK10003', OrderStatus.CANCELLED),
      BadRequestException,
    );
  });
});
