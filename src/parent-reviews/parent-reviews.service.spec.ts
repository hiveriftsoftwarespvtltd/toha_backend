import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException, NotFoundException, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Role } from '../common/enums';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { AdminParentReviewsController } from './parent-reviews.controller';
import { ParentReviewDto, UpdateParentReviewDto } from './parent-reviews.dto';
import { ParentReviewsService } from './parent-reviews.service';
import { initialParentReviews } from './initial-parent-reviews';

const pipe = new ValidationPipe({
  whitelist: true, transform: true, transformOptions: { enableImplicitConversion: true },
});
const validate = (data: object, metatype = UpdateParentReviewDto) =>
  pipe.transform(data, { type: 'body', metatype });

describe('Homepage parent reviews', () => {
  it('requires a signed-in administrator for the management controller', () => {
    assert.deepEqual(Reflect.getMetadata(GUARDS_METADATA, AdminParentReviewsController), [
      JwtAuthGuard, RolesGuard,
    ]);
    const guard = new RolesGuard(new Reflector());
    const context = (role: Role) => ({
      getHandler: () => AdminParentReviewsController.prototype.remove,
      getClass: () => AdminParentReviewsController,
      switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
    } as any);
    assert.throws(() => guard.canActivate(context(Role.CUSTOMER)), ForbiddenException);
    assert.equal(guard.canActivate(context(Role.ADMIN)), true);
  });

  it('trims text, strips supplied IDs and validates partial changes', async () => {
    const card = await validate({ ...initialParentReviews[0], name: '  Parent ' }, ParentReviewDto);
    assert.equal(card.name, 'Parent');
    assert.equal(card.id, undefined);
    assert.deepEqual({ ...await validate({ visible: false }) }, { visible: false });
    for (const input of [
      { rating: 6 }, { rating: 1.5 }, { rating: true }, { comment: '  ' },
      { name: null }, { month: '2026-13' }, { visible: 'false' }, { verified: 'true' },
    ]) {
      await assert.rejects(validate(input), BadRequestException);
    }
  });

  it('only initializes once and leaves the section empty after deleting the last card', async () => {
    let section;
    const service = new ParentReviewsService({
      updateOne: (filter, update, options) => ({ exec: () => {
        assert.equal(filter._id, 'homepage');
        assert.ok(options.upsert);
        section ??= structuredClone(update.$setOnInsert);
      } }),
      findById: () => ({ lean: () => ({ exec: () => section }) }),
    } as any);
    await service.onModuleInit();
    assert.equal((await service.published()).length, 8);
    section.cards[0].visible = false;
    assert.equal((await service.published()).length, 7);
    section.enabled = false;
    assert.deepEqual(await service.published(), []);
    assert.equal((await service.getSection()).cards.length, 8);
    section.cards = [];
    section.enabled = true;
    await service.onModuleInit();
    assert.deepEqual(await service.published(), []);
  });

  it('targets a single card for updates and deletion and rejects stale IDs', async () => {
    const changes = [];
    const service = new ParentReviewsService({
      findOneAndUpdate: (filter, update, options) => {
        assert.ok(options.new && options.runValidators);
        changes.push(update);
        return { lean: () => ({ exec: () => filter['cards.id'] === 'missing' ? null : {
          enabled: true, cards: [],
        } }) };
      },
    } as any);
    await service.create(initialParentReviews[0]);
    assert.notEqual(changes[0].$push.cards.id, initialParentReviews[0].id);
    await service.update('rev-1', { visible: false });
    assert.deepEqual(changes[1], { $set: { 'cards.$.visible': false } });
    await service.remove('rev-1');
    assert.deepEqual(changes[2], { $pull: { cards: { id: 'rev-1' } } });
    await assert.rejects(service.remove('missing'), NotFoundException);
  });
});
