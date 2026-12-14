import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Order, OrderSchema } from '../orders/schemas/order.schema';
import {
  StoreSettings,
  StoreSettingsSchema,
} from '../settings/schemas/settings.schema';
import {
  ReturnRequest,
  ReturnRequestSchema,
} from '../returns/schemas/return.schema';
import { DelhiveryService } from './delhivery.service';
import { DeliverySyncScheduler } from './delivery-sync.scheduler';
import { DeliveryController } from './delivery.controller';
import { DeliveryShipment, DeliveryShipmentSchema } from './delivery.schema';
import { DeliveryService } from './delivery.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Order.name, schema: OrderSchema },
      { name: DeliveryShipment.name, schema: DeliveryShipmentSchema },
      { name: StoreSettings.name, schema: StoreSettingsSchema },
      { name: ReturnRequest.name, schema: ReturnRequestSchema },
    ]),
  ],
  controllers: [DeliveryController],
  providers: [DeliveryService, DelhiveryService, DeliverySyncScheduler],
  exports: [DeliveryService, DelhiveryService, DeliverySyncScheduler],
})
export class DeliveryModule {}
