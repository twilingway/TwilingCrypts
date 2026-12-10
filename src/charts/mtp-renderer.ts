import { createCanvas } from '@napi-rs/canvas';
import { CHART_TIMEFRAMES, ChartData } from './chart.types';
import { calculateMtp, MTP_MAX_PERIOD } from './mtp-periods';

export const CHART_SIZE = 1080;
export const VISIBLE_CANDLES = 150;
export const RIGHT_WHITESPACE = 0.085;

export interface PriceScale {
  min: number;
  max: number;
  step: number;
  ticks: number[];
  format: (price: number) => string;
}

function decimalPlaces(value: number): number {
  const [mantissa, exponent = '0'] = value.toString().toLowerCase().split('e');
  return Math.min(
    20,
    Math.max(0, (mantissa.split('.')[1]?.length ?? 0) - Number(exponent)),
  );
}

/** Finite padded bounds; every tick step is a multiple of the instrument tick. */
export function createPriceScale(
  values: readonly number[],
  increment: number,
): PriceScale {
  if (!values.length || values.some((value) => !Number.isFinite(value))) {
    throw new Error('Price scale requires finite values');
  }
  if (!Number.isFinite(increment) || increment <= 0) {
    throw new Error('Instrument minPriceIncrement must be positive');
  }
  let low = Infinity;
  let high = -Infinity;
  for (const value of values) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  const span = Math.max(high - low, Math.abs(high) * 0.002, increment * 8);
  const padding = span * 0.08;
  const min = low === high ? low - span / 2 - padding : low - padding;
  const max = low === high ? high + span / 2 + padding : high + padding;
  const roughStep = (max - min) / 7;
  const power = 10 ** Math.floor(Math.log10(roughStep));
  const factor = roughStep / power;
  const niceFactor = [1, 2, 2.5, 5, 10].find((item) => item >= factor) ?? 10;
  const step =
    Math.max(1, Math.ceil((niceFactor * power) / increment - 1e-10)) *
    increment;
  const ticks: number[] = [];
  const start = Math.ceil(min / step);
  const end = Math.floor(max / step);
  for (let index = start; index <= end && ticks.length < 20; index++) {
    ticks.push(index * step);
  }
  const digits = decimalPlaces(increment);
  const formatter = new Intl.NumberFormat('ru-RU', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    useGrouping: true,
  });
  return {
    min,
    max,
    step,
    ticks,
    format: (price) =>
      formatter.format(Math.abs(price) < increment / 2 ? 0 : price),
  };
}

export function formatMoscowTime(time: number, daily = false): string {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit',
    month: '2-digit',
    ...(daily
      ? { year: '2-digit' as const }
      : { hour: '2-digit' as const, minute: '2-digit' as const }),
  }).format(new Date(time * 1000));
}

export function prepareMtpChart(input: ChartData) {
  const { candles } = input;
  if (!candles.length)
    throw new Error('MTP chart requires real market candles');
  candles.forEach((candle, index) => {
    if (
      ![
        candle.time,
        candle.open,
        candle.high,
        candle.low,
        candle.close,
        candle.volume,
      ].every(Number.isFinite) ||
      candle.volume < 0 ||
      candle.low > Math.min(candle.open, candle.close) ||
      candle.high < Math.max(candle.open, candle.close) ||
      (index > 0 && candle.time <= candles[index - 1].time)
    ) {
      throw new Error('Invalid or unordered market candles');
    }
  });
  // Use all earlier candles as warmup; newly listed instruments retain real
  // candles and null SMA prefixes instead of invented historical data.
  const from = Math.max(0, candles.length - VISIBLE_CANDLES);
  const visible = candles.slice(from);
  const lines = calculateMtp(candles.map((candle) => candle.close));
  const lastPrice = input.quote?.price ?? candles[candles.length - 1].close;
  const prices = visible.flatMap((candle) => [candle.low, candle.high]);
  prices.push(lastPrice);
  for (const line of lines) {
    for (let index = from; index < candles.length; index++) {
      const value = line.values[index];
      if (value !== null) prices.push(value);
    }
  }
  return {
    from,
    visible,
    lines,
    lastPrice,
    hasFullWarmup: from >= MTP_MAX_PERIOD - 1,
    scale: createPriceScale(prices, input.instrument.minPriceIncrement),
  };
}

