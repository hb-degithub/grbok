import { motion, useMotionValue, useSpring, useTransform, AnimatePresence, useReducedMotion } from 'framer-motion';
import { Children, cloneElement, useEffect, useMemo, useRef, useState } from 'react';
import { EASE_OUT_EXPO, SPRING_DOCK } from '../../lib/motion';

import './Dock.css';

function DockItem({ children, className = '', href, onClick, mouseX, spring, distance, magnification, baseItemSize, label, active, hasPopup, expanded, prefersReducedMotion }) {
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
      ref={ref}
      href={href}
      type={href ? undefined : 'button'}
      style={reducedStyle}
      onHoverStart={() => isHovered.set(1)}
      onHoverEnd={() => isHovered.set(0)}
      onFocus={() => isHovered.set(1)}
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
        onMouseMove={({ pageX }) => {
          if (!prefersReducedMotion) {
            isHovered.set(1);
            mouseX.set(pageX);
          }
        }}
        onMouseLeave={() => {
          isHovered.set(0);
          mouseX.set(Infinity);
        }}
        className={`dock-panel ${className}`}
        style={{ height: panelHeight }}
        role="toolbar"
        aria-label="站点导航工具栏"
      >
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
