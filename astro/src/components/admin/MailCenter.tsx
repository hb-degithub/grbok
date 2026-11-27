import { useEffect, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { useMailCenter, type TabKey } from '../../hooks/domains/useMailCenter';
import MailChip from './mail-center/MailChip';
import MailSection from './mail-center/MailSection';
import MailMetric from './mail-center/MailMetric';
import MailSmtpSettingsPanel from './mail-center/MailSmtpSettingsPanel';
import MailTemplatePanel from './mail-center/MailTemplatePanel';
import MailRatePolicyEditor from './mail-center/MailRatePolicyEditor';
import {
  BTN_BASE,
  BTN_MD,
  BTN_PRIMARY,
  FILTER_OFF,
  FILTER_ON,
  NOTE,
  STATUS_TONE,
  TABLE_HEAD,
  TABLE_ROW,
  TD,
  TH,
  cx,
} from './mail-center/mailStyles';

/* ===========================
   设计语言（后台内部页）
   - 只用 --sf-* 令牌：surface/canvas + 四档细线 + 三档墨色 + 单一强调色；
   - 圆角统一 3px（徽标 2px），表格/列表靠 1px 细线分隔；
   - 状态色只用于语义：成功 emerald、警告 amber、失败/危险 --sf-danger、进行中 accent。
   =========================== */

const Chip = MailChip;
const Section = MailSection;
const Metric = MailMetric;
const SmtpSettingsPanel = MailSmtpSettingsPanel;
const TemplatePanel = MailTemplatePanel;

function Datum({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="font-mono text-caption tracking-[0.12em] text-[var(--sf-ink-3)]">{label}</dt>
      <dd className="mt-0.5 break-words text-label font-medium text-[var(--sf-ink)] [overflow-wrap:anywhere]">
        {value}
      </dd>
    </div>
  );
}

function EmptyNote({ text }: { text: string }) {
  return (
    <div className="flex flex-col items-center gap-1.5 rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)] px-3 py-8 text-center">
      <p className="font-mono text-caption uppercase tracking-[0.2em] text-[var(--sf-ink-3)]">EMPTY / 0</p>
      <p className="text-label text-[var(--sf-ink-2)]">{text}</p>
    </div>
  );
}

export default function MailCenter() {
  const {
    tab, setTab, overview, queueItems, queueStatus, setQueueStatus,
    logItems, logResult, setLogResult, verifyData, templateItems,
    ruleData, suppressItems, loading, error, status,
    runVerify, loadTabData, loadTemplates,
  } = useMailCenter();

  useEffect(() => { loadTabData(tab); }, [tab, loadTabData]);

  const tabs: { key: TabKey; label: string }[] = [
    { key: 'overview', label: '概览' },
    { key: 'queue', label: '队列' },
    { key: 'logs', label: '日志' },
    { key: 'templates', label: '模板' },
    { key: 'rules', label: '规则' },
    { key: 'suppress', label: '抑制' },
    { key: 'smtp', label: 'SMTP 配置' },
    { key: 'verify', label: '连接验证' },
  ];

  const fmtDate = (s: string) => {
    if (!s) return '-';
    try { return new Date(s.replace(' ', 'T')).toLocaleString('zh-CN'); } catch { return s; }
  };

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="min-w-0 space-y-4">
      {/* 页头：等宽短标签 + 标题 + 一句话说明 */}
      <header className="min-w-0">
        <p className="flex items-center gap-2 font-mono text-caption uppercase tracking-[0.22em] text-[var(--sf-ink-3)]">
          <span className="h-1 w-1 bg-[var(--sf-accent)]" aria-hidden="true" />
          Mail / Center
        </p>
        <h1 className="mt-1.5 text-xl font-bold leading-none tracking-tight text-[var(--sf-ink)]">邮件中心</h1>
        <p className="mt-1.5 text-label text-[var(--sf-ink-2)]">运营闭环的邮件治理面板</p>
      </header>

      {/* 分区索引：序号 + 标签，选中项只改底色与强调点 */}
      <div className="overflow-x-auto">
        <div
          className="flex min-w-max items-stretch overflow-hidden rounded-[3px] border border-[var(--sf-line)] bg-[var(--sf-surface)]"
          role="group"
          aria-label="邮件中心分区"
        >
          {tabs.map((t, i) => {
            const active = tab === t.key;
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => setTab(t.key)}
                aria-current={active ? 'page' : undefined}
                className={cx(
                  'flex min-h-10 items-center gap-2 border-r border-[var(--sf-line)] px-3 text-label font-medium transition-colors last:border-r-0 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--sf-accent)]',
                  active
                    ? 'bg-[var(--sf-line-soft)] text-[var(--sf-ink)]'
                    : 'text-[var(--sf-ink-2)] hover:bg-[var(--sf-canvas)] hover:text-[var(--sf-ink)]'
                )}
              >
                <span className="font-mono text-caption tracking-[0.12em] text-[var(--sf-ink-3)]">{String(i + 1).padStart(2, '0')}</span>
                <span className="whitespace-nowrap">{t.label}</span>
                {active && <span className="h-1 w-1 bg-[var(--sf-accent)]" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      </div>

      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-[3px] border border-[var(--sf-danger)] bg-[var(--sf-surface)] px-3 py-2">
          <span className="mt-0.5 shrink-0 font-mono text-caption tracking-[0.16em] text-[var(--sf-danger)]">ERR</span>
          <p className="min-w-0 flex-1 break-words text-label text-[var(--sf-danger)] [overflow-wrap:anywhere]">{error}</p>
        </div>
      )}
      {status && (
        <div className="flex items-start gap-2 rounded-[3px] border border-[var(--sf-line-strong)] bg-[var(--sf-surface)] px-3 py-2">
          <span className="mt-0.5 shrink-0 font-mono text-caption tracking-[0.16em] text-[var(--sf-ink-3)]">STATUS</span>
          <p className="min-w-0 flex-1 break-words text-label text-[var(--sf-ink-2)] [overflow-wrap:anywhere]">{status}</p>
        </div>
      )}
      {loading && (
        <p className="flex items-center gap-2 font-mono text-caption tracking-[0.18em] text-[var(--sf-ink-3)]">
          <span className="h-1 w-1 animate-pulse bg-[var(--sf-accent)]" aria-hidden="true" />
          加载中…
        </p>
      )}

      {tab === 'overview' && overview && !loading && (
        <div className="space-y-3">
          <Section
            index="01"
            title="网关状态"
            hint={overview.gateway?.configured ? 'CONFIGURED' : 'UNCONFIGURED'}
          >
            {overview.gateway?.configured ? (
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-label sm:grid-cols-3">
                <Datum label="服务商" value={overview.gateway.providerLabel || '-'} />
                <Datum label="端口" value={overview.gateway.port || '-'} />
                <Datum label="发件域" value={overview.gateway.fromDomain || '-'} />
                <Datum label="TLS" value={overview.gateway.tlsMode || '-'} />
                <Datum
                  label="上次验证"
                  value={overview.gateway.lastVerify ? fmtDate(overview.gateway.lastVerify) : '从未'}
                />
              </dl>
            ) : (
              <p className="break-words text-label text-[var(--sf-danger)] [overflow-wrap:anywhere]">
                {overview.gateway?.error || 'SMTP 网关未配置或不可用'}
              </p>
            )}
          </Section>

          <Section index="02" title="投递指标">
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
              <Metric label="24h 发送" value={overview.summary.sent_24h} tone="success" />
              <Metric label="24h 失败" value={overview.summary.failed_24h} tone="danger" />
              <Metric label="成功率" value={`${overview.summary.success_rate}%`} tone="accent" />
            </div>
            <div className="mt-2.5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <Metric label="等待中" value={overview.summary.pending} tone="neutral" />
              <Metric label="处理中" value={overview.summary.processing} tone="accent" />
              <Metric label="重试中" value={overview.summary.retry} tone="warning" />
              <Metric label="最终失败" value={overview.summary.failed_outbox} tone="danger" />
            </div>
          </Section>
        </div>
      )}

      {tab === 'queue' && !loading && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="队列状态筛选">
            {['', 'pending', 'processing', 'retry', 'sent', 'failed', 'cancelled'].map((s) => (
              <button
                key={s || 'all'}
                type="button"
                onClick={() => setQueueStatus(s)}
                aria-pressed={queueStatus === s}
                className={cx(
                  'min-h-8 rounded-[3px] border px-2.5 font-mono text-caption tracking-[0.06em] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]',
                  queueStatus === s ? FILTER_ON : FILTER_OFF
                )}
              >
                {s || '全部'}
              </button>
            ))}
          </div>
          {queueItems.length === 0 ? <EmptyNote text="暂无队列记录" /> : (
            <Section index="01" title="队列记录" hint={`${queueItems.length} 条`} bodyClassName="p-0">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[46rem] border-collapse text-label">
                  <caption className="sr-only">邮件发送队列</caption>
                  <thead>
                    <tr className={TABLE_HEAD}>
                      <th scope="col" className={TH}>状态</th>
                      <th scope="col" className={TH}>分类</th>
                      <th scope="col" className={TH}>收件人</th>
                      <th scope="col" className={TH}>尝试</th>
                      <th scope="col" className={TH}>下次重试</th>
                      <th scope="col" className={TH}>错误</th>
                      <th scope="col" className={TH}>创建</th>
                    </tr>
                  </thead>
                  <tbody>
                    {queueItems.map((item) => (
                      <tr key={item.id} className={TABLE_ROW}>
                        <td className={TD}>
                          <Chip tone={STATUS_TONE[item.status] || 'neutral'}>{item.status}</Chip>
                        </td>
                        <td className={cx(TD, 'text-[var(--sf-ink-2)]')}>{item.category}</td>
                        <td className={cx(TD, 'font-mono text-caption text-[var(--sf-ink-2)]')}>{item.recipient_masked || '***'}</td>
                        <td className={cx(TD, 'font-mono text-caption text-[var(--sf-ink-2)]')}>{item.attempt}</td>
                        <td className={cx(TD, 'font-mono text-caption text-[var(--sf-ink-3)]')}>
                          {item.next_attempt_at ? fmtDate(item.next_attempt_at) : '-'}
                        </td>
                        <td className={cx(TD, 'font-mono text-caption')}>
                          {item.last_error_class
                            ? <span className="text-[var(--sf-danger)]">{item.last_error_class}</span>
                            : <span className="text-[var(--sf-ink-3)]">-</span>}
                        </td>
                        <td className={cx(TD, 'font-mono text-caption text-[var(--sf-ink-3)]')}>{fmtDate(item.created)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Section>
          )}
          <p className={NOTE}>收件人已脱敏，不展示完整邮箱、正文或 token。</p>
        </div>
      )}

      {tab === 'logs' && !loading && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="投递日志结果筛选">
            {['', 'sent', 'failed'].map((r) => (
              <button
                key={r || 'all'}
                type="button"
                onClick={() => setLogResult(r)}
                aria-pressed={logResult === r}
                className={cx(
                  'min-h-8 rounded-[3px] border px-2.5 font-mono text-caption tracking-[0.06em] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sf-accent)]',
                  logResult === r ? FILTER_ON : FILTER_OFF
                )}
              >
                {r || '全部'}
              </button>
            ))}
          </div>
          {logItems.length === 0 ? <EmptyNote text="暂无投递日志" /> : (
            <Section index="01" title="投递日志" hint={`${logItems.length} 条`} bodyClassName="p-0">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[46rem] border-collapse text-label">
                  <caption className="sr-only">邮件投递日志</caption>
                  <thead>
                    <tr className={TABLE_HEAD}>
                      <th scope="col" className={TH}>结果</th>
                      <th scope="col" className={TH}>分类</th>
                      <th scope="col" className={TH}>来源</th>
                      <th scope="col" className={TH}>耗时(ms)</th>
                      <th scope="col" className={TH}>尝试</th>
                      <th scope="col" className={TH}>错误分类</th>
                      <th scope="col" className={TH}>时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {logItems.map((item) => (
                      <tr key={item.id} className={TABLE_ROW}>
                        <td className={TD}>
                          <Chip tone={item.result === 'sent' ? 'success' : 'danger'}>{item.result}</Chip>
                        </td>
                        <td className={cx(TD, 'text-[var(--sf-ink-2)]')}>{item.category}</td>
                        <td className={cx(TD, 'text-[var(--sf-ink-2)]')}>{item.source_kind}</td>
                        <td className={cx(TD, 'font-mono text-caption text-[var(--sf-ink-2)]')}>{item.duration_ms}</td>
                        <td className={cx(TD, 'font-mono text-caption text-[var(--sf-ink-2)]')}>{item.attempt}</td>
                        <td className={cx(TD, 'font-mono text-caption')}>
                          {item.error_class
                            ? <span className="text-[var(--sf-danger)]">{item.error_class}</span>
                            : <span className="text-[var(--sf-ink-3)]">-</span>}
                        </td>
                        <td className={cx(TD, 'font-mono text-caption text-[var(--sf-ink-3)]')}>{fmtDate(item.created)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Section>
          )}
          <p className={NOTE}>日志只保存最小投递摘要，不包含正文、token、OTP 或 SMTP 原文。</p>
        </div>
      )}

      {tab === 'templates' && !loading && (
        <div className="space-y-3">
          {templateItems.length === 0 ? <EmptyNote text="暂无模板" /> : (
            <div className="space-y-3">
              {templateItems.map((item, i) => (
                <TemplatePanel key={item.id} item={item} ordinal={i + 1} onSaved={loadTemplates} />
              ))}
            </div>
          )}
          <p className={NOTE}>文案中用 {'{{变量名}}'} 引用变量；必需变量的占位符必须保留。测试邮件发送到当前登录管理员的邮箱。</p>
        </div>
      )}

      {tab === 'rules' && !loading && ruleData && (
        <div className="space-y-3">
          <MailRatePolicyEditor />
          <Section index="02" title="限流策略" bodyClassName="p-0">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[32rem] border-collapse text-label">
                <caption className="sr-only">邮件限流策略</caption>
                <thead>
                  <tr className={TABLE_HEAD}>
                    <th scope="col" className={TH}>策略</th>
                    <th scope="col" className={TH}>限额</th>
                    <th scope="col" className={TH}>窗口(秒)</th>
                    <th scope="col" className={TH}>版本</th>
                  </tr>
                </thead>
                <tbody>
                  {ruleData.policies.map((p) => (
                    <tr key={p.key} className={TABLE_ROW}>
                      <td className={cx(TD, 'font-mono text-caption text-[var(--sf-ink-2)]')}>{p.key}</td>
                      <td className={cx(TD, 'font-mono text-caption text-[var(--sf-ink-2)]')}>{p.limit}</td>
                      <td className={cx(TD, 'font-mono text-caption text-[var(--sf-ink-2)]')}>{p.window_seconds}</td>
                      <td className={cx(TD, 'font-mono text-caption text-[var(--sf-ink-3)]')}>{p.version}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>
          <Section index="03" title="系统来源">
            <div>
              {ruleData.system_sources.map((s) => (
                <div
                  key={s.key}
                  className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-[var(--sf-line-soft)] py-1.5 last:border-b-0 last:pb-0"
                >
                  <span className="min-w-0 break-words text-label text-[var(--sf-ink-2)] [overflow-wrap:anywhere]">{s.label}</span>
                  <span className="font-mono text-caption text-[var(--sf-ink-3)]">{s.source}</span>
                </div>
              ))}
            </div>
          </Section>
          <p className={NOTE}>{ruleData.note}</p>
        </div>
      )}

      {tab === 'suppress' && !loading && (
        <div className="space-y-3">
          {suppressItems.length === 0 ? <EmptyNote text="暂无永久抑制记录" /> : (
            <Section index="01" title="永久抑制" hint={`${suppressItems.length} 条`} bodyClassName="p-0">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[32rem] border-collapse text-label">
                  <caption className="sr-only">永久抑制记录</caption>
                  <thead>
                    <tr className={TABLE_HEAD}>
                      <th scope="col" className={TH}>分类</th>
                      <th scope="col" className={TH}>收件人</th>
                      <th scope="col" className={TH}>错误</th>
                      <th scope="col" className={TH}>时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {suppressItems.map((item) => (
                      <tr key={item.id} className={TABLE_ROW}>
                        <td className={cx(TD, 'text-[var(--sf-ink-2)]')}>{item.category}</td>
                        <td className={cx(TD, 'font-mono text-caption text-[var(--sf-ink-2)]')}>{item.recipient_masked}</td>
                        <td className={cx(TD, 'font-mono text-caption text-[var(--sf-danger)]')}>{item.last_error_class}</td>
                        <td className={cx(TD, 'font-mono text-caption text-[var(--sf-ink-3)]')}>{fmtDate(item.created)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Section>
          )}
          <p className={NOTE}>仅展示因永久地址错误而最终失败的记录；解除抑制需重新触发合法业务事件。</p>
        </div>
      )}

      {tab === 'smtp' && <SmtpSettingsPanel />}

      {tab === 'verify' && !loading && (
        <div className="space-y-3">
          <Section index="01" title="SMTP 连接验证">
            <p className="text-label leading-relaxed text-[var(--sf-ink-2)]">验证 admin-auth 网关的 SMTP 连接状态。此操作只检查连接，不发送测试邮件。</p>
            <div className="mt-3">
              <button
                type="button"
                onClick={runVerify}
                disabled={loading}
                className={cx(BTN_BASE, BTN_PRIMARY, BTN_MD)}
              >
                {loading ? '验证中…' : '验证连接'}
              </button>
            </div>
          </Section>
          {verifyData && (
            <Section index="02" title="验证结果" as="h3">
              <div className="mb-3">
                <Chip tone={verifyData.verified ? 'success' : 'danger'}>{verifyData.verified ? '已连接' : '未连接'}</Chip>
              </div>
              {verifyData.gateway && (
                <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-label sm:grid-cols-3">
                  <Datum label="已配置" value={verifyData.gateway.configured ? '是' : '否'} />
                  <Datum label="服务商" value={verifyData.gateway.providerLabel || '-'} />
                  <Datum label="检查时间" value={fmtDate(verifyData.checked_at)} />
                </dl>
              )}
              {verifyData.error && (
                <p className="mt-2 break-words text-label text-[var(--sf-danger)] [overflow-wrap:anywhere]">{verifyData.error}</p>
              )}
            </Section>
          )}
        </div>
      )}
    </motion.div>
  );
}
