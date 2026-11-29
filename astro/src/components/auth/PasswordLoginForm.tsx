import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence, type Variants } from 'framer-motion';
import { runAfterAdminCredentialRevoked } from '../../lib/admin-auth-lifecycle';
import { clearAdminStepUp } from '../../lib/admin-step-up';
import PixelButton from '../ui/PixelButton';
import Input from '../ui/Input';
import FormStatus from './FormStatus';
import TotpStepGate from './TotpStepGate';
import { useAuth } from '../../hooks/domains/useAuth';
import {
  RateLimiter,
  clearAuthFailures,
  formatAuthLock,
  getAuthAttemptKey,
  getAuthLockRemainingSeconds,
  normalizeAuthEmail,
  recordAuthFailure,
  setAuthLock,
  withAuthRequestHeaders,
} from '../../lib/security';
import { authService } from '../../lib/services/authService';
import { readLoginRedirectParam, resolveSafePostLoginRedirect } from '../../lib/auth-redirect';

const loginLimiter = new RateLimiter(5, 1 / 12);
// 强制 TOTP 二次验证的角色：仅 admin / super_admin；author 登录后直接进入后台
const totpEnforcedRoles = new Set(['admin', 'super_admin']);

/**
 * 后端在密码登录需要额外 MFA 时返回 mfaId，本表单无法完成该验证。
 * 错误码本身保留（契约测试 / E2E 与 data-error-code 使用），界面只显示可读中文，
 * 不能把 'MFA_UNSUPPORTED' 这样的内部常量直接抛给用户。
 */
const MFA_UNSUPPORTED = 'MFA_UNSUPPORTED';
const MFA_UNSUPPORTED_MESSAGE =
  '该账号需要额外的多因素验证（MFA），当前登录方式暂不支持。请改用支持 MFA 的登录入口，或联系站点管理员。';

const containerVariants: Variants = {
  hidden: { opacity: 0, y: 16 },
  visible: { opacity: 1, y: 0, transition: { duration: 0.4, staggerChildren: 0.08, ease: [0.16, 1, 0.3, 1] } },
  exit: { opacity: 0, y: -16, transition: { duration: 0.25 } },
};

const itemVariants: Variants = {
  hidden: { opacity: 0, y: 12 },
  visible: { opacity: 1, y: 0, transition: { duration: 0.4, ease: [0.16, 1, 0.3, 1] } },
};

function getErrorResponse(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== 'object') return {};
  const err = error as { response?: unknown; data?: unknown; status?: unknown };
  const response = err.response && typeof err.response === 'object' ? err.response as Record<string, unknown> : {};
  if (typeof err.status === 'number') response.status = err.status;
  if (err.data && typeof err.data === 'object') return { ...response, ...(err.data as Record<string, unknown>) };
  return response;
}

function getErrorMessage(error: unknown) {
  const response = getErrorResponse(error);
  const message = response.message;
  if (typeof message === 'string') return message;
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return '';
}

function getMfaId(error: unknown) {
  const response = getErrorResponse(error);
  return typeof response.mfaId === 'string' ? response.mfaId : '';
}

function shouldCooldown(error: unknown) {
  const response = getErrorResponse(error);
  const msg = getErrorMessage(error).toLowerCase();
  return response.status === 429 || msg.includes('过多') || msg.includes('锁定') || msg.includes('稍后') || msg.includes('blocked') || msg.includes('locked') || msg.includes('rate');
}

