import { expect, it } from 'vitest';
import { matchesOrigin, parseTotp } from '../src/lib/totp';

const sample = 'a'.repeat(16);
it('normalizes manual keys and URI parameters', () => {
  expect(parseTotp(sample)).toEqual({ key: btoa('\0'.repeat(10)), algorithm: 'SHA1', digits: 6, period: 30 });
  expect(parseTotp(`otpauth://totp/test?secret=${sample}&algorithm=SHA256&digits=8&period=60`))
    .toMatchObject({ algorithm: 'SHA256', digits: 8, period: 60 });
});
it('rejects malformed keys, duplicate secrets and unsupported parameters', () => {
  for (const value of ['', sample + '1', sample + 'A', `otpauth://hotp/test?secret=${sample}`,
    ...['period=0', 'digits=9', 'algorithm=MD5', 'secret='].map(extra => `otpauth://totp/test?secret=${sample}&${extra}`)]) {
    expect(() => parseTotp(value)).toThrow();
  }
});
it('requires an exact HTTPS origin', () => {
  const urls = ['example.test/login'];
  expect(matchesOrigin(urls, 'https://example.test')).toBe(true);
  for (const origin of ['http://example.test', 'https://example.test:8080', 'https://example.test.invalid']) {
    expect(matchesOrigin(urls, origin)).toBe(false);
  }
});
