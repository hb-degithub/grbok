import React, { useCallback, useId, useMemo, useState } from 'react';
import DualModeGeoMap, { type DualModeWorldDatum } from './DualModeGeoMap';
import { ALPHA2_TO_NUMERIC, ALPHA2_TO_ZH_NAME } from '../../lib/geoConstants';
import {
  GEO_LEVEL_WEIGHTS,
  geoLevelLabel,
  mergeGeoCountryLevels,
  type GeoLevel,
} from '../../lib/services/statsService';

/**
 * 全球足迹观测站（设计 §4.2 / 计划 Task 7）。
 *
 * 桌面为横向主舞台：地图约 2/3、国家 / 地区排行约 1/3；窄屏依次堆叠，
 * 地图高度用 `clamp(280px, 60vw, 520px)` 自适应，避免固定 480px 挤压视口。
 *
 * 诚实性（公开数据只有 { key, level }）：
 * - 地图与排行共享同一个 selectedCountry：点击排行、点击地图、键盘操作都联动；
 * - 地图只绘制能映射到 world-zh.json numeric 的国家，其余仍完整计入排行，
 *   绝不为了「看起来完整」编造地图区域；
 * - 排行与 tooltip 只出现「热度：低 / 中 / 高」，不出现任何国家级精确数字；
 * - `smallCountryCount` 只提示「存在样本过小的国家 / 地区」，不显示个数；
 * - HK / TW / MO 合并进 CN 并取最高档（接口、排行、地图同一规则）；
 * - ready / empty / unavailable / error 是四条不同文案，区块始终保留，
 *   错误重试只回调 onRetry，绝不整页 reload。
 */

/** 公开 DTO 的两种真实形状：`{ key, level }`（分析接口）与 `{ country, level }`（旧统计接口）。 */
export interface GeoObservatoryCountry {
  key?: string;
  country?: string;
  level?: string;
}

export type GeoObservatoryStatus = 'ready' | 'empty' | 'unavailable' | 'error';

export interface GeoObservatoryProps {
  countries?: ReadonlyArray<GeoObservatoryCountry> | null;
  /** 服务端因样本过小而省略的国家 / 地区数量；只用于提示存在，不展示数字。 */
  /** 是否存在样本过小的国家/地区（公开接口布尔字段，防跨窗口差分）。 */
  hasSmallCountries?: boolean;
  /** 兼容旧调用与管理端视角：>0 时提示存在小样本国家，不展示精确个数。 */
  smallCountryCount?: number;
  status?: GeoObservatoryStatus | string;
  /** 管理员可从选中地区进入详情；公开视图没有入口。 */
  canDrilldown?: boolean;
  onDrilldown?: (countryKey: string) => void;
  onRetry?: () => void;
}

interface GeoEntry {
  key: string;
  level: GeoLevel;
  /** 等级映射权重 1/2/3，只用于色阶与条形宽度，不是浏览量。 */
  weight: number;
  name: string;
}

/**
 * 排行条目：先交给 statsService 的共享归一化函数合并 HK/TW/MO 并取最高档，
 * 再补上展示名与视觉权重，最后按「档位降序 + 国家代码升序」排序。
 *
 * 等级之间没有精确热度可比，固定用代码顺序保证确定性，也不泄漏数量信息。
 * 无中文名（接口返回了 geoConstants 未收录的国家）时退回国家代码，仍然可展示。
 */
