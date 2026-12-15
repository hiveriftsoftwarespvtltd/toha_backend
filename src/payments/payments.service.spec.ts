import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { PaymentStatus, OrderStatus } from '../common/enums';
import { PaymentsService } from './payments.service';

describe('PaymentsService.findAllAdminPayments clean ledger', () => {
  it('filters out internal indisell quote/idempotency blobs, enriches order context, and backfills missing orders', async () => {
    const paymentDocs = [
      {
        txnId: 'TXN-30749',
        orderId: 'TK81824',
        customerName: 'K Prateek Prateek',
        amount: 1499,
        method: 'Razorpay Magic Checkout',
        status: PaymentStatus.PAID,
        gatewayTxnId: 'pay_UCINRpAW5ZuUPQ',
        createdAt: '2026-12-15T10:50:39Z',
      },
      {
        txnId: 'quote_qt_e2d36945',
        orderId: 'cart_g_7j5',
        customerName: '{"quoteId":"qt_e2d36945"}',
        amount: 12555,
        method: 'indisell_quote',
        status: PaymentStatus.PENDING,
        gatewayTxnId: 'v1',
      },
    ];

    const orderDocs = [
      {
        id: 'TK81824',
        customerName: 'K Prateek Prateek',
        customerPhone: '+917877008931',
        orderStatus: OrderStatus.CANCELLED,
        paymentStatus: PaymentStatus.PAID,
        paymentMethod: 'Razorpay Magic Checkout',
        totalAmount: 1499,
        razorpayPaymentId: 'pay_UCINRpAW5ZuUPQ',
        createdAt: '2026-12-15T10:50:39Z',
      },
      {
        id: 'TK10099',
        customerName: 'COD Buyer',
        customerPhone: '+919811100000',
        orderStatus: OrderStatus.PROCESSING,
        paymentStatus: PaymentStatus.COD,
        paymentMethod: 'COD',
        totalAmount: 999,
        createdAt: '2026-12-15T11:00:00Z',
      },
    ];

    const paymentModelMock: any = {
      find: (query: any = {}) => ({
        sort: () => ({
          lean: () => ({
            exec: async () =>
              paymentDocs.filter((p) => {
                const blocked = query?.method?.$nin || [];
                if (blocked.includes(p.method)) return false;
                if (query?.txnId?.$not instanceof RegExp && query.txnId.$not.test(p.txnId)) {
                  return false;
                }
                return true;
              }),
          }),
        }),
      }),
    };

    const orderModelMock: any = {
      find: () => ({
        select: () => ({
          sort: () => ({
            lean: () => ({
              exec: async () => orderDocs,
            }),
          }),
        }),
      }),
    };

    const configMock: any = { get: () => '' };
    const service = new PaymentsService(configMock, paymentModelMock, orderModelMock);

    const rows = await service.findAllAdminPayments();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].txnId, 'TXN-30749');
    assert.equal(rows[0].gatewayTxnId, 'pay_UCINRpAW5ZuUPQ');
    assert.equal(rows[0].orderStatus, OrderStatus.CANCELLED);
    assert.equal(rows[1].orderId, 'TK10099');
    assert.equal(rows[1].txnId, 'TXN-TK10099');
  });
});
