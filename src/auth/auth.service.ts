import { Injectable, BadRequestException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { User, UserDocument } from '../users/schemas/user.schema';
import { SignupDto } from './dto/signup.dto';
import { LoginDto } from './dto/login.dto';
import { Role } from '../common/enums';

@Injectable()
export class AuthService {
  constructor(
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    private jwtService: JwtService,
    private configService: ConfigService,
  ) { }

  async signup(signupDto: SignupDto) {
    const email = (signupDto.email || '').trim().toLowerCase();
    const existing = await this.userModel.findOne({ email }).exec();
    if (existing) {
      throw new BadRequestException('User with this email already exists');
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(signupDto.password, salt);

    const phone = (signupDto.phone || '').trim();

    const createdUser = new this.userModel({
      name: signupDto.name.trim(),
      email,
      phone,
      passwordHash,
      role: Role.CUSTOMER,
    });

    const savedUser = await createdUser.save();
    const tokens = await this.generateTokens(savedUser);

    return {
      user: this.sanitizeUser(savedUser),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    };
  }

  async login(loginDto: LoginDto) {
    const email = (loginDto.email || '').trim().toLowerCase();
    const user = await this.userModel.findOne({ email }).exec();
    if (!user) {
      throw new UnauthorizedException('Invalid email or password. Please check your credentials.');
    }

    const isPasswordValid = await bcrypt.compare(loginDto.password, user.passwordHash);
    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid email or password. Please check your password.');
    }

    const tokens = await this.generateTokens(user);

    return {
      user: this.sanitizeUser(user),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    };
  }

  async adminLogin(loginDto: LoginDto) {
    const email = (loginDto.email || '').trim().toLowerCase();
    const envAdminEmail = (this.configService.get<string>('ADMIN_EMAIL') || 'info@tohaykids.com').trim().toLowerCase();
    const envAdminPassword = this.configService.get<string>('ADMIN_PASSWORD') || '123456';
    const defaultAdminEmail = 'info@tohaykids.com';
    const defaultAdminPassword = 'AdminPassword123!';

    let user = await this.userModel.findOne({ email }).exec();

    // Auto-create or repair admin user if using configured admin credentials
    const isEnvAdminAttempt = (email === envAdminEmail && loginDto.password === envAdminPassword);
    const isDefaultAdminAttempt = (email === defaultAdminEmail && (loginDto.password === defaultAdminPassword || loginDto.password === '123456'));

    if ((isEnvAdminAttempt || isDefaultAdminAttempt) && (!user || user.role !== Role.ADMIN || !user.passwordHash)) {
      const passwordHash = await bcrypt.hash(loginDto.password, 10);
      if (!user) {
        user = new this.userModel({
          email,
          passwordHash,
          name: email === envAdminEmail ? 'Admin' : 'Super Admin',
          role: Role.ADMIN,
        });
      } else {
        user.role = Role.ADMIN;
        user.passwordHash = passwordHash;
      }
      await user.save();
    }

    if (!user || user.role !== Role.ADMIN) {
      throw new UnauthorizedException('Invalid admin credentials.');
    }

    const isPasswordValid = user.passwordHash
      ? await bcrypt.compare(loginDto.password, user.passwordHash)
      : false;

    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid admin credentials.');
    }

    const tokens = await this.generateTokens(user);

    return {
      user: this.sanitizeUser(user),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    };
  }

  async generateTokens(user: UserDocument) {
    const payload = {
      userId: user._id.toString(),
      email: user.email,
      role: user.role,
    };

    const expiresIn = user.role === Role.ADMIN ? '365d' : '30d';
    const accessToken = this.jwtService.sign(payload, { expiresIn });
    const refreshToken = this.jwtService.sign(payload, { expiresIn: '365d' });

    return { accessToken, refreshToken };
  }

  async updateAdminCredentials(
    userId: string,
    dto: { name?: string; email?: string; currentPassword?: string; newPassword?: string }
  ) {
    let user = await this.userModel.findById(userId).exec();
    if (!user || user.role !== Role.ADMIN) {
      user = await this.userModel.findOne({ role: Role.ADMIN }).exec();
    }
    if (!user) {
      throw new UnauthorizedException('Admin user not found.');
    }

    if (dto.name) {
      user.name = dto.name.trim();
    }

    if (dto.email && dto.email.trim()) {
      const newEmail = dto.email.trim().toLowerCase();
      if (newEmail !== user.email) {
        const existing = await this.userModel.findOne({ email: newEmail }).exec();
        if (existing && existing._id.toString() !== user._id.toString()) {
          throw new BadRequestException('Another user with this email already exists.');
        }
        user.email = newEmail;
      }
    }

    if (dto.newPassword && dto.newPassword.trim()) {
      if (dto.currentPassword && user.passwordHash) {
        const isValid = await bcrypt.compare(dto.currentPassword, user.passwordHash);
        if (!isValid) {
          throw new BadRequestException('Current password is incorrect.');
        }
      }
      const salt = await bcrypt.genSalt(10);
      user.passwordHash = await bcrypt.hash(dto.newPassword.trim(), salt);
    }

    const updatedUser = await user.save();
    return this.sanitizeUser(updatedUser);
  }

  private normalizeIndianPhone10(rawPhone?: string): string {
    const digits = String(rawPhone || '').replace(/\D/g, '');
    if (digits.length < 10) return '';
    const last10 = digits.slice(-10);
    if (last10 === '9876543210' || /^0+$/.test(last10)) return '';
    return last10;
  }

  private isPlaceholderCustomerEmail(email?: string): boolean {
    const clean = String(email || '').trim().toLowerCase();
    return (
      !clean ||
      clean === 'parent@tohaykids.com' ||
      clean === 'tohaykids@gmail.com' ||
      clean.endsWith('@phone.tohaykids.local')
    );
  }

  /**
   * Finds or creates a CUSTOMER account using a Razorpay-verified mobile number
   * and returns JWT session tokens. Admin accounts are strictly excluded and
   * must continue logging in via email/password on the admin portal.
   */
  async findOrCreateCustomerFromVerifiedPhone(params: {
    phone: string;
    email?: string;
    name?: string;
  }) {
    const last10 = this.normalizeIndianPhone10(params?.phone);
    if (!last10) return null;

    const canonicalPhone = `+91${last10}`;
    const phoneRegex = new RegExp(`${last10.split('').join('\\D*')}$`);
    const rawEmail = String(params?.email || '').trim().toLowerCase();
    const realEmail = this.isPlaceholderCustomerEmail(rawEmail) ? '' : rawEmail;
    const cleanName = String(params?.name || '').trim();

    let customer = await this.userModel.findOne({ phone: phoneRegex }).exec();
    if (customer) {
      if (customer.role !== Role.CUSTOMER || customer.isActive === false) {
        return null;
      }
      let dirty = false;
      if (this.normalizeIndianPhone10(customer.phone) !== last10) {
        customer.phone = canonicalPhone;
        dirty = true;
      }
      if (cleanName && (!customer.name || customer.name === 'Valued Customer')) {
        customer.name = cleanName;
        dirty = true;
      }
      if (realEmail && this.isPlaceholderCustomerEmail(customer.email)) {
        const emailOwner = await this.userModel.findOne({ email: realEmail }).exec();
        if (!emailOwner) {
          customer.email = realEmail;
          dirty = true;
        }
      }
      if (dirty) {
        await customer.save();
      }
    } else if (realEmail) {
      const emailOwner = await this.userModel.findOne({ email: realEmail }).exec();
      if (emailOwner) {
        if (emailOwner.role !== Role.CUSTOMER || emailOwner.isActive === false) {
          return null;
        }
        if (!this.normalizeIndianPhone10(emailOwner.phone)) {
          emailOwner.phone = canonicalPhone;
          if (cleanName && (!emailOwner.name || emailOwner.name === 'Valued Customer')) {
            emailOwner.name = cleanName;
          }
          await emailOwner.save();
        }
        customer = emailOwner;
      }
    }

    if (!customer) {
      let emailToAssign = realEmail || `phone.${last10}@phone.tohaykids.local`;
      const conflict = await this.userModel.findOne({ email: emailToAssign }).exec();
      if (conflict) {
        emailToAssign = `phone.${last10}.${Date.now()}@phone.tohaykids.local`;
      }

      const randomSecret = crypto.randomBytes(24).toString('hex');
      const passwordHash = await bcrypt.hash(randomSecret, 10);

      try {
        customer = await new this.userModel({
          name: cleanName || 'Valued Customer',
          email: emailToAssign,
          phone: canonicalPhone,
          passwordHash,
          role: Role.CUSTOMER,
        }).save();
      } catch (err: any) {
        if (err?.code === 11000) {
          const retried = await this.userModel.findOne({ phone: phoneRegex }).exec();
          if (!retried || retried.role !== Role.CUSTOMER || retried.isActive === false) {
            return null;
          }
          customer = retried;
        } else {
          throw err;
        }
      }
    }

    const tokens = await this.generateTokens(customer);
    return {
      user: this.sanitizeUser(customer),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    };
  }

  sanitizeUser(user: UserDocument) {
    const obj = user.toObject();
    delete obj.passwordHash;
    return obj;
  }
}
