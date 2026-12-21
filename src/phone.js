/**
 * Phone number normalization utilities for WhatsApp lookup & messaging.
 * Converts user-entered formats (+91 98765-43210, 09876543210, 9876543210, etc.)
 * into digits-only international format suitable for Baileys onWhatsApp / JID.
 */

export function normalizePhoneNumber(rawInput, defaultCountryCode = '91') {
  if (rawInput === null || rawInput === undefined) {
    return { valid: false, error: 'Mobile number is required.' };
  }

  const raw = String(rawInput).trim();
  if (!raw) {
    return { valid: false, error: 'Mobile number cannot be empty.' };
  }

  const hasPlus = raw.startsWith('+');
  let digits = raw.replace(/\D/g, '');
  const cc = String(defaultCountryCode || '91').replace(/\D/g, '') || '91';

  // Strip international prefix 00 if present (e.g. 00919876543210)
  if (!hasPlus && digits.startsWith('00') && digits.length > 10) {
    digits = digits.slice(2);
  }

  // Strip single leading trunk 0 for local 11-digit numbers (e.g. 09876543210 -> 9876543210)
  if (!hasPlus && digits.startsWith('0') && digits.length === 11) {
    digits = digits.slice(1);
  }

  // If 10 digits without explicit +, prepend default country code (India 91 by default)
  if (!hasPlus && digits.length === 10) {
    digits = cc + digits;
  }

  // WhatsApp E.164 phone numbers are typically 8 to 15 digits including country code
  if (digits.length < 8 || digits.length > 15) {
    return {
      valid: false,
      error: `Invalid mobile number length (${digits.length} digits). Provide a valid number with or without country code (e.g., 9876543210 or 919876543210).`,
    };
  }

  return {
    valid: true,
    digits,
    formatted: `+${digits}`,
    candidateJid: `${digits}@s.whatsapp.net`,
  };
}
