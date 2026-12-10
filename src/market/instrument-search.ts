import { MarketInstrument } from '../charts/chart.types';

export type InstrumentSearchResult = Pick<
  MarketInstrument,
  'provider' | 'market' | 'ticker' | 'name'
>;

const ALIASES: Record<string, string> = {
  VTB: 'VTBR',
  ВТБ: 'VTBR',
  СБЕР: 'SBER',
  СБЕРБАНК: 'SBER',
  ГАЗПРОМ: 'GAZP',
  ЛУКОЙЛ: 'LKOH',
  РОСНЕФТЬ: 'ROSN',
  НОВАТЭК: 'NVTK',
  ЯНДЕКС: 'YDEX',
  BITCOIN: 'BTC',
  БИТКОИН: 'BTC',
  ETHEREUM: 'ETH',
  ЭФИР: 'ETH',
};

export function normalizeInstrumentQuery(query: string): string {
  const value = query
    .trim()
    .replace(/^!/, '')
    .replace(/\s+/g, ' ')
    .toUpperCase();
  return ALIASES[value] || value;
}

export function validInstrumentQuery(query: string): boolean {
  return /^[\p{L}\p{N}][\p{L}\p{N} ._/@&()-]{0,63}$/u.test(query.trim());
}
