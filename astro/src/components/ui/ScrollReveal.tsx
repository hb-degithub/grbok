import React from 'react';
import { motion } from 'framer-motion';

interface ScrollRevealProps {
  children: React.ReactNode;
  /** 仅保留页面调用签名（`posts/[slug].astro` 传了 delay）；当前实现没有入场动画。 */
  delay?: number;
  /** 仅保留页面调用签名；当前实现没有入场动画。 */
  direction?: 'up' | 'down' | 'left' | 'right';
  className?: string;
}

/**
 * 阅读内容的安全包裹层（R1）。
 *
 * 缺陷背景：旧实现把 `initial={{ opacity: 0, y: 40 }}` 交给 framer-motion，
 * 服务端渲染出的 HTML 就是 `style="opacity:0;transform:translateY(40px)"`；
 * 无 JS、脚本加载失败或水合延迟时，被包住的标题、返回链接、文末导航完全透明。
 *
 * 为什么不做“水合后再补动画”：
 * 全站用法都是 `client:visible`（`posts/[slug]` 交互条、`404`、`offline`），
 * 只有元素进入视口才水合，因此“挂载时元素仍在首屏之下”的分支永远不会成立；
 * 而旧注释承诺的“无 IntersectionObserver 时降级为可见”也没有实现 —— 构造器
 * 缺失时 hook 会直接抛错。保留不可达分支只会制造假象。
 *
 * 现在的实现只有一个可验证的保证：**服务端、首帧、水合后都输出 opacity:1**，
 * 不隐藏、不位移，也不依赖任何浏览器观察者或动效偏好检测。它不再提供滚动
 * 入场动画，阅读内容不应依赖这种动效保持可见。
 */
const VISIBLE = { opacity: 1, x: 0, y: 0 } as const;

export default function ScrollReveal({ children, className = '' }: ScrollRevealProps) {
  return (
    <motion.div
      // false = 跳过 enter 动画，直接渲染 animate 目标；SSR 与首次客户端渲染一致。
      initial={false}
      animate={VISIBLE}
      className={className}
    >
      {children}
    </motion.div>
  );
}
