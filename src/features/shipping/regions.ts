/**
 * Region (continent) shortcut options for the Admin shipping destination selector.
 *
 * Each region expands to a list of ISO 3166-1 alpha-2 country codes. The expansion
 * is pure, deterministic, and does not depend on external data at runtime.
 *
 * The exported helpers are used by the shipping form parser to turn a token such
 * as "Asia" into the full set of country codes before validation.
 */

/** One entry describing a region shortcut. */
export interface RegionOption {
  /** Token used in the form (e.g. "Asia"). */
  token: string;
  /** Human readable label (currently identical to token). */
  label: string;
  /** Upper-case ISO country codes belonging to this region. */
  codes: readonly string[];
}

const SOUTHEAST_ASIA_CODES = ['BN', 'KH', 'ID', 'LA', 'MY', 'MM', 'PH', 'SG', 'TH', 'VN', 'TL'] as const;

/**
 * Static region definitions. The lists are deliberately exhaustive – missing a code
 * would cause a shipping zone to be silently unavailable. The arrays contain only
 * codes that appear in `COUNTRY_CODES`.
 */
export const REGION_OPTIONS: readonly RegionOption[] = Object.freeze([
  {
    token: 'Asia',
    label: 'Asia',
    codes: Object.freeze([
      // East Asia
      'CN', 'JP', 'KR', 'TW', 'HK', 'MO',
      // South-East Asia
      ...SOUTHEAST_ASIA_CODES,
      // South Asia
      'AF', 'BD', 'BT', 'IN', 'IR', 'LK', 'MV', 'NP', 'PK',
      // Central Asia
      'KZ', 'KG', 'TJ', 'TM', 'UZ',
      // West Asia / Middle East
      'AE', 'AZ', 'BH', 'CY', 'GE', 'IL', 'IQ', 'JO', 'KW', 'LB', 'OM', 'QA', 'SA', 'SY', 'TR', 'YE',
    ]),
  },
  {
    token: 'Europe',
    label: 'Europe',
    codes: Object.freeze([
      'AL', 'AD', 'AT', 'BY', 'BE', 'BA', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR',
      'DE', 'GR', 'HU', 'IS', 'IE', 'IT', 'LV', 'LI', 'LT', 'LU', 'MT', 'MD', 'MC', 'ME',
      'NL', 'MK', 'NO', 'PL', 'PT', 'RO', 'RU', 'SM', 'RS', 'SK', 'SI', 'ES', 'SE', 'CH',
      'UA', 'GB', 'VA',
    ]),
  },
  {
    token: 'Africa',
    label: 'Africa',
    codes: Object.freeze([
      'DZ', 'AO', 'BJ', 'BW', 'BF', 'BI', 'CM', 'CV', 'CF', 'TD', 'KM', 'CG', 'CD', 'CI',
      'DJ', 'EG', 'GQ', 'ER', 'ET', 'GA', 'GM', 'GH', 'GN', 'GW', 'KE', 'LS', 'LR', 'LY',
      'MG', 'MW', 'ML', 'MR', 'MU', 'MA', 'MZ', 'NA', 'NE', 'NG', 'RW', 'ST', 'SN', 'SC',
      'SL', 'SO', 'ZA', 'SS', 'SD', 'TZ', 'TG', 'TN', 'UG', 'EH', 'ZM', 'ZW',
    ]),
  },
  {
    token: 'North America',
    label: 'North America',
    codes: Object.freeze([
      'CA', 'MX', 'US', 'BM', 'GL', 'GD', 'HT', 'DO', 'CU', 'BS', 'JM', 'PR', 'TT',
      // Central America & Caribbean (treated as part of North America here)
      'AG', 'AI', 'AW', 'BB', 'BQ', 'KY', 'LC', 'VC', 'DM', 'KN', 'MS', 'SX',
    ]),
  },
  {
    token: 'South America',
    label: 'South America',
    codes: Object.freeze([
      'AR', 'BO', 'BR', 'CL', 'CO', 'EC', 'GY', 'PY', 'PE', 'SR', 'UY', 'VE',
    ]),
  },
  {
    token: 'Oceania',
    label: 'Oceania',
    codes: Object.freeze([
      'AU', 'NZ', 'FJ', 'KI', 'MH', 'FM', 'NR', 'PW', 'PG', 'SB', 'VU', 'WS', 'TO',
    ]),
  },
  {
    token: 'Southeast Asia',
    label: 'Southeast Asia',
    codes: Object.freeze(SOUTHEAST_ASIA_CODES),
  },
] as const);

/**
 * Checks whether a value is a region token (case-insensitive).
 */
export function isRegionToken(value: string): boolean {
  const v = value.trim().toUpperCase();
  return REGION_OPTIONS.some((opt) => opt.token.toUpperCase() === v);
}

/**
 * Expand an array of destination inputs (country codes or region tokens) into a
 * flat list of ISO country codes. Unknown tokens are left unchanged so that later
 * validation can surface an error. The result is deduplicated while preserving the
 * first occurrence order.
 *
 * Example:
 *   expandDestinationTokens(['US', 'Asia']) => ['US', <all Asia codes>]
 */
export function expandDestinationTokens(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const raw of values) {
    if (!raw) continue;
    const token = raw.trim();
    // Region shortcut?
    const region = REGION_OPTIONS.find((opt) => opt.token.toUpperCase() === token.toUpperCase());
    if (region) {
      for (const code of region.codes) {
        if (!seen.has(code)) {
          seen.add(code);
          result.push(code);
        }
      }
      continue;
    }
    // Pass through as-is (could be a country code, '*', or an unknown token).
    const up = token.toUpperCase();
    if (!seen.has(up)) {
      seen.add(up);
      result.push(up);
    }
  }
  return result;
}
