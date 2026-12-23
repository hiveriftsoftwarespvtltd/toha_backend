import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { Role } from '../common/enums';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { CreateProductDto, UpdateProductDto } from './dto/create-product.dto';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';

const pipe = new ValidationPipe({
  whitelist: true, transform: true, transformOptions: { enableImplicitConversion: true },
});
const validate = (body: object, metatype = UpdateProductDto) =>
  pipe.transform(body, { type: 'body', metatype });
const base = { name: 'Test Kurta', category: 'Boys' };

describe('Store ratings', () => {
  it('protects both product write methods with admin authentication', () => {
    const guard = new RolesGuard(new Reflector());
    for (const handler of [ProductsController.prototype.createProduct, ProductsController.prototype.updateProduct]) {
      assert.deepEqual(Reflect.getMetadata(GUARDS_METADATA, handler), [JwtAuthGuard, RolesGuard]);
      const context = (role: Role) => ({
        getHandler: () => handler,
        getClass: () => ProductsController,
        switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
      } as any);
      assert.throws(() => guard.canActivate(context(Role.CUSTOMER)), ForbiddenException);
      assert.equal(guard.canActivate(context(Role.ADMIN)), true);
    }
  });

  it('accepts decimal scores and rejects invalid values on create and edit', async () => {
    for (const dto of [CreateProductDto, UpdateProductDto]) {
      for (const rating of [0, 0.5, 4.7, 5]) {
        assert.equal((await validate({ ...base, rating }, dto)).rating, rating);
      }
      for (const rating of [-1, 5.1, 4.75, true, null, '', 'bad']) {
        await assert.rejects(validate({ ...base, rating }, dto), BadRequestException);
      }
    }
  });

  it('creates products without an invented score or review count', async () => {
    class Product {
      constructor(fields: object) { Object.assign(this, fields); }
      async save() { return this; }
    }
    const service = new ProductsService(Product as any);
    const product = await service.create(await validate({ ...base, reviewsCount: 12 }, CreateProductDto));
    assert.equal(product.rating, 0);
    assert.equal(product.reviewsCount, undefined);
    assert.equal((await service.create({ ...base, rating: 4.3 })).rating, 4.3);
  });

  it('updates just the rating, supports clearing it and preserves it on unrelated edits', async () => {
    const product = { id: 'TK-1', rating: 4.5, stock: 10, price: 1499 };
    const service = new ProductsService({
      findOneAndUpdate: (filter, update, options) => ({ exec: () => {
        assert.deepEqual(filter, { id: product.id });
        assert.equal(options.runValidators, true);
        return Object.assign(product, update);
      } }),
    } as any);
    await service.update(product.id, await validate({ rating: 3.8, reviewsCount: 99 }));
    assert.deepEqual(product, { id: 'TK-1', rating: 3.8, stock: 10, price: 1499 });
    await service.update(product.id, await validate({ price: 1250 }));
    assert.equal(product.rating, 3.8);
    await service.update(product.id, await validate({ rating: 0 }));
    assert.equal(product.rating, 0);
  });
});
