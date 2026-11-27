import React from 'react';

/**
 * 轻量渲染错误边界：只用于按需加载的图表运行时（Three.js / 动态 chunk）。
 *
 * 为什么需要它：`React.lazy(() => import('./Globe3D'))` 的 import **被拒绝**
 * （离线、chunk 404、CSP 拦截）时抛出的是渲染期异常，Suspense 只负责等待，
 * 不会捕获错误；没有错误边界就会让整棵统计页一起崩掉。这里把失败收敛成
 * `onError` 回调，由调用方切回 2D 地图，页面其余区块（地图、排行）继续存活。
 *
 * 刻意保持最小：不渲染自己的错误 UI（调用方负责回退），不透传异常细节，
 * 并在 `resetKey` 变化时清除错误状态，方便用户重新尝试 3D。
 */
export interface ChartErrorBoundaryProps {
  children: React.ReactNode;
  /** 捕获到渲染 / 懒加载错误时调用；调用方应同步切换到可用的降级视图。 */
  onError?: (error: Error) => void;
  /** 变化时重置错误状态（例如重新挂载 3D 面板）。 */
  resetKey?: unknown;
}

interface ChartErrorBoundaryState {
  error: Error | null;
}

export default class ChartErrorBoundary extends React.Component<
  ChartErrorBoundaryProps,
  ChartErrorBoundaryState
> {
  state: ChartErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ChartErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error) {
    this.props.onError?.(error);
  }

  componentDidUpdate(previous: ChartErrorBoundaryProps) {
    if (previous.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    // 错误由调用方降级；这里返回 null，避免在切换前的最后一帧渲染半成品。
    if (this.state.error) return null;
    return this.props.children;
  }
}
