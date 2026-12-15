import { Controller, Get, Patch, Body, Param, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { InventoryService } from './inventory.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';
import { UserDocument } from '../users/schemas/user.schema';
import { Role } from '../common/enums';

@ApiTags('Inventory Management')
@Controller('inventory')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@ApiBearerAuth()
export class InventoryController {
  constructor(private readonly inventoryService: InventoryService) {}

  @Get()
  @ApiOperation({ summary: 'Admin: Get overall inventory list with live stock levels' })
  async getInventory() {
    const data = await this.inventoryService.getInventoryList();
    return { success: true, message: 'Inventory list retrieved', data };
  }

  @Get('low-stock')
  @ApiOperation({ summary: 'Admin: Get low stock product alerts' })
  async getLowStock(@Query('threshold') threshold?: number) {
    const data = await this.inventoryService.getLowStockProducts(threshold ? Number(threshold) : 10);
    return { success: true, message: 'Low stock products retrieved', data };
  }

  @Get('logs')
  @ApiOperation({ summary: 'Admin: Get recent stock adjustment audit logs across warehouse' })
  async getAllLogs(@Query('limit') limit?: number) {
    const data = await this.inventoryService.getAllLogs(limit ? Number(limit) : 50);
    return { success: true, message: 'Inventory audit logs retrieved', data };
  }

  @Patch(':productId/adjust')
  @ApiOperation({ summary: 'Admin: Adjust total or size-wise stock quantity (+ / - / set)' })
  async adjustStock(
    @Param('productId') productId: string,
    @CurrentUser() admin: UserDocument,
    @Body()
    body: {
      adjustment?: number;
      reason?: string;
      size?: string;
      mode?: 'delta' | 'set';
      exactStock?: number;
      lowStockThreshold?: number;
    },
  ) {
    const data = await this.inventoryService.adjustStock(
      productId,
      Number(body?.adjustment || 0),
      body?.reason,
      {
        size: body?.size,
        mode: body?.mode,
        exactStock: body?.exactStock,
        lowStockThreshold: body?.lowStockThreshold,
        adminId: admin?._id ? String(admin._id) : undefined,
      },
    );
    return {
      success: true,
      message: `Stock updated for Product #${productId}`,
      data: data.product,
      log: data.log,
    };
  }

  @Patch(':productId/threshold')
  @ApiOperation({ summary: 'Admin: Update reorder low-stock threshold for a product' })
  async updateThreshold(
    @Param('productId') productId: string,
    @Body('lowStockThreshold') lowStockThreshold: number,
  ) {
    const data = await this.inventoryService.updateThreshold(productId, lowStockThreshold);
    return {
      success: true,
      message: `Reorder threshold updated for Product #${productId}`,
      data,
    };
  }

  @Get(':productId/logs')
  @ApiOperation({ summary: 'Admin: Get stock adjustment audit logs for a product' })
  async getLogs(@Param('productId') productId: string) {
    const data = await this.inventoryService.getLogsForProduct(productId);
    return { success: true, message: 'Stock adjustment logs retrieved', data };
  }
}
