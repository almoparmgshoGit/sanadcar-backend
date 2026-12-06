import { z } from 'zod';
import { otpCodeSchema, passwordSchema, phoneSchema, safeText } from '../common/validation.js';
import { isValidRegion } from '../common/saudi-regions.js';

export const registerSchema = z
  .strictObject({
    accountType: z.enum(['individual', 'business']),
    name: safeText(2, 60),
    phone: phoneSchema,
    region: z.string().max(40),
    governorate: z.string().max(40),
    password: passwordSchema,
  })
  .refine((v) => isValidRegion(v.region, v.governorate), { message: 'invalid region/governorate', path: ['governorate'] })
  .refine((v) => !v.password.includes(v.phone), { message: 'must not contain the phone number', path: ['password'] });
export type RegisterDto = z.infer<typeof registerSchema>;

export const verifyRegistrationSchema = z.strictObject({
  phone: phoneSchema,
  code: otpCodeSchema,
  // Re-sent to bind the OTP to the registration that set it (a third party
  // re-registering the same pending phone can't hijack the account).
  password: z.string().min(1).max(128),
});
export type VerifyRegistrationDto = z.infer<typeof verifyRegistrationSchema>;

export const resendOtpSchema = z.strictObject({
  phone: phoneSchema,
  purpose: z.enum(['register', 'reset_password']),
});
export type ResendOtpDto = z.infer<typeof resendOtpSchema>;

export const loginSchema = z.strictObject({
  phone: phoneSchema,
  password: z.string().min(1).max(128),
});
export type LoginDto = z.infer<typeof loginSchema>;

export const refreshSchema = z.strictObject({
  refreshToken: z.string().min(10).max(100).regex(/^rt_[\w-]+$/),
});
export type RefreshDto = z.infer<typeof refreshSchema>;

export const forgotPasswordSchema = z.strictObject({ phone: phoneSchema });
export type ForgotPasswordDto = z.infer<typeof forgotPasswordSchema>;

export const verifyResetSchema = z.strictObject({ phone: phoneSchema, code: otpCodeSchema });
export type VerifyResetDto = z.infer<typeof verifyResetSchema>;

export const resetPasswordSchema = z.strictObject({
  resetToken: z.string().min(10).max(100).regex(/^at_[\w-]+$/),
  newPassword: passwordSchema,
});
export type ResetPasswordDto = z.infer<typeof resetPasswordSchema>;

export const changePasswordSchema = z
  .strictObject({
    currentPassword: z.string().min(1).max(128),
    newPassword: passwordSchema,
  })
  .refine((v) => v.currentPassword !== v.newPassword, { message: 'must differ from the current password', path: ['newPassword'] });
export type ChangePasswordDto = z.infer<typeof changePasswordSchema>;

/** Step-up to shop mode: the account's password again (no other input — the shop comes from the account). */
export const openShopSessionSchema = z.strictObject({ password: z.string().min(1).max(128) });
export type OpenShopSessionDto = z.infer<typeof openShopSessionSchema>;
