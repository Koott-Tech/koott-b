/**
 * Email codes (registration, password reset, email change): 6 digits from crypto.randomInt,
 * 15 minutes, 5 tries. Only an HMAC of the code is stored, in email_verifications.otp_hash
 * (story 10.3, requirement 8; SB-24; migration 0045), as utils/phoneVerification.js does: no
 * row holds the plain code, and a resend makes a new code (the old one cannot be read back),
 * keeping the row's tries and expiry. The old `otp` column is no longer written or read.
 * One pending code per address AND flow (story 10.5, requirement 3; SB-18): a send replaces
 * only the pending code of its own verification_type, so a registration send never wipes a
 * client's pending password-reset code.
 * Logs carry no email and no code (AD-21).
 */
const crypto = require('crypto');
const env = require('../config/env');
const logger = require('./logger');
const { supabaseAdmin } = require('../config/supabase');
const emailService = require('./emailService');

// Derived from JWT_SECRET but distinct from the login and phone keys.
const codeKey = () => crypto.createHash('sha256').update(`${env.JWT_SECRET}:email-verification`).digest();

/** The stored form of a code: HMAC-SHA256 over the address (lower-cased) and the code. */
const hashCode = (email, code) => crypto
  .createHmac('sha256', codeKey())
  .update(`${String(email || '').trim().toLowerCase()}:${String(code || '')}`)
  .digest('hex');

const sameHash = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !/^[0-9a-f]+$/i.test(a)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
};

class EmailVerificationService {
  constructor() {
    this.OTP_LENGTH = 6;
    this.OTP_EXPIRY_MINUTES = 15;
    this.MAX_ATTEMPTS = 5;
  }

  /** A random 6-digit code (crypto.randomInt; leading zeros kept). */
  generateOTP() {
    return String(crypto.randomInt(0, 1000000)).padStart(this.OTP_LENGTH, '0');
  }

  /** The HMAC stored in otp_hash for this address and code. */
  hashOTP(email, code) {
    return hashCode(email, code);
  }

  /**
   * Send OTP to email for verification
   * @param {string} email - Email address
   * @param {string} verificationType - Type of verification (registration, password_reset, email_change)
   * @param {string} userRole - Role of user (client, psychologist, admin)
   * @returns {Promise<Object>} Success/error response
   */
  /**
   * Mask email address for logging
   * @param {string} email - Email address
   * @returns {string} Masked email
   */
  maskEmail(email) {
    if (!email || typeof email !== 'string') {
      return '***@***';
    }
    const [localPart, domain] = email.split('@');
    if (!localPart || !domain) {
      return '***@***';
    }
    const maskedLocal = localPart.length > 2
      ? localPart[0] + '*'.repeat(Math.min(localPart.length - 2, 5)) + localPart[localPart.length - 1]
      : '*'.repeat(localPart.length);
    return `${maskedLocal}@${domain}`;
  }

  async sendOTP(email, verificationType = 'registration', userRole = 'client') {
    try {
      logger.info({ event: 'email-code.send', verificationType }, 'Sending an email code');

      // The address's active code of this flow, if any: a resend keeps its tries and its
      // expiry (as when the same row was re-sent), but gets a new code.
      const { data: existing } = await supabaseAdmin
        .from('email_verifications')
        .select('id, attempts, expires_at, verification_type')
        .eq('email', email)
        .eq('verification_type', verificationType)
        .eq('is_verified', false)
        .gt('expires_at', new Date().toISOString())
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (existing && existing.attempts >= this.MAX_ATTEMPTS) {
        return {
          success: false,
          message: 'Maximum verification attempts exceeded. Please try again later.',
          error: 'MAX_ATTEMPTS_EXCEEDED'
        };
      }

      const carry = existing && existing.verification_type === verificationType ? existing : null;
      const otp = this.generateOTP();
      const expiresAt = carry && carry.expires_at
        ? carry.expires_at
        : new Date(Date.now() + this.OTP_EXPIRY_MINUTES * 60 * 1000).toISOString();

      // One unverified code per address and flow: the old one (and any expired one) of this
      // flow is deleted, so it can no longer be used or read back. Other flows' codes stay.
      await supabaseAdmin
        .from('email_verifications')
        .delete()
        .eq('email', email)
        .eq('verification_type', verificationType)
        .eq('is_verified', false);

      const { data: verification, error: verificationError } = await supabaseAdmin
        .from('email_verifications')
        .insert([{
          email,
          otp_hash: this.hashOTP(email, otp),
          verification_type: verificationType,
          user_role: userRole,
          is_verified: false,
          attempts: carry ? carry.attempts || 0 : 0,
          expires_at: expiresAt
        }])
        .select('id, expires_at')
        .single();

      if (verificationError || !verification) {
        logger.error({ event: 'email-code.store-failed', code: verificationError && verificationError.code }, 'Email code not stored');
        return { success: false, message: 'Failed to send OTP', error: 'SEND_FAILED' };
      }

      await this.sendOTPEmail(email, otp, verificationType, userRole, verification.id);
      logger.info({ event: 'email-code.sent', verificationType, resend: !!carry }, 'Email code sent');

      return {
        success: true,
        message: 'OTP sent successfully',
        // The address and the expiry only: no `attempts`, so no answer tells a stranger how
        // many tries a pending code has used (story 10.5, requirement 5).
        data: {
          email,
          expiresAt: verification.expires_at
        }
      };

    } catch (error) {
      logger.error({ event: 'email-code.send-failed', err: error }, 'Email code could not be sent');
      return {
        success: false,
        message: 'Failed to send OTP',
        error: 'SEND_FAILED'
      };
    }
  }

