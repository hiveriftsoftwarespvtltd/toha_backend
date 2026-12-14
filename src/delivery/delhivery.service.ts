import {
  Injectable,
  Logger,
  OnModuleInit,
  BadRequestException,
  UnauthorizedException,
  ServiceUnavailableException,
  BadGatewayException,
  GatewayTimeoutException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type DelhiveryEnvironment = 'staging' | 'production';

export interface DelhiveryWarehouseConfig {
  name: string;
  city: string;
  state: string;
  pincode: string;
  country: string;
  address: string;
  phone: string;
}

export interface DelhiveryServiceabilityResult {
  pincode: string;
  serviceable: boolean;
  codAvailable: boolean;
  prepaidAvailable: boolean;
  pickupAvailable: boolean;
  isOda: boolean;
  city: string;
  district: string;
  stateCode: string;
  remarks: string;
  environment: DelhiveryEnvironment;
}

export interface DelhiveryChargeRequest {
  destinationPincode: string;
  originPincode?: string;
  weightGrams: number;
  lengthCm?: number;
  breadthCm?: number;
  heightCm?: number;
  paymentMode: 'Pre-paid' | 'COD';
  codAmount?: number;
  shippingMode?: 'Express' | 'Surface';
}

export interface DelhiveryChargeResult {
  originPincode: string;
  destinationPincode: string;
  shippingMode: 'Express' | 'Surface';
  paymentMode: 'Pre-paid' | 'COD';
  actualWeightGrams: number;
  volumetricWeightGrams: number;
  chargeableWeightGrams: number;
  estimatedShippingCharge: number;
  isEstimate: true;
  currency: 'INR';
  breakdown: Record<string, any>;
  environment: DelhiveryEnvironment;
}

export interface DelhiveryPickupRequestInput {
  pickupDate: string;
  pickupTime: string;
  pickupLocation?: string;
  expectedPackageCount: number;
}

@Injectable()
export class DelhiveryService implements OnModuleInit {
  private readonly logger = new Logger(DelhiveryService.name);
  private readonly STAGING_DEFAULT_URL = 'https://staging-express.delhivery.com';
  private readonly PROD_DEFAULT_URL = 'https://track.delhivery.com';

  constructor(private readonly configService: ConfigService) {}

  onModuleInit() {
    const status = this.getConfigurationStatus();
    if (!status.configured) {
      this.logger.warn(
        `Delhivery B2C integration is NOT fully configured for env="${status.environment}". Missing: ${status.missingFields.join(', ')}. Shipping endpoints will require configuration before live calls.`,
      );
    } else {
      this.logger.log(
        `Delhivery B2C initialized (env=${status.environment}, baseUrl=${status.baseUrl}, pickupLocation="${status.pickupLocation}", productionBookingEnabled=${status.productionBookingEnabled})`,
      );
    }
  }

  getEnvironment(): DelhiveryEnvironment {
    const raw = (this.configService.get<string>('DELHIVERY_ENV') || 'staging').trim().toLowerCase();
    return raw === 'production' || raw === 'prod' ? 'production' : 'staging';
  }

  getTimeoutMs(): number {
    const val = Number(this.configService.get<string>('DELHIVERY_TIMEOUT_MS') || 15000);
    return Number.isFinite(val) && val >= 2000 ? val : 15000;
  }

  isProductionBookingEnabled(): boolean {
    return (this.configService.get<string>('DELHIVERY_PRODUCTION_BOOKING_ENABLED') || 'false').trim().toLowerCase() === 'true';
  }

  getBaseUrl(env = this.getEnvironment()): string {
    const envSpecific =
      env === 'production'
        ? this.configService.get<string>('DELHIVERY_PROD_API_BASE_URL')
        : this.configService.get<string>('DELHIVERY_STAGING_API_BASE_URL');

    const generic = this.configService.get<string>('DELHIVERY_API_BASE_URL');
    const resolved = (envSpecific || generic || (env === 'production' ? this.PROD_DEFAULT_URL : this.STAGING_DEFAULT_URL))
      .trim()
      .replace(/\/+$/, '');

    if (env === 'staging' && resolved.includes('track.delhivery.com')) {
      throw new BadRequestException(
        'Invalid Delhivery configuration: DELHIVERY_ENV=staging cannot point to production track.delhivery.com.',
      );
    }
    if (env === 'production' && resolved.includes('staging-express.delhivery.com')) {
      throw new BadRequestException(
        'Invalid Delhivery configuration: DELHIVERY_ENV=production cannot point to staging-express.delhivery.com.',
      );
    }

    return resolved;
  }

  private getApiToken(env = this.getEnvironment()): string {
    const envSpecific =
      env === 'production'
        ? this.configService.get<string>('DELHIVERY_PROD_API_TOKEN')
        : this.configService.get<string>('DELHIVERY_STAGING_API_TOKEN');
    const generic = this.configService.get<string>('DELHIVERY_API_TOKEN');
    return (envSpecific || generic || '').trim();
  }

  getClientName(): string {
    return (this.configService.get<string>('DELHIVERY_CLIENT_NAME') || '').trim();
  }

  getWarehouseConfig(env = this.getEnvironment()): DelhiveryWarehouseConfig {
    const envPickupName =
      env === 'production'
        ? this.configService.get<string>('DELHIVERY_PROD_PICKUP_LOCATION')
        : this.configService.get<string>('DELHIVERY_STAGING_PICKUP_LOCATION');

    return {
      name: (envPickupName || this.configService.get<string>('DELHIVERY_PICKUP_LOCATION') || '').trim(),
      city: (this.configService.get<string>('DELHIVERY_PICKUP_CITY') || '').trim(),
      state: (this.configService.get<string>('DELHIVERY_PICKUP_STATE') || '').trim(),
      pincode: (this.configService.get<string>('DELHIVERY_PICKUP_PINCODE') || '').trim(),
      country: (this.configService.get<string>('DELHIVERY_PICKUP_COUNTRY') || 'India').trim(),
      address: (this.configService.get<string>('DELHIVERY_PICKUP_ADDRESS') || '').trim(),
      phone: (this.configService.get<string>('DELHIVERY_PICKUP_PHONE') || '').trim(),
    };
  }

  getConfigurationStatus() {
    const environment = this.getEnvironment();
    let baseUrl = '';
    let baseUrlError = '';
    try {
      baseUrl = this.getBaseUrl(environment);
    } catch (err: any) {
      baseUrlError = err?.message || 'Invalid Delhivery base URL';
    }

    const token = this.getApiToken(environment);
    const clientName = this.getClientName();
    const warehouse = this.getWarehouseConfig(environment);

    const missingFields: string[] = [];
    if (!token) missingFields.push('DELHIVERY_API_TOKEN');
    if (!warehouse.name) missingFields.push('DELHIVERY_PICKUP_LOCATION');
    if (!warehouse.pincode) missingFields.push('DELHIVERY_PICKUP_PINCODE');
    if (baseUrlError) missingFields.push('DELHIVERY_API_BASE_URL');

    const optionalMissingFields: string[] = [];
    if (!clientName) {
      optionalMissingFields.push('DELHIVERY_CLIENT_NAME (needed only for standalone waybill pre-fetch)');
    }

    return {
      environment,
      baseUrl,
      baseUrlError: baseUrlError || undefined,
      configured: missingFields.length === 0,
      hasToken: Boolean(token),
      pickupLocation: warehouse.name || null,
      pickupPincode: warehouse.pincode || null,
      pickupCity: warehouse.city || null,
      pickupState: warehouse.state || null,
      clientNameConfigured: Boolean(clientName),
      productionBookingEnabled: this.isProductionBookingEnabled(),
      missingFields,
      optionalMissingFields,
    };
  }

  validateRuntimeConfig(requireWarehouseAddress = false, requireClientName = false, isBookingMutation = false) {
    const env = this.getEnvironment();
    const baseUrl = this.getBaseUrl(env);
    const token = this.getApiToken(env);
    const warehouse = this.getWarehouseConfig(env);
    const clientName = this.getClientName();

    const missing: string[] = [];
    if (!token) {
      missing.push(env === 'production' ? 'DELHIVERY_PROD_API_TOKEN / DELHIVERY_API_TOKEN' : 'DELHIVERY_STAGING_API_TOKEN / DELHIVERY_API_TOKEN');
    }
    if (!warehouse.name) {
      missing.push('DELHIVERY_PICKUP_LOCATION');
    }
    if (!warehouse.pincode) {
      missing.push('DELHIVERY_PICKUP_PINCODE');
    }
    if (requireWarehouseAddress) {
      if (!warehouse.address) missing.push('DELHIVERY_PICKUP_ADDRESS');
      if (!warehouse.city) missing.push('DELHIVERY_PICKUP_CITY');
      if (!warehouse.state) missing.push('DELHIVERY_PICKUP_STATE');
    }
    if (requireClientName && !clientName) {
      missing.push('DELHIVERY_CLIENT_NAME');
    }

    if (missing.length > 0) {
      throw new ServiceUnavailableException(
        `Delhivery (${env}) is not configured. Missing environment variables: ${missing.join(', ')}`,
      );
    }

    if (isBookingMutation && env === 'production' && !this.isProductionBookingEnabled()) {
      throw new ForbiddenException(
        'Delhivery production booking is disabled until verified. Set DELHIVERY_PRODUCTION_BOOKING_ENABLED=true after validating production credentials and warehouse mapping.',
      );
    }

    return { env, baseUrl, token, warehouse, clientName };
  }

  validateIndianPincode(pincode: string): string {
    const clean = String(pincode || '').trim();
    if (!/^[1-9]\d{5}$/.test(clean)) {
      throw new BadRequestException('Invalid Indian pincode. Please provide a valid 6-digit pincode.');
    }
    return clean;
  }

  private sanitizeLogText(text: string, token: string): string {
    if (!text) return '';
    if (!token) return text;
    return text.split(token).join('[REDACTED_TOKEN]');
  }

  private async request<T = any>(
    path: string,
    options: {
      method?: 'GET' | 'POST';
      headers?: Record<string, string>;
      body?: string;
      expectBinary?: boolean;
      requireWarehouseAddress?: boolean;
      requireClientName?: boolean;
      isBookingMutation?: boolean;
    } = {},
  ): Promise<{ data: T; contentType: string; buffer?: Buffer }> {
    const { env, baseUrl, token } = this.validateRuntimeConfig(
      Boolean(options.requireWarehouseAddress),
      Boolean(options.requireClientName),
      Boolean(options.isBookingMutation),
    );

    const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const timeoutMs = this.getTimeoutMs();

    let response: Response;
    try {
      response = await fetch(url, {
        method: options.method || 'GET',
        headers: {
          Authorization: `Token ${token}`,
          Accept: options.expectBinary
            ? 'application/pdf, application/octet-stream, application/json'
            : 'application/json',
          ...(options.headers || {}),
        },
        body: options.body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err: any) {
      const safeErr = this.sanitizeLogText(err?.message || 'Network failure', token);
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        this.logger.error(`Delhivery API timeout (${env}) on ${path}`);
        throw new GatewayTimeoutException('Delhivery API request timed out. Please retry shortly.');
      }
      this.logger.error(`Delhivery API network error (${env}) on ${path}: ${safeErr}`);
      throw new BadGatewayException('Unable to reach Delhivery shipping service.');
    }

    const contentType = response.headers.get('content-type') || '';

    if (response.status === 401 || response.status === 403) {
      this.logger.error(`Delhivery API auth rejected (${response.status}) in env=${env} on ${path}`);
      throw new UnauthorizedException(
        `Delhivery API authentication failed for ${env} environment. Please verify DELHIVERY_API_TOKEN and account permissions.`,
      );
    }

    const lowerContentType = contentType.toLowerCase();
    if (
      options.expectBinary &&
      (lowerContentType.includes('application/pdf') ||
        lowerContentType.includes('application/octet-stream'))
    ) {
      const arrBuf = await response.arrayBuffer();
      if (!response.ok) {
        throw new BadGatewayException(`Delhivery PDF generation failed (HTTP ${response.status}).`);
      }
      return { data: null as any, contentType, buffer: Buffer.from(arrBuf) };
    }

    const rawText = await response.text();
    let parsed: any = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : {};
    } catch {
      parsed = { raw: rawText };
    }

    if (!response.ok) {
      const detail = this.sanitizeLogText(
        parsed?.rmk || parsed?.message || parsed?.error || parsed?.detail || `HTTP ${response.status}`,
        token,
      );
      this.logger.warn(`Delhivery API error (${response.status}, env=${env}) on ${path}: ${detail}`);
      throw new BadGatewayException(`Delhivery API error: ${detail}`);
    }

    return { data: parsed as T, contentType };
  }

  /**
   * A. Pincode Serviceability
   * GET /c/api/pin-codes/json/?filter_codes=<PIN>
   */
  async checkServiceability(rawPincode: string): Promise<DelhiveryServiceabilityResult> {
    const pincode = this.validateIndianPincode(rawPincode);
    const env = this.getEnvironment();
    const { data } = await this.request<any>(
      `/c/api/pin-codes/json/?filter_codes=${encodeURIComponent(pincode)}`,
    );

    const entries = Array.isArray(data?.delivery_codes) ? data.delivery_codes : [];
    const postal = entries[0]?.postal_code || entries[0] || null;

    if (!postal) {
      return {
        pincode,
        serviceable: false,
        codAvailable: false,
        prepaidAvailable: false,
        pickupAvailable: false,
        isOda: false,
        city: '',
        district: '',
        stateCode: '',
        remarks: 'Pincode is not serviceable by Delhivery.',
        environment: env,
      };
    }

    const remarks = String(postal.remarks || '').trim();
    const prepaidAvailable = String(postal.pre_paid || '').toUpperCase() === 'Y';
    const codAvailable =
      String(postal.cod || '').toUpperCase() === 'Y' ||
      String(postal.cash || '').toUpperCase() === 'Y';
    const pickupAvailable = String(postal.pickup || '').toUpperCase() === 'Y';
    const isOda = String(postal.is_oda || '').toUpperCase() === 'Y';

    const hasBlockingRemark = /\bnsz\b|embargo|not serviceable/i.test(remarks);
    const serviceable = (prepaidAvailable || codAvailable) && !hasBlockingRemark;

    return {
      pincode,
      serviceable,
      codAvailable,
      prepaidAvailable,
      pickupAvailable,
      isOda,
      city: String(postal.city || postal.district || '').trim(),
      district: String(postal.district || '').trim(),
      stateCode: String(postal.state_code || '').trim(),
      remarks,
      environment: env,
    };
  }

  /**
   * B. Shipping Cost Calculation
   * GET /api/kinko/v1/invoice/charges/.json
   */
  async calculateShippingCost(input: DelhiveryChargeRequest): Promise<DelhiveryChargeResult> {
    const destPin = this.validateIndianPincode(input.destinationPincode);
    const warehouse = this.getWarehouseConfig();
    const originPin = this.validateIndianPincode(input.originPincode || warehouse.pincode);

    const actualWeightGrams = Math.round(Number(input.weightGrams));
    if (!Number.isFinite(actualWeightGrams) || actualWeightGrams <= 0) {
      throw new BadRequestException('Package weight in grams must be greater than 0.');
    }

    const length = Number(input.lengthCm) || 0;
    const breadth = Number(input.breadthCm) || 0;
    const height = Number(input.heightCm) || 0;
    const volumetricWeightGrams =
      length > 0 && breadth > 0 && height > 0
        ? Math.ceil(((length * breadth * height) / 5000) * 1000)
        : 0;
    const chargeableWeightGrams = Math.max(actualWeightGrams, volumetricWeightGrams);

    const shippingMode: 'Express' | 'Surface' = input.shippingMode === 'Surface' ? 'Surface' : 'Express';
    const md = shippingMode === 'Surface' ? 'S' : 'E';
    const pt = input.paymentMode === 'COD' ? 'COD' : 'Pre-paid';

    const query = new URLSearchParams({
      md,
      ss: 'Delivered',
      d_pin: destPin,
      o_pin: originPin,
      cgm: String(chargeableWeightGrams),
      pt,
    });

    if (pt === 'COD' && Number(input.codAmount) > 0) {
      query.append('cod', String(Number(input.codAmount)));
    }

    const env = this.getEnvironment();
    const { data } = await this.request<any>(`/api/kinko/v1/invoice/charges/.json?${query.toString()}`);

    const chargeEntry = Array.isArray(data) ? data[0] : data;
    const estimated = Number(
      chargeEntry?.total_amount ??
        chargeEntry?.gross_amount ??
        chargeEntry?.total ??
        0,
    );

    if (!chargeEntry || Number.isNaN(estimated) || estimated <= 0) {
      throw new BadGatewayException(
        'Delhivery did not return an estimated shipping charge for this route/weight.',
      );
    }

    return {
      originPincode: originPin,
      destinationPincode: destPin,
      shippingMode,
      paymentMode: pt,
      actualWeightGrams,
      volumetricWeightGrams,
      chargeableWeightGrams,
      estimatedShippingCharge: Number(estimated.toFixed(2)),
      isEstimate: true,
      currency: 'INR',
      breakdown: {
        totalAmount: chargeEntry.total_amount ?? null,
        grossAmount: chargeEntry.gross_amount ?? null,
        baseFreight: chargeEntry.charge_DL ?? null,
        codCharge: chargeEntry.charge_COD ?? null,
        fuelSurcharge: chargeEntry.charge_FSC ?? null,
        taxData: chargeEntry.tax_data ?? null,
        chargedWeight: chargeEntry.charged_weight ?? chargeableWeightGrams,
      },
      environment: env,
    };
  }

  /**
   * D. Waybill / AWB Fetch
   * GET /waybill/api/fetch/json/?cl=<CLIENT_NAME>
   */
  async fetchWaybill(): Promise<string> {
    const { clientName } = this.validateRuntimeConfig(false, true, false);
    const { data } = await this.request<any>(
      `/waybill/api/fetch/json/?cl=${encodeURIComponent(clientName)}`,
      { requireClientName: true },
    );

    let waybill = '';
    if (typeof data === 'string') {
      waybill = data.replace(/^"+|"+$/g, '').trim();
    } else if (typeof data?.raw === 'string') {
      waybill = data.raw.replace(/^"+|"+$/g, '').trim();
    } else if (typeof data?.waybill === 'string') {
      waybill = data.waybill.trim();
    } else if (Array.isArray(data) && typeof data[0] === 'string') {
      waybill = data[0].trim();
    }

    if (!waybill || waybill.includes('Error')) {
      throw new BadGatewayException('Failed to fetch a valid AWB/Waybill from Delhivery.');
    }

    return waybill;
  }

  /**
   * C. Create Shipment / Manifest
   * POST /api/cmu/create.json (application/x-www-form-urlencoded: format=json&data=...)
   */
  async createShipment(manifestPayload: {
    shipments: Record<string, any>[];
    pickup_location: Record<string, any>;
  }) {
    const body = `format=json&data=${encodeURIComponent(JSON.stringify(manifestPayload))}`;
    const { data } = await this.request<any>('/api/cmu/create.json', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      requireWarehouseAddress: true,
      isBookingMutation: true,
    });

    const pkg = Array.isArray(data?.packages) ? data.packages[0] : null;
    const pkgRemarks = Array.isArray(pkg?.remarks)
      ? pkg.remarks.join('; ')
      : String(pkg?.remarks || '');

    const isSuccess =
      data?.success === true &&
      (!pkg || String(pkg.status || '').toLowerCase() !== 'fail');

    if (!isSuccess) {
      const reason =
        pkgRemarks ||
        data?.rmk ||
        data?.error ||
        'Delhivery rejected shipment manifestation payload.';
      if (/insufficient\s+balance/i.test(reason)) {
        throw new BadRequestException(
          `Delhivery One wallet balance is insufficient to manifest this shipment. Please recharge your Delhivery wallet and retry. (${reason})`,
        );
      }
      throw new BadRequestException(`Delhivery shipment creation failed: ${reason}`);
    }

    return {
      success: true,
      waybill: String(pkg?.waybill || '').trim(),
      refnum: String(pkg?.refnum || '').trim(),
      uploadWbn: String(data?.upload_wbn || '').trim(),
      status: String(pkg?.status || 'Success').trim(),
      remarks: pkgRemarks,
      raw: data,
    };
  }

  /**
   * E. Shipping Label / Packing Slip
   * GET /api/p/packing_slip?wbns=<WAYBILL>
   */
  async getShippingLabel(waybill: string, asPdf = false, pdfSize = '4R') {
    const cleanWbn = String(waybill || '').trim();
    if (!cleanWbn) {
      throw new BadRequestException('AWB / Waybill number is required to generate shipping label.');
    }

    const query = new URLSearchParams({ wbns: cleanWbn });
    if (asPdf) {
      query.append('pdf', 'true');
      if (pdfSize) query.append('pdf_size', pdfSize);
    }

    const res = await this.request<any>(`/api/p/packing_slip?${query.toString()}`, {
      expectBinary: asPdf,
    });

    if (res.buffer && res.buffer.length > 0) {
      return {
        format: 'pdf',
        buffer: res.buffer,
        data: null,
      };
    }

    const packages = Array.isArray(res.data?.packages) ? res.data.packages : [];
    const pkg = packages[0] || res.data;
    const packagesFound = Number(res.data?.packages_found ?? packages.length ?? 0);

    if (asPdf) {
      const pdfUrl = String(
        pkg?.pdf_download_link || res.data?.pdf_download_link || '',
      ).trim();

      if (/^https?:\/\//i.test(pdfUrl)) {
        const pdfResponse = await fetch(pdfUrl, {
          method: 'GET',
          signal: AbortSignal.timeout(this.getTimeoutMs()),
        });
        if (!pdfResponse.ok) {
          throw new BadGatewayException(
            `Unable to download Delhivery PDF label from storage (HTTP ${pdfResponse.status}).`,
          );
        }
        const pdfBuffer = Buffer.from(await pdfResponse.arrayBuffer());
        if (pdfBuffer.length > 0) {
          return {
            format: 'pdf',
            buffer: pdfBuffer,
            data: pkg,
          };
        }
      }

      const encodedPdf = String(pkg?.pdf_encoding || res.data?.pdf_encoding || '').trim();
      if (encodedPdf) {
        const base64Clean = encodedPdf.replace(/^data:application\/pdf;base64,/i, '');
        const decodedBuffer = Buffer.from(base64Clean, 'base64');
        if (decodedBuffer.subarray(0, 4).toString('utf8') === '%PDF') {
          return {
            format: 'pdf',
            buffer: decodedBuffer,
            data: pkg,
          };
        }
      }

      const reason =
        packagesFound === 0
          ? `Delhivery returned no active label for AWB ${cleanWbn} (shipment may be cancelled or not manifested on Delhivery).`
          : `Delhivery did not return a downloadable PDF label for AWB ${cleanWbn}. Use "Generate / Print Label" instead.`;
      throw new BadRequestException(reason);
    }

    return {
      format: 'json',
      buffer: null,
      data: pkg,
      packagesFound,
    };
  }

  /**
   * F. Pickup Request
   * POST /fm/request/new/
   */
  async createPickupRequest(input: DelhiveryPickupRequestInput) {
    const { warehouse } = this.validateRuntimeConfig(true, false, true);
    const pickupLocation = (input.pickupLocation || warehouse.name).trim();

    const payload = {
      pickup_date: input.pickupDate,
      pickup_time: input.pickupTime,
      pickup_location: pickupLocation,
      expected_package_count: Math.max(1, Number(input.expectedPackageCount) || 1),
    };

    const { data } = await this.request<any>('/fm/request/new/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      requireWarehouseAddress: true,
      isBookingMutation: true,
    });

    if (data?.success === false || data?.error) {
      const msg = data?.error?.message || data?.error || data?.rmsg || 'Pickup request failed';
      throw new BadRequestException(`Delhivery pickup request failed: ${msg}`);
    }

    return {
      pickupId: String(data?.pickup_id || data?.data?.pickup_id || '').trim(),
      pickupLocation: String(data?.pickup_location_name || pickupLocation).trim(),
      pickupDate: String(data?.pickup_date || input.pickupDate).trim(),
      pickupTime: String(data?.pickup_time || input.pickupTime).trim(),
      expectedPackageCount: Number(data?.packages_count || input.expectedPackageCount),
      incomingCenterName: String(data?.incoming_center_name || '').trim(),
      message: String(data?.rmsg || 'Pickup request created successfully').trim(),
      raw: data,
    };
  }

  /**
   * G. Shipment Tracking
   * GET /api/v1/packages/json/?waybill=<WAYBILL> (or ref_nos=<ORDER_ID>)
   */
  async trackShipment(params: { waybill?: string; orderId?: string }) {
    const query = new URLSearchParams();
    if (params.waybill) {
      query.append('waybill', params.waybill.trim());
    } else if (params.orderId) {
      query.append('ref_nos', params.orderId.trim());
    } else {
      throw new BadRequestException('Either waybill or orderId is required for tracking.');
    }

    const { data } = await this.request<any>(`/api/v1/packages/json/?${query.toString()}`);

    const shipmentWrapper = Array.isArray(data?.ShipmentData) ? data.ShipmentData[0] : null;
    const shipment = shipmentWrapper?.Shipment || null;

    if (!shipment) {
      return {
        found: false,
        awbNumber: params.waybill || '',
        referenceNo: params.orderId || '',
        status: null,
        scans: [],
        raw: data,
      };
    }

    const scans = Array.isArray(shipment.Scans)
      ? shipment.Scans.map((s: any) => {
          const detail = s?.ScanDetail || s || {};
          return {
            status: String(detail.Scan || detail.Status || '').trim(),
            statusCode: String(detail.StatusCode || detail.NSLCode || '').trim(),
            statusType: String(detail.ScanType || detail.StatusType || '').trim(),
            location: String(detail.ScannedLocation || '').trim(),
            instructions: String(detail.Instructions || '').trim(),
            timestamp: String(detail.ScanDateTime || '').trim(),
          };
        }).filter((e: any) => e.status || e.timestamp)
      : [];

    const currentStatusObj = shipment.Status || {};
    return {
      found: true,
      awbNumber: String(shipment.AWB || params.waybill || '').trim(),
      referenceNo: String(shipment.ReferenceNo || shipment.RefNo || params.orderId || '').trim(),
      status: {
        status: String(currentStatusObj.Status || '').trim(),
        statusType: String(currentStatusObj.StatusType || '').trim(),
        statusCode: String(shipment.NSLCode || currentStatusObj.StatusCode || '').trim(),
        location: String(currentStatusObj.StatusLocation || shipment.Destination || '').trim(),
        instructions: String(currentStatusObj.Instructions || '').trim(),
        timestamp: String(currentStatusObj.StatusDateTime || '').trim(),
      },
      pickUpDate: shipment.PickUpDate || null,
      deliveryDate: shipment.DeliveryDate || null,
      chargedWeight: shipment.ChargedWeight || null,
      destination: shipment.Destination || '',
      scans,
      raw: shipment,
    };
  }

  /**
   * H. Cancel Shipment
   * POST /api/p/edit
   * Payload: { waybill, cancellation: 'true' }
   */
  async cancelShipment(waybill: string): Promise<{
    waybill: string;
    cancelled: boolean;
    alreadyCancelled: boolean;
    remark: string;
    raw: any;
  }> {
    const cleanWbn = String(waybill || '').trim();
    if (!cleanWbn) {
      throw new BadRequestException(
        'AWB / waybill number is required to cancel a Delhivery shipment.',
      );
    }

    const { data } = await this.request<any>('/api/p/edit', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        waybill: cleanWbn,
        cancellation: 'true',
      }),
      isBookingMutation: true,
    });

    const remark = String(
      data?.remark || data?.rmk || data?.message || data?.error || '',
    ).trim();

    const alreadyCancelled = /already\s*cancel/i.test(remark);
    const explicitlyFailed =
      data?.status === false ||
      data?.Success === false ||
      data?.success === false ||
      data?.error === true ||
      (typeof data?.error === 'string' &&
        data.error.trim().length > 0 &&
        !alreadyCancelled);

    if (explicitlyFailed && !alreadyCancelled) {
      throw new BadRequestException(
        remark || `Delhivery rejected shipment cancellation for AWB ${cleanWbn}.`,
      );
    }

    return {
      waybill: String(data?.waybill || cleanWbn).trim(),
      cancelled: true,
      alreadyCancelled,
      remark: remark || `Shipment ${cleanWbn} cancelled on Delhivery.`,
      raw: data,
    };
  }
}
