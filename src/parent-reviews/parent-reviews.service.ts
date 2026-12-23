import { BadRequestException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'node:crypto';
import { Model, UpdateQuery } from 'mongoose';
import { initialParentReviews } from './initial-parent-reviews';
import { ParentReviewDto, UpdateParentReviewDto } from './parent-reviews.dto';
import { ParentReviews } from './parent-reviews.schema';

const sectionId = 'homepage';

@Injectable()
export class ParentReviewsService implements OnModuleInit {
  constructor(@InjectModel('ParentReviews') private readonly model: Model<ParentReviews>) {}

  async onModuleInit() {
    // An empty carousel is intentional after the last card is removed.
    await this.model.updateOne(
      { _id: sectionId },
      { $setOnInsert: { enabled: true, cards: initialParentReviews } },
      { upsert: true, runValidators: true },
    ).exec();
  }

  async getSection() {
    const section = await this.model.findById(sectionId).lean().exec();
    if (!section) throw new NotFoundException('Parent reviews section not found');
    return { enabled: section.enabled, cards: section.cards };
  }

  async published() {
    const { enabled, cards } = await this.getSection();
    return enabled ? cards.filter(card => card.visible) : [];
  }

  private async save(update: UpdateQuery<ParentReviews>, id?: string) {
    const filter = id ? { _id: sectionId, 'cards.id': id } : { _id: sectionId };
    const section = await this.model.findOneAndUpdate(filter, update, {
      new: true, runValidators: true,
    }).lean().exec();
    if (!section) throw new NotFoundException('Parent review not found. Refresh and try again.');
    return { enabled: section.enabled, cards: section.cards };
  }

  setEnabled(enabled: boolean) {
    return this.save({ $set: { enabled } });
  }

  create(card: ParentReviewDto) {
    return this.save({ $push: { cards: { ...card, id: randomUUID() } } });
  }

  update(id: string, fields: UpdateParentReviewDto) {
    const changes = Object.entries(fields).filter(([, value]) => value !== undefined);
    if (!changes.length) throw new BadRequestException('No review fields provided');
    const $set = Object.fromEntries(changes.map(([key, value]) => [`cards.$.${key}`, value]));
    return this.save({ $set }, id);
  }

  remove(id: string) {
    return this.save({ $pull: { cards: { id } } }, id);
  }
}
