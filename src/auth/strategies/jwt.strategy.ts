import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { jwtSecret, validateAdminSession } from '../admin-auth';
import { Role } from '../../common/enums';
import { User, UserDocument } from '../../users/schemas/user.schema';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private configService: ConfigService,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: jwtSecret(configService),
    });
  }

  async validate(payload: { userId: string; role: string }) {
    if (payload.role === Role.ADMIN) {
      return validateAdminSession(this.configService, payload.userId);
    }
    if (payload.role !== Role.CUSTOMER) throw new UnauthorizedException();
    const user = await this.userModel.findById(payload.userId).exec();
    if (!user || user.role !== Role.CUSTOMER || !user.isActive) {
      throw new UnauthorizedException('User no longer active or token invalid');
    }
    return user;
  }
}