  /**
   * Send OTP email using the email service
   * @param {string} email - Email address
   * @param {string} otp - OTP code
   * @param {string} verificationType - Type of verification
   * @param {string} userRole - User role
   * @param {string} id - The code's record
   */
  async sendOTPEmail(email, otp, verificationType, userRole, id) {
    const subject = this.getEmailSubject(verificationType);
    const htmlContent = this.getEmailHTML(email, otp, verificationType, userRole);
    const textContent = this.getEmailText(email, otp, verificationType, userRole);

    await emailService.sendEmail({
      to: email,
      subject: subject,
      html: htmlContent,
      text: textContent,
      about: { kind: `Email code (${verificationType})`, id }
    });
  }

  /**
   * Check a code: the address's active row of this type, 5 tries, then its HMAC compared
   * in constant time. A row from before 0045 (plain `otp`, no otp_hash) matches nothing.
   */
  async verifyOTP(email, otp, verificationType = 'registration') {
    try {
      const { data: verification, error: verificationError } = await supabaseAdmin
        .from('email_verifications')
        .select('id, otp_hash, attempts')
        .eq('email', email)
        .eq('verification_type', verificationType)
        .eq('is_verified', false)
        .gt('expires_at', new Date().toISOString())
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (verificationError || !verification) {
        return {
          success: false,
          message: 'Invalid or expired OTP',
          error: 'INVALID_OTP'
        };
      }

      const attempts = verification.attempts || 0;
      if (attempts >= this.MAX_ATTEMPTS) {
        return {
          success: false,
          message: 'Maximum verification attempts exceeded',
          error: 'MAX_ATTEMPTS_EXCEEDED'
        };
      }

      // The try is counted before the code is looked at, and only by the one who read this count:
      // many tries at the same moment must not pass as one (story 5.10).
      const { data: counted } = await supabaseAdmin
        .from('email_verifications')
        .update({ attempts: attempts + 1 })
        .eq('id', verification.id)
        .eq('attempts', attempts)
        .select('id');
      if (!counted || !counted.length) {
        return { success: false, message: 'Invalid or expired OTP', error: 'INVALID_OTP' };
      }

      if (!sameHash(verification.otp_hash, this.hashOTP(email, String(otp || '').trim()))) {
        return {
          success: false,
          message: 'Invalid OTP code',
          error: 'INVALID_OTP',
          attemptsLeft: this.MAX_ATTEMPTS - (attempts + 1)
        };
      }

      const { error: updateError } = await supabaseAdmin
        .from('email_verifications')
        .update({
          is_verified: true,
          verified_at: new Date().toISOString()
        })
        .eq('id', verification.id);

      if (updateError) {
        logger.error({ event: 'email-code.mark-failed', code: updateError.code }, 'Email code not marked verified');
        return { success: false, message: 'Failed to verify OTP', error: 'VERIFY_FAILED' };
      }

      logger.info({ event: 'email-code.verified', verificationType }, 'Email code verified');

      return {
        success: true,
        message: 'Email verified successfully',
        data: {
          email,
          verifiedAt: new Date().toISOString(),
          verificationType
        }
      };

    } catch (error) {
      logger.error({ event: 'email-code.verify-failed', err: error }, 'Email code could not be checked');
      return {
        success: false,
        message: 'Failed to verify OTP',
        error: 'VERIFY_FAILED'
      };
    }
  }

  /**
   * Check if email is verified
   * @param {string} email - Email address
   * @param {string} verificationType - Type of verification
   * @returns {Promise<boolean>} Verification status
   */
  async isEmailVerified(email, verificationType = 'registration') {
    try {
      // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
      // limit(1): an address verified twice (two verified rows) is still verified.
      const { data: verification } = await supabaseAdmin
        .from('email_verifications')
        .select('is_verified')
        .eq('email', email)
        .eq('verification_type', verificationType)
        .eq('is_verified', true)
        .limit(1)
        .maybeSingle();

      return !!verification;
    } catch (error) {
      logger.error({ event: 'email-code.verified-check-failed', err: error }, 'Email verified check failed');
      return false;
    }
  }

