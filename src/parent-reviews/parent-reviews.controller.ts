import { Body, Controller, Delete, Get, Header, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Roles } from '../common/decorators/roles.decorator';
import { Role } from '../common/enums';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { ParentReviewDto, SectionVisibilityDto, UpdateParentReviewDto } from './parent-reviews.dto';
import { ParentReviewsService } from './parent-reviews.service';

@ApiTags('Parent reviews')
@Controller('parent-reviews')
export class ParentReviewsController {
  constructor(private readonly reviews: ParentReviewsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.reviews.published();
  }
}

@ApiTags('Parent reviews')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('admin/parent-reviews')
export class AdminParentReviewsController {
  constructor(private readonly reviews: ParentReviewsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.reviews.getSection();
  }

  @Patch()
  setEnabled(@Body() body: SectionVisibilityDto) {
    return this.reviews.setEnabled(body.enabled);
  }

  @Post()
  create(@Body() body: ParentReviewDto) {
    return this.reviews.create(body);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() body: UpdateParentReviewDto) {
    return this.reviews.update(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.reviews.remove(id);
  }
}
