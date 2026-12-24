import { Injectable, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { Redis } from 'ioredis';
import { config } from '../config.js';

export interface FxQuote {
  rate: number;
  asOf: string; // which minute the rate belongs to
  source: 'api' | 'cache' | 'none';
}

const FX_CACHE_TTL_SEC = 60;

/**
 * STAGE 2: check Redis first (cache-aside).
 * Fast on cache hit; falls back to the FX API on cache miss or Redis error.
 */
@Injectable()
export class FxClient implements OnModuleDestroy {
  private readonly redis = new Redis(config.redisUrl ?? 'redis://localhost:6379', {
    maxRetriesPerRequest: 1,
    lazyConnect: false,
  });

  async onModuleDestroy() {
    await this.redis.quit();
  }

  async getRate(base: string, quote: string): Promise<FxQuote> {
    if (base === quote) return { rate: 1, asOf: new Date().toISOString(), source: 'none' };

    const key = `fx:${base}-${quote}`;

    // 1. Try Redis cache first
    try {
      const cached = await this.redis.get(key);
      if (cached) {
        const parsed = JSON.parse(cached) as { rate: number; asOf: string };
        return { rate: parsed.rate, asOf: parsed.asOf, source: 'cache' };
      }
    } catch {
      // If Redis is down, fall through to the live API
    }

    // 2. Cache miss → call the FX API
    let res: Response;
    try {
      res = await fetch(`${config.fxApiUrl}/rates/${base}-${quote}`, {
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      throw new ServiceUnavailableException('FX service unreachable');
    }
    if (res.status === 404) throw new ServiceUnavailableException(`Currency ${quote} not supported`);
    if (!res.ok) throw new ServiceUnavailableException(`FX service returned ${res.status}`);

    const body = (await res.json()) as { rate: number; asOf: string };

    // 3. Store in Redis with a TTL (60s)
    try {
      await this.redis.set(
        key,
        JSON.stringify({ rate: body.rate, asOf: body.asOf }),
        'EX',
        FX_CACHE_TTL_SEC,
      );
    } catch {
      // Ignore cache write errors
    }

    return { rate: body.rate, asOf: body.asOf, source: 'api' };
  }
}
