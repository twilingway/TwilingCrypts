export const CHART_TIMEFRAMES = [
  { key: '5m', label: '5м', seconds: 300 },
  { key: '15m', label: '15м', seconds: 900 },
  { key: '30m', label: '30м', seconds: 1800 },
  { key: '1h', label: '1ч', seconds: 3600 },
  { key: '4h', label: '4ч', seconds: 14400 },
  { key: '1d', label: '1д', seconds: 86400 },
] as const;

export type ChartTimeframe = (typeof CHART_TIMEFRAMES)[number]['key'];

export interface MarketCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MarketInstrument {
  provider: 'tbank' | 'bybit';
  market: 'share' | 'future' | 'etf' | 'spot' | 'linear' | 'inverse';
  uid: string;
  ticker: string;
  name: string;
  currency: string;
  minPriceIncrement: number;
}

export interface MarketQuote {
  price: number;
  time: number;
  previousClose?: number;
  changePercent24h?: number;
}

export interface ChartData {
  instrument: MarketInstrument;
  timeframe: ChartTimeframe;
  candles: MarketCandle[];
  quote?: MarketQuote;
}

export function isChartTimeframe(value: string): value is ChartTimeframe {
  return CHART_TIMEFRAMES.some((item) => item.key === value);
}
