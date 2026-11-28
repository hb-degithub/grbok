import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { useScrollReveal } from '../../hooks/useScrollReveal';

interface ScrollRevealProps {
  children: React.ReactNode;
  delay?: number;
  direction?: 'up' | 'down' | 'left' | 'right';
  className?: string;
}

const DIRECTION_OFFSET = {
  up: { y: 40 },
  down: { y: -40 },
  left: { x: 40 },
  right: { x: -40 },
} as const;

/**
 * 滚动触发动画组件（渐进增强，SSR 安全）。
 *
 * 关键约束：**SSR 首帧与无 JS 环境下永不输出 opacity:0**。
 * 旧实现把 `initial={{ opacity: 0 }}` 直接交给 framer-motion，服务端渲染出的
 * HTML 就是 `<div style="opacity:0">`；脚本被禁用/尚未水合时，被包住的标题、
 * 元信息、返回链接会一直透明，读者看到的是空白（R1 缺陷）。
 *
 * 现在的策略：
 * 1. `initial={false}` + `animate` 目标为可见态 —— 服务端与首次客户端渲染都输出
 *    `opacity: 1`，不产生任何隐藏样式，水合也无样式跳变；
 * 2. 仅在挂载后、且元素整体仍在首屏之下、且用户未要求 reduced-motion 时，
 *    才「补挂」入场动效：此时元素在视口外，隐藏不会被读者看到，滚入后再揭示；
 * 3. 减少动效偏好、老浏览器无 IntersectionObserver 等情况下永不隐藏，
 *    内容保持默认可见。
 *
 * 因此它只适合非关键装饰块；文章标题、正文、返回链接等首屏阅读内容不要包在里面。
 */
export default function ScrollReveal({
  children,
  delay = 0,
  direction = 'up',
  className = '',
}: ScrollRevealProps) {
  const { ref, isVisible } = useScrollReveal({ threshold: 0.1 });
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (typeof window.matchMedia !== 'function') return;
    // reduced-motion：不做任何入场动画，内容保持直接可见。
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    // 只对首屏之下的块补动画：首屏内容若先隐藏再揭示会闪烁，也会造成 CLS。
    if (element.getBoundingClientRect().top >= window.innerHeight) {
      setArmed(true);
    }
  }, [ref]);

  const hidden = { opacity: 0, ...DIRECTION_OFFSET[direction] };
  const shown = { opacity: 1, x: 0, y: 0 };

  return (
    <motion.div
      ref={ref}
      // false = 跳过 enter 动画、直接渲染 animate 目标：SSR 输出 opacity:1，
      // 不给无 JS / 水合前的页面留下任何不可见祖先。
      initial={false}
      animate={armed && !isVisible ? hidden : shown}
      transition={{
        duration: 0.7,
        delay,
        ease: [0.16, 1, 0.3, 1],
      }}
      className={className}
    >
      {children}
    </motion.div>
  );
}
