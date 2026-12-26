export function parseTotp(input: string) {
  const invalid = new Error('请检查 Base32 密钥或 TOTP 参数');
  if (input.length > 4096) throw invalid;
  let secret = input.trim();
  let algorithm = 'SHA1';
  let digits = '6';
  let period = '30';
  if (/^otpauth:/i.test(secret)) {
    let uri: URL;
    try { uri = new URL(secret); } catch { throw invalid; }
    if (uri.host !== 'totp' || uri.username || uri.password || uri.hash) throw invalid;
    const params = uri.searchParams;
    for (const name of ['secret', 'algorithm', 'digits', 'period']) {
      if (params.getAll(name).length > 1) throw invalid;
    }
    secret = params.get('secret') ?? '';
    algorithm = (params.get('algorithm') ?? algorithm).toUpperCase().replace(/^SHA-/, 'SHA');
    digits = params.get('digits') ?? digits;
    period = params.get('period') ?? period;
  }
  if (!/^SHA(1|256|512)$/.test(algorithm) || !/^[68]$/.test(digits) ||
      !/^\d{2,3}$/.test(period) || +period < 15 || +period > 120) throw invalid;
  const encoded = secret.replace(/\s/g, '');
  if (!/^[a-zA-Z2-7]+={0,6}$/.test(encoded) || (encoded.includes('=') && encoded.length % 8)) throw invalid;
  let bits = 0;
  let buffer = 0;
  let binary = '';
  for (const symbol of encoded.replace(/=+$/, '').toUpperCase()) {
    buffer = (buffer << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(symbol);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      binary += String.fromCharCode((buffer >>> bits) & 255);
    }
  }
  if (bits >= 5 || (buffer & ((1 << bits) - 1)) || binary.length < 10 || binary.length > 128) throw invalid;
  return { key: btoa(binary), algorithm, digits: +digits, period: +period };
}

export function matchesOrigin(urls: string[], origin: string) {
  return origin.startsWith('https://') && urls.some(value => {
    try { return new URL(/^https?:\/\//i.test(value) ? value : 'https://' + value).origin === origin; }
    catch { return false; }
  });
}
