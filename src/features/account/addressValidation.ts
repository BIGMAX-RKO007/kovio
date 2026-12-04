/**
 * Address-book validation. Pure and framework-free so the /account form and
 * the API route share one rule set.
 */

export interface AddressInput {
  label?: string;
  name?: string;
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  postal?: string;
  country?: string;
  phone?: string;
}

export interface AddressValue {
  label: string;
  name: string;
  line1: string;
  line2: string;
  city: string;
  state: string;
  postal: string;
  country: string;
  phone: string;
}

export interface AddressValidation {
  ok: boolean;
  errors: Record<string, string>;
  value: AddressValue;
}

export function validateAddress(input: AddressInput): AddressValidation {
  const value: AddressValue = {
    label: (input.label ?? '').trim(),
    name: (input.name ?? '').trim(),
    line1: (input.line1 ?? '').trim(),
    line2: (input.line2 ?? '').trim(),
    city: (input.city ?? '').trim(),
    state: (input.state ?? '').trim(),
    postal: (input.postal ?? '').trim(),
    country: (input.country ?? '').trim().toUpperCase(),
    phone: (input.phone ?? '').trim(),
  };

  const errors: Record<string, string> = {};

  const check = (
    field: 'label' | 'name' | 'line1' | 'line2' | 'city' | 'state' | 'postal',
    max: number,
    required: boolean,
  ) => {
    const v = value[field];
    if (!v) {
      if (required) errors[field] = 'required';
    } else if (v.length > max) {
      errors[field] = 'too_long';
    }
  };

  check('label', 50, false);
  check('name', 100, true);
  check('line1', 200, true);
  check('line2', 200, false);
  check('city', 100, true);
  check('state', 100, false);
  check('postal', 20, true);

  if (!value.country) errors.country = 'required';
  else if (!/^[A-Z]{2}$/.test(value.country)) errors.country = 'invalid';

  if (value.phone && !/^\+?[0-9][0-9\s\-().]{4,23}$/.test(value.phone)) errors.phone = 'invalid';

  return { ok: Object.keys(errors).length === 0, errors, value };
}