function normalizeCountries(
  countries: ReadonlyArray<GeoObservatoryCountry> | null | undefined,
): GeoEntry[] {
  return mergeGeoCountryLevels(countries)
    .map(({ key, level }) => ({
      key,
      level,
      weight: GEO_LEVEL_WEIGHTS[level],
      name: ALPHA2_TO_ZH_NAME[key] || key,
    }))
    .sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const GEO_STATUS_VALUES = new Set<GeoObservatoryStatus>(['ready', 'empty', 'unavailable', 'error']);

/**
 * 状态只允许暴露出合法枚举：未知字符串落回 `ready`（按数据渲染），
 * 这样 `data-status` 永远不会透出后端的临时状态名。
 */
function resolveStatus(status: GeoObservatoryStatus | string | undefined): GeoObservatoryStatus {
  return status && GEO_STATUS_VALUES.has(status as GeoObservatoryStatus)
    ? (status as GeoObservatoryStatus)
    : 'ready';
}

const STATUS_COPY: Record<Exclude<GeoObservatoryStatus, 'ready'>, { title: string; body: string }> = {
  unavailable: {
    title: '地理数据未配置',
    body: '服务端尚未启用 GeoIP 或地理采集被关闭，因此没有国家 / 地区可展示。',
  },
  empty: {
    title: '当前范围无地理数据',
    body: '所选时间范围内没有任何国家 / 地区访问记录。',
  },
  error: {
    title: '地理数据加载失败',
    body: '请求没有成功，可重试；已保留本区块，不影响页面其他部分。',
  },
};

function statusBox(title: string, body: string, action?: React.ReactNode, isAlert = false) {
  return (
    <div
      role={isAlert ? 'alert' : 'status'}
      className="rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-canvas)] px-4 py-10 text-center"
    >
      <p className="m-0 text-sm font-medium text-[var(--sf-ink)]">{title}</p>
      <p className="mx-auto mt-2 max-w-md text-xs leading-relaxed text-[var(--sf-ink-2)]">{body}</p>
      {action ? <div className="mt-4 flex justify-center">{action}</div> : null}
    </div>
  );
}

const controlClass =
  'inline-flex min-h-9 items-center justify-center rounded-[3px] border border-[var(--sf-line-control)] px-3 py-1.5 font-mono text-xs text-[var(--sf-ink-2)] transition-colors hover:border-[var(--sf-accent)] hover:text-[var(--sf-accent-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]';

export default function GeoObservatory({
  countries,
  hasSmallCountries,
  smallCountryCount = 0,
  status = 'ready',
  canDrilldown = false,
  onDrilldown,
  onRetry,
}: GeoObservatoryProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const entries = useMemo(() => normalizeCountries(countries), [countries]);

  // 只有能映射到世界地图 numeric 的国家才绘制区域；其余仍出现在排行里。
  const worldData = useMemo<Record<string, DualModeWorldDatum>>(() => {
    const result: Record<string, DualModeWorldDatum> = {};
    for (const entry of entries) {
      const numeric = ALPHA2_TO_NUMERIC[entry.key];
      if (!numeric) continue;
      result[numeric] = { level: entry.level, weight: entry.weight, name: entry.name, country: entry.key };
    }
    return result;
  }, [entries]);

  const selectedEntry = useMemo(
    () => (selected ? entries.find((entry) => entry.key === selected) ?? null : null),
    [entries, selected],
  );
  const selectedKey = selectedEntry?.key ?? null;
  const unmappedCount = entries.length - Object.keys(worldData).length;
  const hasCountries = entries.length > 0;
  // 只暴露合法枚举；未知状态按 ready 处理（国家数只在 ready 且确有数据时出现）。
  const resolvedStatus = resolveStatus(status);
  const showCount = resolvedStatus === 'ready' && hasCountries;

  const handleSelect = useCallback((countryKey: string | null) => {
    setSelected(countryKey);
  }, []);

  // 同一页面可能出现多个观测站（例如对比视图），heading id 必须实例唯一。
  const headingId = useId();

  let body: React.ReactNode;
  if (resolvedStatus === 'error') {
    body = statusBox(
      STATUS_COPY.error.title,
      STATUS_COPY.error.body,
      onRetry ? (
        <button type="button" onClick={onRetry} className={controlClass}>
          重试地理数据
        </button>
      ) : null,
      true,
    );
  } else if (resolvedStatus === 'unavailable') {
    body = statusBox(STATUS_COPY.unavailable.title, STATUS_COPY.unavailable.body);
  } else if (resolvedStatus === 'empty') {
    body = statusBox(STATUS_COPY.empty.title, STATUS_COPY.empty.body);
  } else if (!hasCountries) {
    // 接口成功但列表为空：与「范围内无数据」「未配置」是不同事实。
    body = statusBox(
      '没有可展示的国家 / 地区',
      '数据源返回了空列表；这里不以 0 或占位国家填充。',
    );
  } else {
    body = (
      <div className="grid min-w-0 gap-5 lg:grid-cols-[minmax(0,1.75fr)_minmax(220px,1fr)] xl:grid-cols-[minmax(0,2fr)_minmax(240px,1fr)]">
        {/* 地图：只绘制能映射到世界地图 numeric 的国家 / 地区 */}
        <div className="min-w-0">
          <DualModeGeoMap
            worldData={worldData}
            selectedCountry={selectedKey}
            onSelect={handleSelect}
          />
          {unmappedCount > 0 ? (
            <p className="mt-3 text-xs leading-relaxed text-[var(--sf-ink-3)]">
              地图仅绘制可定位区域，其余国家 / 地区仍计入排行。
            </p>
          ) : null}
          {(hasSmallCountries ?? smallCountryCount > 0) ? (
            <p data-testid="geo-small-note" className="mt-1 text-xs leading-relaxed text-[var(--sf-ink-3)]">
              另有样本过小的国家 / 地区未在此展示，不公开任何计数。
            </p>
          ) : null}
        </div>

        {/* 排行：完整列表，不依赖地图 numeric 映射 */}
        <div className="min-w-0 lg:border-l lg:border-[var(--sf-line-soft)] lg:pl-5">
          <div className="mb-2 flex items-baseline justify-between gap-2">
            <h4 className="m-0 text-xs font-semibold text-[var(--sf-ink-2)]">热度排行</h4>
            <span className="font-mono text-xs tracking-wider text-[var(--sf-ink-3)]">全部</span>
          </div>
          <p className="mb-3 text-xs leading-relaxed text-[var(--sf-ink-3)]">
            仅展示热度等级，不含精确访问量。
          </p>
          <div
            data-testid="geo-ranking"
            className="max-h-[clamp(260px,42vw,400px)] overflow-auto pr-1"
          >
            <ol className="m-0 list-none p-0">
              {entries.map((entry, index) => {
                const active = entry.key === selectedKey;
                return (
                  <li key={entry.key} className="flex items-stretch gap-2 py-0.5">
                    <span
                      aria-hidden="true"
                      className="w-5 shrink-0 pt-2 text-right font-mono text-xs text-[var(--sf-ink-3)] tabular-nums"
                    >
                      {index + 1}
                    </span>
                    <button
                      type="button"
                      data-country={entry.key}
                      aria-pressed={active}
                      onClick={() => handleSelect(entry.key)}
                      className={`flex min-w-0 flex-1 flex-col gap-1.5 rounded-[2px] px-1 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)] ${
                        active
                          ? 'bg-[var(--sf-canvas)] outline outline-1 outline-[var(--sf-accent)]'
                          : 'hover:bg-[var(--sf-canvas)]'
                      }`}
                    >
                      <span className="flex min-w-0 items-center justify-between gap-2">
                        <span className="truncate text-sm font-medium text-[var(--sf-ink)]">{entry.name}</span>
                        <span className="shrink-0 rounded-[2px] border border-[var(--sf-line-soft)] px-1.5 py-0.5 font-mono text-xs text-[var(--sf-ink-2)]">
                          热度：{geoLevelLabel(entry.level)}
                        </span>
                      </span>
                      <span aria-hidden="true" className="block h-1 overflow-hidden bg-[var(--sf-line-soft)]">
                        <span
                          className="block h-full bg-[var(--sf-accent)]"
                          style={{ width: `${(entry.weight / GEO_LEVEL_WEIGHTS.high) * 100}%` }}
                        />
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </div>

          {/* 选中详情：与地图共享 selectedCountry */}
          <div
            data-testid="geo-detail"
            data-country={selectedKey ?? 'none'}
            aria-live="polite"
            className="mt-4 min-w-0 break-words rounded-[3px] border border-[var(--sf-line-soft)] bg-[var(--sf-canvas)] px-3 py-2.5 text-xs text-[var(--sf-ink-2)]"
          >
            {selectedEntry ? (
              <div className="space-y-1.5">
                <p className="m-0 flex flex-wrap items-baseline gap-1">
                  <span>已选中：</span>
                  <b className="font-medium text-[var(--sf-ink)]">{selectedEntry.name}</b>
                </p>
                <p className="m-0">热度：{geoLevelLabel(selectedEntry.level)}</p>
                <p className="m-0 text-xs leading-relaxed text-[var(--sf-ink-3)]">
                  公开视图只显示热度等级，不含精确访问量。
                </p>
                <div className="flex flex-wrap gap-2 pt-1">
                  {canDrilldown && onDrilldown ? (
                    <button
                      type="button"
                      onClick={() => onDrilldown(selectedEntry.key)}
                      className={controlClass}
                    >
                      查看明细
                    </button>
                  ) : null}
                  <button type="button" onClick={() => setSelected(null)} className={controlClass}>
                    清除选中
                  </button>
                </div>
              </div>
            ) : (
              <p className="m-0">在地图或排行中选择国家 / 地区，查看对应热度。</p>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <section
      role="region"
      aria-label="全球足迹"
      aria-labelledby={headingId}
      data-selected={selectedKey ?? 'none'}
      data-status={resolvedStatus}
      className="min-w-0 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] p-4 sm:p-6"
    >
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 id={headingId} className="m-0 text-base font-semibold tracking-tight text-[var(--sf-ink)]">
            全球足迹
          </h3>
          <p className="mt-1.5 text-xs text-[var(--sf-ink-2)]">每一次到访，都在这里留下坐标。</p>
        </div>
        {showCount ? (
          <span className="text-xs text-[var(--sf-ink-3)]">
            <b className="mr-1 font-mono text-base font-medium text-[var(--sf-accent)] tabular-nums">
              {entries.length}
            </b>
            个国家 / 地区
          </span>
        ) : null}
      </div>
      {body}
    </section>
  );
}
