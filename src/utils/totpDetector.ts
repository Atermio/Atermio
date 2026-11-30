import jsQR from 'jsqr';
import { stripAnsi } from './logging';

/**
 * Patterns matching 2FA / OTP / MFA challenges across SSH PAM, JumpServer,
 * DAS-Security (安恒), Alibaba/Tencent Bastions, Cisco/H3C RADIUS, and Duo.
 */
const TOTP_CHALLENGE_PATTERNS: RegExp[] = [
  /verification\s*code\s*[:：]\s*$/i,
  /google\s*authenticator\s*(?:code|token)?\s*[:：]\s*$/i,
  /authenticator\s*(?:code|token)\s*[:：]\s*$/i,
  /one[\s-]*time\s*(?:password|passcode|code)\s*[:：]\s*$/i,
  /\[?\s*mfa\s*(?:auth|code|token)?\s*\]?\s*[:：]\s*$/i,
  /\b(?:totp|otp|2fa)\s*(?:code|token|pin|password)?\s*[:：]\s*$/i,
  /enter\s*(?:your\s*)?(?:otp|mfa|2fa|verification|passcode|token)\s*(?:code)?\s*[:：]\s*$/i,
  /token\s*(?:code|pin)\s*[:：]\s*$/i,
  /动态口令\s*[:：]?\s*$/,
  /动态验证码\s*[:：]?\s*$/,
  /二次验证(?:码)?\s*[:：]?\s*$/,
  /双因素认证(?:码)?\s*[:：]?\s*$/,
  /谷歌验证码\s*[:：]?\s*$/,
  /请输入\s*(?:MFA|OTP|2FA|动态|安全)?\s*(?:口令|验证码)\s*[:：]?\s*$/i,
];

/**
 * Inspects a recent terminal output chunk and returns the matched 2FA prompt line
 * if the remote host or bastion is asking for a one-time code.
 */
export function detectTotpChallenge(rawTerminalTail: string): string | null {
  if (!rawTerminalTail) return null;
  const cleaned = stripAnsi(rawTerminalTail).replace(/\r/g, '\n');
  const lines = cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return null;

  // Check the last 2 non-empty lines (some bastions print a prompt then a newline)
  const candidates = lines.slice(-2);
  for (const line of candidates) {
    if (line.length > 140) continue;
    for (const pattern of TOTP_CHALLENGE_PATTERNS) {
      if (pattern.test(line)) {
        return line;
      }
    }
  }
  return null;
}

/**
 * Decodes a QR code (`otpauth://...` or `otpauth-migration://...`) from an image File/Blob
 * (supports file upload, drag-and-drop, and Ctrl+V screenshot paste).
 */
export async function decodeQrFromImageBlob(blob: Blob): Promise<string> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to load image for QR decoding'));
      el.src = objectUrl;
    });

    const maxDim = 1600;
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.drawImage(img, 0, 0, w, h);
    const imageData = ctx.getImageData(0, 0, w, h);
    const decoded = jsQR(imageData.data, imageData.width, imageData.height, {
      inversionAttempts: 'attemptBoth',
    });
    if (!decoded || !decoded.data) {
      throw new Error('No QR code detected in this image');
    }
    return decoded.data.trim();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
