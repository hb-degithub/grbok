// 共享动效预设：全站统一的缓动、时长与 framer-motion variants。
// 新增动画组件优先复用本文件，避免每处各写一套参数。
import type { Variants, Transition } from 'framer-motion';

/** 全站主缓动（与 global.css 的 --ease-out-expo 一致） */
export const EASE_OUT_EXPO: [number, number, number, number] = [0.16, 1, 0.3, 1];

/** 统一节奏档位（轨道日志：干脆、短促、不拖泥带水） */
export const DURATION_FAST = 0.16;
export const DURATION_BASE = 0.24;
export const DURATION_SLOW = 0.36;

/** 精准阻尼弹簧：用于指示条、菜单与交互控件 */
export const SPRING_CRISP: Transition = {
  type: 'spring',
  stiffness: 420,
  damping: 32,
  mass: 0.8,
};

/** Dock 缩放弹簧：高响应且收敛利落，避免松软回弹 */
export const SPRING_DOCK = {
  mass: 0.12,
  stiffness: 260,
  damping: 22,
} as const;

/** 侧边抽屉弹簧：利落滑入、无过冲晃动 */
export const SPRING_DRAWER: Transition = {
  type: 'spring',
  stiffness: 320,
  damping: 32,
  mass: 0.9,
};

/** 入场：轻微上浮 + 淡入 */
export const fadeUp: Variants = {
  hidden: { opacity: 0, y: 10 },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: DURATION_SLOW, ease: EASE_OUT_EXPO },
  },
};

/** 错峰容器：配合 fadeUp 等子项 variants 使用 */
export const staggerContainer = (
  staggerChildren = 0.05,
  delayChildren = 0,
): Variants => ({
  hidden: {},
  visible: { transition: { staggerChildren, delayChildren } },
});

/** 弹窗遮罩淡入/淡出 */
export const modalOverlayVariants: Variants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: { duration: DURATION_FAST, ease: EASE_OUT_EXPO },
  },
  exit: {
    opacity: 0,
    transition: { duration: 0.14, ease: 'easeIn' },
  },
};

/** 弹窗面板：微缩 + 轻微位移入场 */
export const modalPanelVariants: Variants = {
  hidden: { opacity: 0, scale: 0.98, y: -8 },
  visible: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: { duration: 0.2, ease: EASE_OUT_EXPO },
  },
  exit: {
    opacity: 0,
    scale: 0.985,
    y: -6,
    transition: { duration: 0.14, ease: 'easeIn' },
  },
};

/** 下拉菜单弹出 */
export const menuPopVariants: Variants = {
  hidden: { opacity: 0, y: -6, scale: 0.98 },
  visible: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { duration: DURATION_FAST, ease: EASE_OUT_EXPO },
  },
  exit: {
    opacity: 0,
    y: -4,
    scale: 0.98,
    transition: { duration: 0.12, ease: 'easeIn' },
  },
};

/** Toast 通知进退场 */
export const toastVariants: Variants = {
  hidden: { opacity: 0, y: 12, scale: 0.97 },
  visible: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { duration: 0.2, ease: EASE_OUT_EXPO },
  },
  exit: {
    opacity: 0,
    y: -6,
    scale: 0.97,
    transition: { duration: 0.15, ease: 'easeIn' },
  },
};

/** 弹性按压/回弹过渡 */
export const springPop: Transition = { type: 'spring', stiffness: 420, damping: 24 };

/** 悬停上浮 / 按压缩放（配合 whileHover / whileTap） */
export const hoverLift = { y: -2 } as const;
export const tapPress = { scale: 0.98 } as const;
