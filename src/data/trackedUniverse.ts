export interface TrackedSecurityMetadata {
  symbol: string;
  companyName: string;
  sector: string;
  instrumentKey: string;
}

/**
 * Static metadata catalog for the 24 tracked NSE large-cap equities.
 * Contains ONLY static identification metadata — ZERO prices, volumes, scores, candles, or synthetic analytics.
 */
export const TRACKED_UNIVERSE_METADATA: TrackedSecurityMetadata[] = [
  { symbol: 'RELIANCE', companyName: 'Reliance Industries Ltd.', sector: 'Oil & Gas / Conglomerate', instrumentKey: 'NSE_EQ|INE002A01018' },
  { symbol: 'HDFCBANK', companyName: 'HDFC Bank Ltd.', sector: 'Banking & Financials', instrumentKey: 'NSE_EQ|INE040A01034' },
  { symbol: 'TCS', companyName: 'Tata Consultancy Services', sector: 'Information Technology', instrumentKey: 'NSE_EQ|INE467B01029' },
  { symbol: 'INFY', companyName: 'Infosys Ltd.', sector: 'Information Technology', instrumentKey: 'NSE_EQ|INE009A01021' },
  { symbol: 'ICICIBANK', companyName: 'ICICI Bank Ltd.', sector: 'Banking & Financials', instrumentKey: 'NSE_EQ|INE090A01021' },
  { symbol: 'BHARTIARTL', companyName: 'Bharti Airtel Ltd.', sector: 'Telecommunications', instrumentKey: 'NSE_EQ|INE397D01024' },
  { symbol: 'SBIN', companyName: 'State Bank of India', sector: 'Public Sector Banking', instrumentKey: 'NSE_EQ|INE062A01020' },
  { symbol: 'ITC', companyName: 'ITC Ltd.', sector: 'FMCG & Cigarettes', instrumentKey: 'NSE_EQ|INE154A01025' },
  { symbol: 'LT', companyName: 'Larsen & Toubro Ltd.', sector: 'Capital Goods & Infra', instrumentKey: 'NSE_EQ|INE018A01030' },
  { symbol: 'HINDUNILVR', companyName: 'Hindustan Unilever Ltd.', sector: 'FMCG', instrumentKey: 'NSE_EQ|INE030A01027' },
  { symbol: 'TMPV', companyName: 'Tata Motors Passenger Vehicles Ltd.', sector: 'Automobile', instrumentKey: 'NSE_EQ|INE155A01022' },
  { symbol: 'SUNPHARMA', companyName: 'Sun Pharmaceutical Industries', sector: 'Pharmaceuticals', instrumentKey: 'NSE_EQ|INE044A01036' },
  { symbol: 'MARUTI', companyName: 'Maruti Suzuki India Ltd.', sector: 'Automobile', instrumentKey: 'NSE_EQ|INE585B01010' },
  { symbol: 'TITAN', companyName: 'Titan Company Ltd.', sector: 'Consumer Durables / Luxury', instrumentKey: 'NSE_EQ|INE280A01028' },
  { symbol: 'BAJFINANCE', companyName: 'Bajaj Finance Ltd.', sector: 'Non-Banking Financials', instrumentKey: 'NSE_EQ|INE296A01032' },
  { symbol: 'AXISBANK', companyName: 'Axis Bank Ltd.', sector: 'Banking & Financials', instrumentKey: 'NSE_EQ|INE238A01034' },
  { symbol: 'KOTAKBANK', companyName: 'Kotak Mahindra Bank Ltd.', sector: 'Banking & Financials', instrumentKey: 'NSE_EQ|INE237A01036' },
  { symbol: 'TATASTEEL', companyName: 'Tata Steel Ltd.', sector: 'Metals & Mining', instrumentKey: 'NSE_EQ|INE081A01020' },
  { symbol: 'NTPC', companyName: 'NTPC Ltd.', sector: 'Power & Utilities', instrumentKey: 'NSE_EQ|INE733E01010' },
  { symbol: 'POWERGRID', companyName: 'Power Grid Corp. of India', sector: 'Power Transmission', instrumentKey: 'NSE_EQ|INE752E01010' },
  { symbol: 'M&M', companyName: 'Mahindra & Mahindra Ltd.', sector: 'Automobile & Tractors', instrumentKey: 'NSE_EQ|INE101A01026' },
  { symbol: 'CIPLA', companyName: 'Cipla Ltd.', sector: 'Pharmaceuticals', instrumentKey: 'NSE_EQ|INE059A01026' },
  { symbol: 'JSWSTEEL', companyName: 'JSW Steel Ltd.', sector: 'Metals & Mining', instrumentKey: 'NSE_EQ|INE019A01038' },
  { symbol: 'ASIANPAINT', companyName: 'Asian Paints Ltd.', sector: 'Paints & Coatings', instrumentKey: 'NSE_EQ|INE021A01026' }
];

/**
 * Legacy NSE symbol aliases mapped to canonical current symbols so existing watchlists,
 * journal entries, and saved chart preferences continue to resolve after corporate demergers/renames.
 */
export const LEGACY_SYMBOL_ALIASES: Record<string, string> = {
  TATAMOTORS: 'TMPV',
  MM: 'M&M'
};

export function resolveCanonicalSymbol(symbol: string): string {
  const clean = (symbol || '').toUpperCase().trim();
  if (!clean) return clean;
  return LEGACY_SYMBOL_ALIASES[clean] || clean;
}

export const TRACKED_UNIVERSE_BY_SYMBOL: Record<string, TrackedSecurityMetadata> = Object.fromEntries(
  TRACKED_UNIVERSE_METADATA.map(item => [item.symbol, item])
);

export const TRACKED_INDEX_METADATA = [
  { symbol: 'NIFTY', name: 'NIFTY 50', instrumentKey: 'NSE_INDEX|Nifty 50' },
  { symbol: 'BANKNIFTY', name: 'NIFTY BANK', instrumentKey: 'NSE_INDEX|Nifty Bank' },
  { symbol: 'VIX', name: 'INDIA VIX', instrumentKey: 'NSE_INDEX|India VIX' }
] as const;
