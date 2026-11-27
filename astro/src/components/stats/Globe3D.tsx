import React, { useState, useEffect, useRef, useCallback, useId, memo } from 'react';
import { Globe3DEngine, type GlobeHoverData } from '../../lib/globe-3d';
import { geoLevelLabel, type GeoMapDatum } from '../../lib/services/statsService';
import styles from './Globe3D.module.css';

interface Globe3DProps {
  /** 公开热度数据：weight 是等级权重（1/2/3），不是浏览量 */
  worldData: Record<string, GeoMapDatum>;
  /** WebGL / 初始化失败：调用方负责切回 2D，本组件不再整页刷新。 */
  onFallback?: () => void;
  /** 引擎真正初始化成功：调用方据此清除"已回退到 2D"的提示。 */
  onReady?: () => void;
}
interface TooltipState { data: GlobeHoverData; x: number; y: number }

function Globe3D({ worldData, onFallback, onReady }: Globe3DProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<Globe3DEngine | null>(null);
  const fallbackRef = useRef(onFallback);
  fallbackRef.current = onFallback;
  const readyRef = useRef(onReady);
  readyRef.current = onReady;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const instructionsId = useId();
  const handleHover = useCallback((data: GlobeHoverData | null, x: number, y: number) => {
    setTooltip(data ? { data, x, y } : null);
  }, []);

  useEffect(() => {
    if (!containerRef.current) return;
    let cancelled = false;
    const handleError = () => {
      if (cancelled) return;
      if (fallbackRef.current) fallbackRef.current();
      else { setError(true); setLoading(false); }
    };
    const engine = new Globe3DEngine({
      container: containerRef.current, worldData,
      onHover: handleHover,
      onRotationChange: value => { if (!cancelled) setRotating(value); },
      onError: handleError,
    });
    engineRef.current = engine;
    engine.init().then(() => {
      if (cancelled) return;
      setLoading(false);
      // 只有真正初始化成功才算"3D 可用"，清掉上一轮回退提示。
      readyRef.current?.();
    }).catch(() => {
      if (!cancelled) { engine.destroy(); handleError(); }
    });
    return () => {
      cancelled = true;
      engine.destroy();
      engineRef.current = null;
    };
    // Engine creation is mount-only; current data is synchronized below after init.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleHover]);

  useEffect(() => {
    if (!loading && !error) engineRef.current?.updateData(worldData);
  }, [worldData, loading, error]);

  const hasHeat = Object.values(worldData).some(item => item.weight > 0);
  // 未知等级（后端新增档位 / 脏数据）统一走 geoLevelLabel → 「未知」，不输出 undefined。
  const hoverLevel = tooltip && tooltip.data.level !== null ? geoLevelLabel(tooltip.data.level) : null;
  return (
    <div className={styles.globe}>
      <div className={styles.stage}>
        <div className={styles.caption} aria-hidden="true">
          <span>世界 · 访客足迹</span>
          <span className={styles.status}><i />{rotating ? '缓慢自转' : '自由探索'}</span>
        </div>
        <div
          ref={containerRef}
          className={styles.canvas}
          role="img"
          tabIndex={0}
          aria-label="国际访客 3D 地球"
          aria-describedby={instructionsId}
          aria-busy={loading}
        />
        <span id={instructionsId} className="sr-only">拖拽旋转或使用方向键，Home 键复位。悬停或轻触地表查看数据。使用下方按钮控制自转。</span>
        {loading && !error && (
          <div className={styles.overlay} role="status" aria-label="3D 地球加载中">
            <span className={styles.loader} /><span>正在绘制访客足迹…</span>
          </div>
        )}
        {error && (
          <div className={styles.overlay} role="alert">
            <span>地球暂时无法显示</span>
            <button type="button" className={styles.control} onClick={() => window.location.reload()}>重新加载</button>
          </div>
        )}
        {tooltip && !loading && (
          <div
            role="tooltip"
            className={styles.tooltip}
            style={{
              left: 'clamp(86px, ' + (tooltip.x + 1) * 50 + '%, calc(100% - 86px))',
              top: 'clamp(98px, ' + (-tooltip.y + 1) * 50 + '%, calc(100% - 12px))',
            }}
          >
            <strong>{tooltip.data.name}</strong>
            {hoverLevel === null
              ? <span>暂无热度数据</span>
              : <span>热度：<b>{hoverLevel}</b></span>}
          </div>
        )}
        {!hasHeat && !loading && !error && <div className={styles.empty}>暂无热度数据</div>}
      </div>
      <div className={styles.toolbar}>
        <span className={styles.hint}>拖拽探索<span> · 悬停查看</span></span>
        <div className={styles.controls}>
          <button type="button" className={styles.control} disabled={loading || error} aria-label={rotating ? '暂停自转' : '开始自转'} onClick={() => engineRef.current?.setAutoRotate(!rotating)}>
            <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
              {rotating ? <path d="M7 5v10M13 5v10" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /> : <path d="m7 4 9 6-9 6V4Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />}
            </svg>{rotating ? '暂停' : '自转'}
          </button>
          <button type="button" className={styles.control} disabled={loading || error} onClick={() => engineRef.current?.resetView()} aria-label="复位地球视角">
            <svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4 8a6 6 0 1 1 0 5M4 3v5h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>复位
          </button>
        </div>
      </div>
      <div className={styles.legend} aria-label="热度等级图例，低到高">
        {/* 与 2D 的 visualMap 一致：只有低 / 中 / 高三档。 */}
        <span>热度</span><span className={styles.scale}><i /><i /><i /></span>
        <span>低 → 高</span><span className={styles.legendEnd}>{hasHeat ? '热度等级' : '暂无数据'}</span>
      </div>
    </div>
  );
}
export default memo(Globe3D);