export default function PasswordLoginForm() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [status, setStatus] = useState<'idle' | 'loading' | 'error'>('idle');
  const [totpStep, setTotpStep] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [success, setSuccess] = useState(false);
  // 登录响应的真实角色：决定成功后跳 /admin 还是回原文章，不能在跳转时假定为 undefined。
  const [postLoginRole, setPostLoginRole] = useState<string | null>(null);
  // 登录页 URL 上的原始 redirect：未信任，必须交给纯函数校验后才能导航。
  // 初始为空串 = 直接访问 /login，保持既有默认落点；挂载后再读地址栏，避免 SSR/水合不一致。
  const [rawRedirect, setRawRedirect] = useState('');
  const { login } = useAuth();

  useEffect(() => {
    setRawRedirect(readLoginRedirectParam(typeof window === 'undefined' ? null : window.location));
  }, []);

  useEffect(() => {
    if (!success) return;
    const target = resolveSafePostLoginRedirect(rawRedirect, postLoginRole);
    const timer = setTimeout(() => { window.location.href = target; }, 500);
    return () => clearTimeout(timer);
  }, [success, postLoginRole, rawRedirect]);

  const failWithCooldown = (key: string, fallbackSeconds = 30 * 60) => {
    const seconds = setAuthLock(key, fallbackSeconds);
    setStatus('error');
    setErrorMessage(`登录尝试过多，请 ${formatAuthLock(seconds)} 后再试`);
  };

  const handlePostLogin = (role: unknown) => {
    setPostLoginRole(typeof role === 'string' ? role : null);
    if (totpEnforcedRoles.has(String(role))) {
      // TOTP 角色先走二次验证，不进入 success 分支：
      // 否则会绕过验证直接跳到 /admin。
      setTotpStep(true);
      setStatus('idle');
      return;
    }
    setSuccess(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorCode('');

    const normalizedEmail = normalizeAuthEmail(email);
    const attemptKey = getAuthAttemptKey(normalizedEmail);
    const remaining = getAuthLockRemainingSeconds(attemptKey);

    if (!normalizedEmail || !password) {
      setStatus('error');
      setErrorMessage('请填写邮箱和密码');
      return;
    }

    if (remaining > 0) {
      setStatus('error');
      setErrorMessage(`登录尝试过多，请 ${formatAuthLock(remaining)} 后再试`);
      return;
    }

    if (!loginLimiter.tryConsume()) {
      setStatus('error');
      setErrorMessage('操作太频繁，请稍后再试');
      return;
    }

    setStatus('loading');
    setErrorMessage('');
    try {
      const auth = await runAfterAdminCredentialRevoked(
        authService.getPocketBase(),
        () => clearAdminStepUp({ includeClientSession: true }),
        () => withAuthRequestHeaders(authService.getPocketBase(), () => authService.getPocketBase().collection('users').authWithPassword(normalizedEmail, password)),
      );
      clearAuthFailures(attemptKey);
      handlePostLogin(auth.record?.role);
    } catch (err: unknown) {
      const nextMfaId = getMfaId(err);
      if (nextMfaId) {
        setStatus('error');
        setErrorCode(MFA_UNSUPPORTED);
        setErrorMessage(MFA_UNSUPPORTED_MESSAGE);
        return;
      }

      if (shouldCooldown(err)) {
        failWithCooldown(attemptKey);
        return;
      }

      const lockSeconds = recordAuthFailure(attemptKey);
      setStatus('error');
      setErrorMessage(lockSeconds > 0 ? `登录失败次数过多，请 ${formatAuthLock(lockSeconds)} 后再试` : '邮箱或密码错误');
    }
  };


  if (totpStep) {
    return (
      <TotpStepGate
        onReturnToLogin={() => {
          setTotpStep(false);
          setStatus('idle');
          setPostLoginRole(null);
        }}
      />
    );
  }

  return (
    <AnimatePresence mode="wait">
      {success ? (
        <motion.div key="success" initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} transition={{ duration: 0.3 }} className="flex flex-col items-center gap-3 py-8">
          <div className="flex h-14 w-14 items-center justify-center rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-line-soft)]">
            <svg className="h-7 w-7 text-[var(--sf-accent)]" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" /></svg>
          </div>
          <p className="text-sm font-medium text-[var(--sf-ink)]">登录成功</p>
        </motion.div>
      ) : (
        <motion.div key="form" initial={false} exit={{ opacity: 0, scale: 0.95 }}>
          <motion.form key="password-form" variants={containerVariants} initial="hidden" animate="visible" exit="exit" onSubmit={handleSubmit} className="space-y-3 sm:space-y-4" noValidate data-error-code={status === 'error' && errorCode ? errorCode : undefined}>
            <motion.div variants={itemVariants}>
              <Input label="邮箱" type="email" placeholder="your@email.com" value={email} onChange={(e) => { setEmail(e.target.value); if (status === 'error') setStatus('idle'); }} required autoComplete="email" />
            </motion.div>

            <motion.div variants={itemVariants}>
              <Input label="密码" type="password" placeholder="输入密码" value={password} onChange={(e) => { setPassword(e.target.value); if (status === 'error') setStatus('idle'); }} required autoComplete="current-password" />
            </motion.div>

            <motion.div variants={itemVariants}>
              <FormStatus message={status === 'error' ? errorMessage : ''} />
            </motion.div>

            <motion.div variants={itemVariants}>
              <PixelButton type="submit" loading={status === 'loading'} variant="primary">
                {status === 'loading' ? '登录中...' : '登录'}
              </PixelButton>
            </motion.div>
            <motion.div variants={itemVariants} className="flex justify-end">
              <a href="/forgot-password" className="text-xs text-[var(--sf-ink-3)] no-underline transition-colors hover:text-[var(--sf-accent)]">
                忘记密码？
              </a>
            </motion.div>
          </motion.form>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
