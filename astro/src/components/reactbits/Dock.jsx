import { motion, useMotionValue, useSpring, useTransform, AnimatePresence, useReducedMotion } from 'framer-motion';
import { Children, cloneElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EASE_OUT_EXPO, SPRING_DOCK } from '../../lib/motion';

import './Dock.css';

function DockItem({
  children,
  className = '',
  href,
  onClick,
  mouseX,
  spring,
  distance,
  magnification,
  baseItemSize,
  label,
  active,
  hasPopup,
  expanded,
  prefersReducedMotion,
  onLiquidTarget,
  registerRef,
}) {
  const ref = useRef(null);
  const isHovered = useMotionValue(0);

  const mouseDistance = useTransform(mouseX, val => {
    const rect = ref.current?.getBoundingClientRect() ?? {
      x: 0,
      width: baseItemSize
    };
    return val - rect.x - baseItemSize / 2;
  });

  const targetSize = useTransform(mouseDistance, [-distance, 0, distance], [baseItemSize, magnification, baseItemSize]);
  const size = useSpring(targetSize, spring);

  const setNode = useCallback(
    node => {
      ref.current = node;
      registerRef?.(node);
    },
    [registerRef],
  );

  const handleKeyDown = e => {
    if (!href && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      onClick?.(ref.current);
    }
  };

  const Component = href ? motion.a : motion.button;

  const reducedStyle = prefersReducedMotion
    ? { width: baseItemSize, height: baseItemSize }
    : { width: size, height: size };

  return (
    <Component
      ref={setNode}
      href={href}
      type={href ? undefined : 'button'}
      style={reducedStyle}
      onHoverStart={() => {
        isHovered.set(1);
        onLiquidTarget?.(ref.current);
      }}
      onHoverEnd={() => isHovered.set(0)}
      onFocus={() => {
        isHovered.set(1);
        onLiquidTarget?.(ref.current);
      }}
      onBlur={() => isHovered.set(0)}
      onClick={onClick ? () => onClick(ref.current) : undefined}
      className={`dock-item ${active ? 'dock-item--active' : ''} ${className}`}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      aria-haspopup={hasPopup}
      aria-expanded={expanded}
      onKeyDown={handleKeyDown}
    >
      {Children.map(children, child => cloneElement(child, { isHovered, prefersReducedMotion }))}
    </Component>
  );
}

