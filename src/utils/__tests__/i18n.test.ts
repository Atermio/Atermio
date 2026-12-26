import { describe, expect, it } from 'vitest';
import { detectSystemLanguage } from '../i18n';

describe('detectSystemLanguage', () => {
  it('returns zh-CN for Chinese OS locales', () => {
    expect(detectSystemLanguage('zh')).toBe('zh-CN');
    expect(detectSystemLanguage('zh-CN')).toBe('zh-CN');
    expect(detectSystemLanguage('zh-TW')).toBe('zh-CN');
    expect(detectSystemLanguage('zh-HK')).toBe('zh-CN');
    expect(detectSystemLanguage('zh-SG')).toBe('zh-CN');
    expect(detectSystemLanguage('zh-Hans-CN')).toBe('zh-CN');
    expect(detectSystemLanguage('zh_CN')).toBe('zh-CN');
    expect(detectSystemLanguage(['zh-CN', 'en-US'])).toBe('zh-CN');
  });

  it('returns en-US for all non-Chinese OS locales', () => {
    expect(detectSystemLanguage('en')).toBe('en-US');
    expect(detectSystemLanguage('en-US')).toBe('en-US');
    expect(detectSystemLanguage('en-GB')).toBe('en-US');
    expect(detectSystemLanguage('ja-JP')).toBe('en-US');
    expect(detectSystemLanguage('ko-KR')).toBe('en-US');
    expect(detectSystemLanguage('de-DE')).toBe('en-US');
    expect(detectSystemLanguage('fr-FR')).toBe('en-US');
    expect(detectSystemLanguage('es-ES')).toBe('en-US');
    expect(detectSystemLanguage(['en-US', 'zh-CN'])).toBe('en-US');
    expect(detectSystemLanguage([])).toBe('en-US');
    expect(detectSystemLanguage('')).toBe('en-US');
  });
});
