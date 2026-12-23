import { describe, it, expect } from 'vitest';
import { PrivacyMasker } from '../privacyMasker';
import type { Session } from '../../types';

describe('PrivacyMasker', () => {
  it('masks google-authenticator QR URLs, secret keys, verification codes, and emergency scratch codes losslessly', () => {
    const masker = new PrivacyMasker();
    const terminalOutput = [
      'Warning: pasting the following URL into your browser exposes the OTP secret to Google:',
      '  https://www.google.com/chart?chs=200x200&chld=M|0&cht=qr&chl=otpauth://totp/root@ks%3Fsecret%3D72GS7QH5YAKVK5CYO3YHRYZNCU%26issuer%3Dks',
      'Your new secret key is: 72GS7QH5YAKVK5CYO3YHRYZNCU',
      'Your verification code is 482910',
      'Your emergency scratch codes are:',
      '  12345678',
      '  23456789',
      '  34567890',
      '  45678901',
      '  56789012',
      'Do you want me to update your "/root/.google_authenticator" file? (y/n)',
      'Plain URI: otpauth://totp/ops?secret=JBSWY3DPEHPK3PXP&issuer=Corp',
      'Regular number outside block: 87654321',
    ].join('\n');

    const masked = masker.mask(terminalOutput);

    expect(masked).not.toContain('72GS7QH5YAKVK5CYO3YHRYZNCU');
    expect(masked).not.toContain('JBSWY3DPEHPK3PXP');
    expect(masked).not.toContain('482910');
    expect(masked).not.toContain('12345678');
    expect(masked).not.toContain('23456789');
    expect(masked).not.toContain('56789012');
    expect(masked).toContain('__REDACTED_OTP_SECRET_');
    expect(masked).toContain('__REDACTED_OTP_CODE_');
    expect(masked).toContain('__REDACTED_SCRATCH_CODE_');
    // Unrelated numbers outside the scratch codes block stay readable
    expect(masked).toContain('87654321');
    // Idempotent & exact round-trip restoration
    expect(masker.mask(masked)).toBe(masked);
    expect(masker.restore(masked)).toBe(terminalOutput);
  });

  it('registers session password, jumpHostPassword, and proxyPassword automatically', () => {
    const sess: Session = {
      id: 's1',
      name: 'prod',
      type: 'ssh',
      active: true,
      password: 'MainSshPassword!1',
      jumpHostPassword: 'BastionPassword!2',
      proxyPassword: 'SocksProxyPassword!3',
    };
    const masker = new PrivacyMasker(sess);
    const input = 'logs: MainSshPassword!1 BastionPassword!2 SocksProxyPassword!3';
    const masked = masker.mask(input);

    expect(masked).not.toContain('MainSshPassword!1');
    expect(masked).not.toContain('BastionPassword!2');
    expect(masked).not.toContain('SocksProxyPassword!3');
    expect(masker.restore(masked)).toBe(input);
  });
});
