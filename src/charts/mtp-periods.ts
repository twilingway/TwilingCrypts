// Source: tradingview-personal/src/model/mtp.ts (MTP_DEFINITIONS).
// Exact periods from the user's three original Pine MTP sources, including
// the irregular transitions at 46/49, 260/265 and 500/507. SMA uses close.
export const MTP_PERIOD_GROUPS = [
  [
    4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40, 42,
    44, 46, 49, 52, 55, 58, 61, 64, 67, 70, 73, 76, 79, 82, 85, 88, 91, 94, 97,
    100, 103, 106, 109, 112, 115, 118, 121, 124, 127, 130, 133, 136, 139, 142,
    145, 148, 151, 154, 157, 160,
  ],
  [
    164, 168, 172, 176, 180, 184, 188, 192, 196, 200, 204, 208, 212, 216, 220,
    224, 228, 232, 236, 240, 244, 248, 252, 256, 260, 265, 270, 275, 280, 285,
    290, 295, 300, 305, 310, 315, 320, 325, 330, 335, 340, 345, 350, 355, 360,
    365, 370, 375, 380, 385, 390, 395, 400, 405, 410, 415, 420, 425, 430, 435,
    440,
  ],
  [
    446, 452, 458, 464, 470, 476, 482, 488, 494, 500, 507, 514, 521, 528, 535,
    542, 549, 556, 563, 570, 577, 584, 591, 598, 605, 612, 619, 626, 633, 640,
  ],
] as const;

export const MTP_PERIODS: readonly number[] = MTP_PERIOD_GROUPS.flat();
export const MTP_MAX_PERIOD = 640;

export interface MtpLine {
  period: number;
  values: (number | null)[];
}

/** Prefix-sum SMA, matching the original MtpModel.sma semantics. */
export function calculateMtp(closes: readonly number[]): MtpLine[] {
  const prefix = new Float64Array(closes.length + 1);
  closes.forEach((value, index) => {
    if (!Number.isFinite(value)) throw new Error('Non-finite MTP close');
    prefix[index + 1] = prefix[index] + value;
  });
  return MTP_PERIODS.map((period) => ({
    period,
    values: closes.map((_, index) =>
      index < period - 1
        ? null
        : (prefix[index + 1] - prefix[index + 1 - period]) / period,
    ),
  }));
}
