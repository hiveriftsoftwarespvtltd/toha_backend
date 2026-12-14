import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DelhiveryService } from './delhivery.service';
import { DeliveryService } from './delivery.service';

@Injectable()
export class DeliverySyncScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DeliverySyncScheduler.name);
  private initialTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private lastRunAt: string | null = null;
  private lastResult: any = null;
  private readonly enabled: boolean;
  private readonly intervalMinutes: number;

  constructor(
    private readonly deliveryService: DeliveryService,
    private readonly delhiveryService: DelhiveryService,
    private readonly configService: ConfigService,
  ) {
    const flag = String(
      this.configService.get<string>('DELHIVERY_AUTO_SYNC_ENABLED') ?? 'true',
    )
      .trim()
      .toLowerCase();
    const isTestEnv = process.env.NODE_ENV === 'test';
    this.enabled = !isTestEnv && flag !== 'false' && flag !== '0' && flag !== 'off';

    const rawMinutes = Number(
      this.configService.get<string>('DELHIVERY_AUTO_SYNC_INTERVAL_MINUTES') || 15,
    );
    this.intervalMinutes = Math.max(1, Number.isFinite(rawMinutes) ? rawMinutes : 15);
  }

  onModuleInit() {
    if (!this.enabled) {
      this.logger.log('Delhivery auto-sync scheduler is disabled.');
      return;
    }

    const configStatus = this.delhiveryService.getConfigurationStatus();
    if (!configStatus.configured) {
      this.logger.warn(
        `Delhivery auto-sync scheduler paused: missing ${configStatus.missingFields.join(', ')}`,
      );
      return;
    }

    const intervalMs = this.intervalMinutes * 60 * 1000;

    // Initial catch-up sync 15s after server boot
    this.initialTimer = setTimeout(() => {
      void this.runScheduledSync('startup');
    }, 15_000);
    this.initialTimer.unref?.();

    // Recurring sync every 15 minutes (configurable via DELHIVERY_AUTO_SYNC_INTERVAL_MINUTES)
    this.intervalTimer = setInterval(() => {
      void this.runScheduledSync('interval');
    }, intervalMs);
    this.intervalTimer.unref?.();

    this.logger.log(
      `Delhivery auto-sync scheduler started (interval=${this.intervalMinutes}m, env=${configStatus.environment}).`,
    );
  }

  onModuleDestroy() {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  getStatus() {
    return {
      enabled: this.enabled,
      intervalMinutes: this.intervalMinutes,
      isRunning: this.isRunning,
      lastRunAt: this.lastRunAt,
      lastResult: this.lastResult,
    };
  }

  async runScheduledSync(trigger: 'startup' | 'interval' | 'manual' = 'interval') {
    if (this.isRunning) {
      return {
        skipped: true,
        reason: 'Sync already in progress',
        lastRunAt: this.lastRunAt,
        lastResult: this.lastResult,
      };
    }

    this.isRunning = true;
    try {
      const result = await this.deliveryService.syncAllActiveShipments({
        force: trigger === 'manual',
      });
      this.lastRunAt = result.finishedAt;
      this.lastResult = result;

      const totalSynced = result.forwardUpdated + result.reverseUpdated;
      if (totalSynced > 0 || result.failures.length > 0) {
        this.logger.log(
          `Delhivery auto-sync (${trigger}): forward=${result.forwardUpdated}/${result.forwardChecked}, reverse=${result.reverseUpdated}/${result.reverseChecked}, failures=${result.failures.length}`,
        );
      }
      return result;
    } catch (err: any) {
      this.logger.error(
        `Delhivery auto-sync (${trigger}) error: ${err?.message || 'Unknown error'}`,
      );
      return null;
    } finally {
      this.isRunning = false;
    }
  }
}