function DockLabel({ children, className = '', ...rest }) {
  const { isHovered, prefersReducedMotion } = rest;
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    if (!isHovered) return;
    const unsubscribe = isHovered.on('change', latest => {
      setIsVisible(latest === 1);
    });
    return () => unsubscribe();
  }, [isHovered]);

  return (
    <AnimatePresence>
      {isVisible && (
        <motion.div
          initial={prefersReducedMotion ? { opacity: 1, y: 10, scale: 1 } : { opacity: 0, y: 4, scale: 0.96 }}
          animate={{ opacity: 1, y: 10, scale: 1 }}
          exit={prefersReducedMotion ? { opacity: 0, y: 10, scale: 1 } : { opacity: 0, y: 4, scale: 0.96 }}
          transition={prefersReducedMotion ? { duration: 0 } : { duration: 0.15, ease: EASE_OUT_EXPO }}
          className={`dock-label ${className}`}
          role="tooltip"
          style={{ x: '-50%' }}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function DockIcon({ children, className = '' }) {
  return <div className={`dock-icon ${className}`}>{children}</div>;
}

export default function Dock({
  items,
  className = '',
  spring = SPRING_DOCK,
  magnification = 70,
  distance = 200,
  panelHeight = 68,
  dockHeight = 256,
  baseItemSize = 50
}) {
  const prefersReducedMotion = useReducedMotion();
  const mouseX = useMotionValue(Infinity);
  const isHovered = useMotionValue(0);
  const panelRef = useRef(null);
  const liquidRef = useRef(null);
  const itemRefs = useRef([]);
  const liquidState = useRef({
    x: 0,
    w: baseItemSize,
    h: baseItemSize,
    targetX: 0,
    targetW: baseItemSize,
    targetH: baseItemSize,
    targetEl: null,
    trackingHover: false,
    vx: 0,
    vw: 0,
    vh: 0,
    initialized: false,
    visible: false,
    raf: 0,
  });

  const activeIndex = useMemo(() => items.findIndex(item => item.active), [items]);

  const moveLiquidToElement = useCallback(
    (el, instant = false, isHoverTarget = false) => {
      const pill = liquidRef.current;
      const panel = panelRef.current;
      const st = liquidState.current;
      if (!pill || !panel) return;

      st.targetEl = el ?? null;
      st.trackingHover = Boolean(isHoverTarget && el);

      if (!el) {
        st.visible = false;
        pill.style.opacity = '0';
        return;
      }

      const nextX = el.offsetLeft;
      const nextW = el.offsetWidth || baseItemSize;
      const nextH = el.offsetHeight || baseItemSize;
      if (!nextW || !nextH) return;

      st.targetX = nextX;
      st.targetW = nextW;
      st.targetH = nextH;
      st.visible = true;

      if (!st.initialized || instant || prefersReducedMotion || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
        st.initialized = true;
        st.x = nextX;
        st.w = nextW;
        st.h = nextH;
        st.vx = 0;
        st.vw = 0;
        st.vh = 0;
        pill.style.opacity = '1';
        pill.style.width = `${st.w}px`;
        pill.style.height = `${st.h}px`;
        pill.style.transform = `translate3d(${st.x}px, 0, 0) scale3d(1, 1, 1)`;
        return;
      }

      const step = () => {
        st.raf = 0;
        // 悬停或放大回弹期间实时同步目标图标尺寸与 offsetLeft，避免 46px→62px 放大错位
        if (st.targetEl && st.targetEl.isConnected) {
          const liveW = st.targetEl.offsetWidth;
          const liveH = st.targetEl.offsetHeight;
          if (liveW > 0 && liveH > 0) {
            st.targetX = st.targetEl.offsetLeft;
            st.targetW = liveW;
            st.targetH = liveH;
          }
        }

        const stiffness = 0.22;
        const damping = 0.68;
        st.vx = (st.vx + (st.targetX - st.x) * stiffness) * damping;
        st.vw = (st.vw + (st.targetW - st.w) * stiffness) * damping;
        st.vh = (st.vh + (st.targetH - st.h) * stiffness) * damping;
        st.x += st.vx;
        st.w += st.vw;
        st.h += st.vh;

        const speed = Math.abs(st.vx);
        const stretchX = Math.min(0.34, speed * 0.02);
        const squashY = Math.min(0.16, speed * 0.009);
        const skew = Math.max(-5.5, Math.min(5.5, st.vx * 0.28));

        pill.style.opacity = st.visible ? '1' : '0';
        pill.style.width = `${Math.max(24, st.w)}px`;
        pill.style.height = `${Math.max(24, st.h)}px`;
        pill.style.transform = `translate3d(${st.x}px, 0, 0) scaleX(${(1 + stretchX).toFixed(4)}) scaleY(${(1 - squashY).toFixed(4)}) skewX(${skew.toFixed(2)}deg)`;

        const unsettled =
          Math.abs(st.targetX - st.x) > 0.14 ||
          Math.abs(st.vx) > 0.08 ||
          Math.abs(st.targetW - st.w) > 0.14 ||
          Math.abs(st.vw) > 0.08 ||
          Math.abs(st.targetH - st.h) > 0.14 ||
          Math.abs(st.vh) > 0.08;

        if (unsettled || st.trackingHover) {
          st.raf = window.requestAnimationFrame(step);
        } else {
          st.x = st.targetX;
          st.w = st.targetW;
          st.h = st.targetH;
          st.vx = 0;
          st.vw = 0;
          st.vh = 0;
          pill.style.width = `${st.w}px`;
          pill.style.height = `${st.h}px`;
          pill.style.transform = `translate3d(${st.x}px, 0, 0) scale3d(1, 1, 1)`;
        }
      };

      if (!st.raf) st.raf = window.requestAnimationFrame(step);
    },
    [baseItemSize, prefersReducedMotion],
  );

  const syncToActive = useCallback(
    (instant = false) => {
      const activeEl = activeIndex >= 0 ? itemRefs.current[activeIndex] ?? null : null;
      moveLiquidToElement(activeEl, instant, false);
    },
    [activeIndex, moveLiquidToElement],
  );

  useEffect(() => {
    syncToActive(false);
    const onResize = () => syncToActive(true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (liquidState.current.raf) {
        window.cancelAnimationFrame(liquidState.current.raf);
        liquidState.current.raf = 0;
      }
    };
  }, [syncToActive]);

  const maxHeight = useMemo(
    () => Math.max(dockHeight, magnification + magnification / 2 + 4),
    [magnification, dockHeight]
  );
  const heightRow = useTransform(isHovered, [0, 1], [panelHeight, maxHeight]);
  const height = useSpring(heightRow, spring);

  const outerStyle = prefersReducedMotion
    ? { height: panelHeight, scrollbarWidth: 'none' }
    : { height, scrollbarWidth: 'none' };

  return (
    <motion.div style={outerStyle} className="dock-outer">
      <motion.div
        ref={panelRef}
        onMouseMove={({ pageX }) => {
          if (!prefersReducedMotion) {
            isHovered.set(1);
            mouseX.set(pageX);
          }
        }}
        onMouseLeave={() => {
          isHovered.set(0);
          mouseX.set(Infinity);
          syncToActive(false);
        }}
        className={`dock-panel ${className}`}
        style={{ height: panelHeight }}
        role="toolbar"
        aria-label="站点导航工具栏"
      >
        {/* 液态过渡胶囊：在图标底层随悬停/激活项平滑滑移并产生速度拉伸形变 */}
        <span ref={liquidRef} className="dock-liquid" aria-hidden="true">
          <span className="dock-liquid__sheen" />
          <span className="dock-liquid__bar" />
        </span>

        {items.map((item, index) => (
          <DockItem
            key={index}
            href={item.href}
            onClick={item.onClick}
            className={item.className}
            mouseX={mouseX}
            spring={spring}
            distance={distance}
            magnification={magnification}
            baseItemSize={baseItemSize}
            label={item.label}
            active={item.active}
            hasPopup={item.hasPopup}
            expanded={item.expanded}
            prefersReducedMotion={prefersReducedMotion}
            onLiquidTarget={el => moveLiquidToElement(el, false, true)}
            registerRef={node => {
              itemRefs.current[index] = node;
            }}
          >
            <DockIcon>{item.icon}</DockIcon>
            <DockLabel>{item.label}</DockLabel>
          </DockItem>
        ))}
      </motion.div>
    </motion.div>
  );
}

export { DockLabel, DockIcon };