  /**
   * Get email subject based on verification type
   * @param {string} verificationType - Type of verification
   * @returns {string} Email subject
   */
  getEmailSubject(verificationType) {
    const subjects = {
      'registration': 'Verify Your Email - Koott Account',
      'password_reset': 'Reset Your Password - Koott',
      'email_change': 'Verify Your New Email - Koott'
    };
    return subjects[verificationType] || 'Email Verification - Koott';
  }

  /**
   * Get HTML email content
   * @param {string} email - Email address
   * @param {string} otp - OTP code
   * @param {string} verificationType - Type of verification
   * @param {string} userRole - User role
   * @returns {string} HTML content
   */
  getEmailHTML(email, otp, verificationType, userRole) {
    const platformName = 'Koott';
    const verificationMessage = this.getVerificationMessage(verificationType, userRole);
    
    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Email Verification - ${platformName}</title>
        <style>
          body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
          .container { max-width: 600px; margin: 0 auto; padding: 20px; }
          .header { background: #4F46E5; color: white; padding: 20px; text-align: center; border-radius: 8px 8px 0 0; }
          .content { background: #f9f9f9; padding: 30px; border-radius: 0 0 8px 8px; }
          .otp-box { background: #4F46E5; color: white; font-size: 32px; font-weight: bold; text-align: center; padding: 20px; margin: 20px 0; border-radius: 8px; letter-spacing: 8px; }
          .footer { text-align: center; margin-top: 30px; color: #666; font-size: 14px; }
          .warning { background: #FEF3C7; border: 1px solid #F59E0B; padding: 15px; border-radius: 8px; margin: 20px 0; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h1>${platformName}</h1>
            <p>Child Therapy Platform</p>
          </div>
          <div class="content">
            <h2>Email Verification Required</h2>
            <p>Hello,</p>
            <p>${verificationMessage}</p>
            
            <p>Please use the following verification code:</p>
            <div class="otp-box">${otp}</div>
            
            <div class="warning">
              <strong>Important:</strong>
              <ul>
                <li>This code will expire in 15 minutes</li>
                <li>You have 5 attempts to enter the correct code</li>
                <li>Do not share this code with anyone</li>
              </ul>
            </div>
            
            <p>If you didn't request this verification, please ignore this email.</p>
            
            <p>Best regards,<br>The ${platformName} Team</p>
          </div>
          <div class="footer">
            <p>This is an automated message. Please do not reply to this email.</p>
            <p>&copy; 2024 ${platformName}. All rights reserved.</p>
          </div>
        </div>
      </body>
      </html>
    `;
  }

  /**
   * Get plain text email content
   * @param {string} email - Email address
   * @param {string} otp - OTP code
   * @param {string} verificationType - Type of verification
   * @param {string} userRole - User role
   * @returns {string} Plain text content
   */
  getEmailText(email, otp, verificationType, userRole) {
    const verificationMessage = this.getVerificationMessage(verificationType, userRole);
    
    return `
Koott - Child Therapy Platform

Email Verification Required

Hello,

${verificationMessage}

Please use the following verification code: ${otp}

Important:
- This code will expire in 15 minutes
- You have 5 attempts to enter the correct code
- Do not share this code with anyone

If you didn't request this verification, please ignore this email.

Best regards,
The Koott Team

---
This is an automated message. Please do not reply to this email.
© 2024 Koott. All rights reserved.
    `;
  }

  /**
   * Get verification message based on type and role
   * @param {string} verificationType - Type of verification
   * @param {string} userRole - User role
   * @returns {string} Verification message
   */
  getVerificationMessage(verificationType, userRole) {
    const roleText = userRole === 'psychologist' ? 'psychologist' : 'client';
    
    const messages = {
      'registration': `Thank you for registering as a ${roleText} on Koott. To complete your registration and start using our platform, please verify your email address.`,
      'password_reset': `You have requested to reset your password for your Koott account. Please verify your email to proceed with password reset.`,
      'email_change': `You have requested to change your email address for your Koott account. Please verify your new email address to complete the change.`
    };
    
    return messages[verificationType] || 'Please verify your email address to continue using Koott.';
  }

  /**
   * Clean up expired verifications (should be called periodically)
   * @returns {Promise<number>} Number of cleaned up records
   */
  async cleanupExpiredVerifications() {
    try {
      // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
      const { data, error } = await supabaseAdmin
        .from('email_verifications')
        .delete()
        .lt('expires_at', new Date().toISOString())
        .select('id');

      if (error) {
        logger.error({ event: 'email-code.cleanup-failed', code: error.code }, 'Expired email codes not cleaned up');
        return 0;
      }

      logger.info({ event: 'email-code.cleaned', count: data?.length || 0 }, 'Expired email codes cleaned up');
      return data?.length || 0;
    } catch (error) {
      logger.error({ event: 'email-code.cleanup-failed', err: error }, 'Expired email codes not cleaned up');
      return 0;
    }
  }
}

module.exports = new EmailVerificationService();