/** Headless native PNG renderer: no browser and no substitute market data. */
export function renderMtpChart(input: ChartData): Buffer {
  const data = prepareMtpChart(input);
  const canvas = createCanvas(CHART_SIZE, CHART_SIZE);
  const ctx = canvas.getContext('2d');
  const { scale, visible, lastPrice } = data;
  const background = '#090b0f';
  const text = '#d6dbe4';
  const muted = '#87919f';
  const green = '#24bf91';
  const red = '#ef5b65';
  const left = 28;
  const top = 149;
  const priceBottom = 846;
  const volumeTop = 877;
  const volumeBottom = 970;
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, CHART_SIZE, CHART_SIZE);

  const priceLabels = [
    ...scale.ticks.map(scale.format),
    scale.format(lastPrice),
  ];
  ctx.font = '18px Arial, sans-serif';
  const maxLabelWidth = Math.max(
    ...priceLabels.map((label) => ctx.measureText(label).width),
  );
  const axisWidth = Math.min(255, Math.max(132, Math.ceil(maxLabelWidth + 26)));
  const right = CHART_SIZE - axisWidth;
  const width = right - left;
  const occupiedWidth = width * (1 - RIGHT_WHITESPACE);
  const candleStep = occupiedWidth / Math.max(visible.length, VISIBLE_CANDLES);
  const candleWidth = Math.max(2, candleStep * 0.72);
  // Sparse windows remain anchored on the right, with the same legible candle size.
  const firstX = left + occupiedWidth - (visible.length - 0.5) * candleStep;
  const xFor = (index: number) => firstX + index * candleStep;
  const yFor = (price: number) =>
    top + ((scale.max - price) / (scale.max - scale.min)) * (priceBottom - top);
  const lastY = yFor(lastPrice);
  const axisFont = Math.min(
    18,
    ((axisWidth - 22) / Math.max(1, maxLabelWidth)) * 18,
  );

  ctx.fillStyle = text;
  ctx.font = 'bold 29px Arial, sans-serif';
  const timeframe =
    CHART_TIMEFRAMES.find((item) => item.key === input.timeframe)?.label ??
    input.timeframe;
  ctx.fillText(
    `${input.instrument.ticker}  ·  ${timeframe}`,
    left,
    51,
    CHART_SIZE - 56,
  );
  ctx.fillStyle = muted;
  ctx.font = '18px Arial, sans-serif';
  ctx.fillText(
    `${input.instrument.name}  ·  ${input.instrument.currency.toUpperCase()}`,
    left,
    84,
    CHART_SIZE - 56,
  );
  ctx.fillText(
    `История: ${new Intl.DateTimeFormat('ru-RU', {
      timeZone: 'Europe/Moscow',
      day: 'numeric',
      month: 'short',
    }).format(new Date(visible[0].time * 1000))} — ${new Intl.DateTimeFormat(
      'ru-RU',
      { timeZone: 'Europe/Moscow', day: 'numeric', month: 'short' },
    ).format(new Date(visible[visible.length - 1].time * 1000))}`,
    left,
    114,
    CHART_SIZE - 56,
  );
  if (!data.hasFullWarmup) {
    ctx.font = '14px Arial, sans-serif';
    ctx.fillText(
      'Короткая история: часть SMA до 640 ещё не рассчитана',
      left,
      137,
      CHART_SIZE - 56,
    );
  }

  ctx.lineWidth = 1;
  ctx.font = `${axisFont}px Arial, sans-serif`;
  ctx.textBaseline = 'middle';
  for (const tick of scale.ticks) {
    const y = yFor(tick);
    ctx.strokeStyle = '#20252d';
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    // Reserve room for the last-price badge so axis labels never overlap.
    if (Math.abs(y - lastY) > 27) {
      ctx.fillStyle = muted;
      ctx.fillText(scale.format(tick), right + 12, y, axisWidth - 22);
    }
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(left, top, width, priceBottom - top);
  ctx.clip();
  ctx.strokeStyle = '#2588ee';
  ctx.lineWidth = 0.78;
  ctx.globalAlpha = 0.56;
  // Draw every exact MTP period below the opaque candle bodies and wicks.
  for (const line of data.lines) {
    ctx.beginPath();
    let begun = false;
    for (let index = 0; index < visible.length; index++) {
      const value = line.values[data.from + index];
      if (value === null) {
        begun = false;
        continue;
      }
      const y = yFor(value);
      if (!begun) ctx.moveTo(xFor(index), y);
      else ctx.lineTo(xFor(index), y);
      begun = true;
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  visible.forEach((candle, index) => {
    const x = xFor(index);
    const color = candle.close >= candle.open ? green : red;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.15;
    ctx.beginPath();
    ctx.moveTo(x, yFor(candle.high));
    ctx.lineTo(x, yFor(candle.low));
    ctx.stroke();
    const y = Math.min(yFor(candle.open), yFor(candle.close));
    const bodyHeight = Math.max(
      1.6,
      Math.abs(yFor(candle.close) - yFor(candle.open)),
    );
    ctx.fillRect(
      x - candleWidth / 2,
      y - (bodyHeight === 1.6 ? 0.8 : 0),
      candleWidth,
      bodyHeight,
    );
  });
  ctx.restore();

  ctx.strokeStyle = '#353e49';
  ctx.setLineDash([4, 5]);
  ctx.beginPath();
  ctx.moveTo(left, lastY);
  ctx.lineTo(right, lastY);
  ctx.stroke();
  ctx.setLineDash([]);
  const last = visible[visible.length - 1];
  ctx.fillStyle = lastPrice >= last.open ? green : red;
  ctx.fillRect(right + 1, lastY - 16, axisWidth - 10, 32);
  ctx.fillStyle = '#060b0e';
  ctx.font = `bold ${axisFont}px Arial, sans-serif`;
  ctx.fillText(scale.format(lastPrice), right + 11, lastY, axisWidth - 26);

  const maxVolume = Math.max(...visible.map((candle) => candle.volume), 1);
  visible.forEach((candle, index) => {
    ctx.fillStyle = candle.close >= candle.open ? '#196d58' : '#823d48';
    const height = (candle.volume / maxVolume) * (volumeBottom - volumeTop);
    ctx.fillRect(
      xFor(index) - candleWidth / 2,
      volumeBottom - height,
      candleWidth,
      height,
    );
  });
  ctx.font = '15px Arial, sans-serif';
  ctx.fillStyle = muted;
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('ОБЪЁМ', left, volumeTop - 8);

  ctx.strokeStyle = '#303640';
  ctx.beginPath();
  ctx.moveTo(right, top);
  ctx.lineTo(right, volumeBottom);
  ctx.moveTo(left, volumeBottom + 6);
  ctx.lineTo(right, volumeBottom + 6);
  ctx.stroke();
  ctx.font = '16px Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // Five evenly spaced labels, keeping both ends safely inside the canvas.
  const count = Math.min(5, visible.length);
  let previousLabelRight = -Infinity;
  for (let index = 0; index < count; index++) {
    const candleIndex =
      count === 1
        ? 0
        : Math.round((index / (count - 1)) * (visible.length - 1));
    const label = formatMoscowTime(
      visible[candleIndex].time,
      input.timeframe === '1d',
    );
    const halfWidth = ctx.measureText(label).width / 2;
    const x = Math.max(
      left + halfWidth,
      Math.min(right - halfWidth, xFor(candleIndex)),
    );
    if (x - halfWidth < previousLabelRight + 18) continue;
    ctx.fillText(label, x, 1004);
    previousLabelRight = x + halfWidth;
  }
  ctx.textAlign = 'left';
  ctx.fillStyle = muted;
  ctx.font = '15px Arial, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText('Время: Europe/Moscow', right, 1040);
  return canvas.toBuffer('image/png');
}
