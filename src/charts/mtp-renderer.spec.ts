import { createHash } from 'crypto';
import { ChartData, MarketCandle } from './chart.types';
import { calculateMtp, MTP_PERIODS, MTP_PERIOD_GROUPS } from './mtp-periods';
import {
  createPriceScale,
  formatMoscowTime,
  prepareMtpChart,
  renderMtpChart,
} from './mtp-renderer';

// Synthetic candles belong only to unit tests, never production fallback paths.
function fixture(count = 820): ChartData {
  const candles: MarketCandle[] = Array.from({ length: count }, (_, index) => {
    const open = 200 + index * 0.03 + Math.sin(index / 13) * 2;
    const close = open + Math.cos(index / 7) * 0.8;
    return {
      time: 1735689600 + index * 300,
      open,
      close,
      high: Math.max(open, close) + 0.6,
      low: Math.min(open, close) - 0.7,
      volume: 100 + (index % 20),
    };
  });
  return {
    instrument: {
      provider: 'tbank',
      market: 'share',
      uid: 'unit-test-instrument',
      ticker: 'TEST',
      name: 'Тестовый инструмент',
      currency: 'rub',
      minPriceIncrement: 0.01,
    },
    timeframe: '5m',
    candles,
  };
}

describe('MTP source parity and SMA', () => {
  it('preserves all 151 exact periods from the three original source groups', () => {
    expect(MTP_PERIOD_GROUPS.map((group) => group.length)).toEqual([
      60, 61, 30,
    ]);
    expect(new Set(MTP_PERIODS).size).toBe(151);
    // Recorded directly from tradingview-personal/src/model/mtp.ts, not
    // generated from this implementation. Detects missing irregular periods.
    expect(
      createHash('sha256').update(MTP_PERIODS.join(',')).digest('hex'),
    ).toBe('806919187f1e1f8a82f33581e9ac0a7aad7fd245ec0c03320bceadc8313d6dfa');
  });

  it('matches direct close averages for every period and retains null warmup', () => {
    const closes = fixture().candles.map((candle) => candle.close);
    for (const { period, values } of calculateMtp(closes)) {
      expect(values.slice(0, period - 1).every((value) => value === null)).toBe(
        true,
      );
      for (const index of [period - 1, 700, closes.length - 1]) {
        const expected =
          closes
            .slice(index - period + 1, index + 1)
            .reduce((sum, value) => sum + value, 0) / period;
        expect(values[index]).toBeCloseTo(expected, 9);
      }
    }
  });

  it('uses the entire fetched history for the visible long SMA and its scale', () => {
    const input = fixture();
    input.candles = input.candles.map((candle, index) => {
      const price = index < 670 ? 1000 : 100;
      return { ...candle, open: price, high: price, low: price, close: price };
    });
    const data = prepareMtpChart(input);
    expect(data.visible).toHaveLength(150);
    expect(data.from).toBe(670);
    expect(data.hasFullWarmup).toBe(true);
    const firstLongSma = data.lines.find((line) => line.period === 640).values[
      data.from
    ];
    expect(firstLongSma).toBeCloseTo((639 * 1000 + 100) / 640, 9);
    expect(data.scale.max).toBeGreaterThan(firstLongSma);
    expect(data.scale.min).toBeLessThan(100);
  });

  it('keeps new listings real and incomplete without manufacturing warmup', () => {
    const data = prepareMtpChart(fixture(100));
    expect(data.visible).toHaveLength(100);
    expect(data.from).toBe(0);
    expect(data.hasFullWarmup).toBe(false);
    expect(
      data.lines
        .find((line) => line.period === 640)
        .values.every((value) => value === null),
    ).toBe(true);
    expect(() => renderMtpChart(fixture(1))).not.toThrow();
  });
});

describe('price and time axes', () => {
  it.each([
    { prices: [0, 0], increment: 0.01 },
    { prices: [-14, -10], increment: 0.05 },
    { prices: [0.00000012, 0.00000019], increment: 0.00000001 },
    { prices: [123, 123], increment: 0.25 },
    { prices: [101, 109], increment: 2.5 },
  ])(
    'pads finite bounds and respects the tick for $prices',
    ({ prices, increment }) => {
      const scale = createPriceScale(prices, increment);
      expect(Number.isFinite(scale.min) && Number.isFinite(scale.max)).toBe(
        true,
      );
      expect(scale.min).toBeLessThan(Math.min(...prices));
      expect(scale.max).toBeGreaterThan(Math.max(...prices));
      expect(scale.ticks.length).toBeGreaterThan(1);
      expect(scale.ticks.length).toBeLessThanOrEqual(10);
      expect(scale.step / increment).toBeCloseTo(
        Math.round(scale.step / increment),
        8,
      );
      expect(new Set(scale.ticks.map(scale.format)).size).toBe(
        scale.ticks.length,
      );
      const pixelGap = (scale.step / (scale.max - scale.min)) * 697;
      expect(pixelGap).toBeGreaterThan(35);
    },
  );

  it('retains the declared tick precision and normalizes negative zero', () => {
    const scale = createPriceScale([0.00000012, 0.00000019], 1e-8);
    expect(scale.format(0.00000012)).toBe('0,00000012');
    expect(scale.format(-1e-12)).toBe('0,00000000');
    expect(createPriceScale([1, 3], 0.25).format(1.25)).toBe('1,25');
  });

  it('formats Unix seconds in Moscow, including the UTC day boundary', () => {
    expect(formatMoscowTime(Date.parse('2026-12-10T22:30:00Z') / 1000)).toBe(
      '11.12, 01:30',
    );
  });
});

describe('native PNG renderer', () => {
  it('outputs a square 1080 PNG without a browser', () => {
    const png = renderMtpChart(fixture());
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(png.toString('ascii', 12, 16)).toBe('IHDR');
    expect(png.readUInt32BE(16)).toBe(1080);
    expect(png.readUInt32BE(20)).toBe(1080);
    expect(png.length).toBeGreaterThan(10000);
  });

  it('includes the real current quote in bounds, including an outlying price', () => {
    const input = fixture();
    input.quote = {
      price: 500,
      time: input.candles[input.candles.length - 1].time + 60,
    };
    const data = prepareMtpChart(input);
    expect(data.lastPrice).toBe(500);
    expect(data.scale.max).toBeGreaterThan(500);
  });

  it('rejects empty or corrupt market data instead of substituting a demo', () => {
    expect(() => renderMtpChart(fixture(0))).toThrow('real market candles');
    const input = fixture();
    input.candles[1].time = input.candles[0].time;
    expect(() => renderMtpChart(input)).toThrow('Invalid or unordered');
    expect(() => createPriceScale([1, NaN], 0.01)).toThrow();
    expect(() => createPriceScale([1, 2], 0)).toThrow();
  });
});
