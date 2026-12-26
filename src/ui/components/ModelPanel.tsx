import { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { Session } from '../../agent/session.js';
import { reasoningEfforts, type ReasoningEffort } from '../../core/config.js';
import { configuredModels, type CatalogModel } from '../../providers/models.js';
import type { AgentRole } from '../../swarm/types.js';
import type { UiStore } from '../store/store.js';
import { SelectPanel } from './SelectPanel.js';
import { Field } from '../providers/ProviderWizard.js';
import { useTheme } from '../theme.js';
import { resolvePricing } from '../../providers/pricing/index.js';

const roleNames = {
  lead: '统筹分工',
  worker: '执行任务',
  scout: '只读调研',
  critic: '只读评审',
  judge: '只读择优',
} satisfies Record<Exclude<AgentRole, 'queen'>, string>;

const roleHints = {
  lead: '拆解目标，分派子任务并汇总进度',
  worker: '在授权范围内修改文件并执行检查',
  scout: '调查现有实现，查找证据并汇报',
  critic: '检查边界条件，指出风险和遗漏',
  judge: '比较不同实现和测试结果，给出选择依据',
};

export function ModelPanel({
  session,
  store,
  height,
  hive = false,
  onClose,
}: {
  session: Session;
  store: UiStore;
  height: number;
  hive?: boolean;
  onClose?(): void;
}) {
  const theme = useTheme();
  const currentRef = `${session.providerName}:${session.model}`;
  const [models, setModels] = useState<CatalogModel[]>(() => configuredModels(session.config));
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('自动获取供应商模型…已配置模型可立即选择');
  const [revision, setRevision] = useState(0);
  const [role, setRole] = useState<AgentRole | null>(null);
  const [lastRole, setLastRole] = useState<string>();
  const [lastModel, setLastModel] = useState<string>();
  const [feedback, setFeedback] = useState('');
  const route = role ? session.config.swarm.models?.[role] : currentRef;
  const discover = !hive || Boolean(role);
  const [chosen, setChosen] = useState<CatalogModel | null>(null);
  const [manual, setManual] = useState(false);
  const [manualValue, setManualValue] = useState(`${session.providerName}:`);
  const manualRef = useRef(manualValue);
  manualRef.current = manualValue;
  const [error, setError] = useState('');
  const close = onClose ?? (() => store.setMeta({ overlay: null }));
  const backToRoles = () => {
    setChosen(null);
    setLastModel(undefined);
    setRevision(0);
    setRole(null);
  };
  useEffect(() => {
    if (!discover) return;
    const abort = new AbortController();
    setLoading(true);
    setMessage('自动获取供应商模型…已配置模型可立即选择');
    void session
      .listModels({ refresh: revision > 0, signal: abort.signal })
      .then((result) => {
        if (abort.signal.aborted) return;
        setModels(result.models);
        setMessage(
          result.warnings.length
            ? `${result.warnings.join(' · ')}；保留已配置模型，也可手动输入`
            : `已获取 ${result.models.length} 个模型；推理强度需服务端支持`,
        );
      })
      .catch((err) => {
        if (!abort.signal.aborted) setMessage(err instanceof Error ? err.message : '获取失败，可手动输入');
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [session, discover, revision]);
  const saveRole = (ref: string | undefined, effort: ReasoningEffort | null = null) => {
    if (!role) return;
    const currentEffort = session.config.swarm.efforts?.[role];
    if (route !== ref || (currentEffort ?? null) !== effort || (!ref && currentEffort !== undefined)) {
      if (ref) session.setSwarmModel(role, ref, effort);
      else session.clearSwarmModel(role);
      const target = !ref ? 'Queen 自动选择' : ref === 'inherit' ? '跟随主会话' : `${ref} · ${effort ?? '自动'}`;
      const summary = `${role} → ${target}（新成员生效）`;
      setFeedback(summary);
      store.addNotice('main', `Hive ${summary}`, 'success');
    }
    backToRoles();
  };
  const apply = (model: CatalogModel, effort: ReasoningEffort | null) => {
    if (role) {
      saveRole(model.ref, effort);
    } else {
      session.switchModel(model.ref, effort);
      store.setMeta({ contextPercent: session.contextStats().percent });
      store.addNotice('main', `模型 → ${model.ref} · effort ${effort ?? '自动'}`, 'success');
      close();
    }
  };
  useInput(
    (input, key) => {
      if (!manual) return;
      if (key.escape) {
        setManual(false);
        setError('');
        return;
      }
      if (key.ctrl && input === 'c') return close();
      if (key.return) {
        const manualValue = manualRef.current;
        const index = manualValue.indexOf(':');
        const provider = manualValue.slice(0, index),
          id = manualValue.slice(index + 1);
        if (index < 1 || !session.config.providers[provider] || !id || /\s/.test(id)) return setError('填写已配置的 provider:model');
        setChosen({ provider, id, ref: manualValue, meta: session.config.providers[provider]?.models?.[id] ?? {}, source: 'configured' });
        setManual(false);
      }
    },
    { isActive: manual },
  );
  if (manual)
    return (
      <Box flexDirection="column" height={height} overflow="hidden" paddingX={1}>
        {height >= 4 ? (
          <Text bold color={theme.accent} wrap="truncate-end">
            手动添加模型 · provider:model
          </Text>
        ) : null}
        <Field
          label="模型引用"
          showLabel={height >= 3}
          value={manualValue}
          active
          onChange={(value) => {
            manualRef.current = value;
            setManualValue(value);
          }}
        />
        {height >= 2 ? (
          <Text color={error ? theme.danger : theme.muted} wrap="truncate-end">
            {error || 'Enter 选择推理强度 · Esc 返回'}
          </Text>
        ) : null}
      </Box>
    );
  if (hive && !role)
    return (
      <SelectPanel
        key="roles"
        title="Hive · 各角色模型"
        height={height}
        onClose={close}
        searchable
        initialId={lastRole}
        entries={Object.entries(roleNames).map(([name, label]) => {
          const model = session.config.swarm.models?.[name as AgentRole];
          const effort = session.config.swarm.efforts?.[name as AgentRole];
          const selection = model === 'inherit' ? '跟随主会话' : model ? `${model} / ${effort ?? '自动'}` : 'Queen 自动选择';
          return {
            id: name,
            label: `${name} · ${label} → ${selection}`,
            detail:
              model === 'inherit'
                ? `inherit · ${currentRef} · ${session.reasoningEffort ?? '自动'}`
                : roleHints[name as keyof typeof roleHints],
          };
        })}
        message={feedback || 'Queen 使用 /model · 仅影响新成员'}
        onSelect={(entry) => {
          setFeedback('');
          setLastRole(entry.id);
          setRole(entry.id as AgentRole);
        }}
      />
    );
  if (chosen) {
    const profile = session.config.providers[chosen.provider]!;
    const efforts = reasoningEfforts(profile.driver, profile.baseURL, chosen.meta);
    const initial =
      chosen.ref !== route ? chosen.meta.reasoningEffort : role ? session.config.swarm.efforts?.[role] : session.reasoningEffort;
    return (
      <SelectPanel
        key={`effort:${chosen.ref}`}
        title={`推理强度 · ${chosen.ref}`}
        height={height}
        initialId={initial && efforts.includes(initial) ? initial : 'auto'}
        entries={[{ id: 'auto', label: '自动 · 不发送 effort 参数' }, ...efforts.map((effort) => ({ id: effort, label: effort }))]}
        message={efforts.length ? '仅选择供应商和该模型支持的强度' : '该模型未声明推理能力，使用自动'}
        onClose={() => setChosen(null)}
        onSelect={(entry) => apply(chosen, entry.id === 'auto' ? null : (entry.id as ReasoningEffort))}
      />
    );
  }
  const catalog = new Map(models.map((model) => [model.ref, model]));
  for (const model of configuredModels(session.config)) {
    if (!catalog.has(model.ref)) catalog.set(model.ref, model);
  }
  if (!catalog.has(currentRef))
    catalog.set(currentRef, { provider: session.providerName, id: session.model, ref: currentRef, meta: {}, source: 'configured' });
  const unavailable = role && route && route !== 'inherit' && !catalog.has(route);
  const current = (ref: string) => (ref === (route ?? 'auto') ? ' · 当前' : '');
  const entries = [
    ...(unavailable ? [{ id: 'unavailable', label: `当前不可用 · ${route}`, detail: '请检查供应商配置，或选择其他模型' }] : []),
    ...(role
      ? [
          { id: 'auto', label: `由 Queen 自动选择${current('auto')}`, detail: '根据任务选择模型，解除固定设置' },
          {
            id: 'inherit',
            label: `跟随主会话模型与推理强度${current('inherit')}`,
            detail: 'inherit · 主会话切换时自动跟随，不由 Queen 分配',
          },
        ]
      : []),
    { id: 'manual', label: '＋ 手动输入自定义模型' },
    ...[...catalog.values()].map((model) => {
      const resolved = resolvePricing(session.config, { provider: model.provider, model: model.id });
      return {
        id: model.ref,
        label: `${model.ref}${current(model.ref)}${model.meta.name ? ` · ${model.meta.name}` : ''}${model.meta.contextWindow ? ` · ${Math.round(model.meta.contextWindow / 1000)}k` : ''}${resolved ? ` · $${resolved.pricing.input}/$${resolved.pricing.output}${resolved.source === 'reference' ? ' 参考' : ''}` : ''}`,
        detail: `${model.source === 'configured' ? '已配置' : '供应商目录'} · ${model.ref}`,
      };
    }),
  ];
  return (
    <SelectPanel
      key={`models:${role ?? 'main'}`}
      title={role ? `Hive · ${role} 模型` : '模型 · 选择后设置推理强度'}
      height={height}
      entries={entries}
      searchable
      initialId={lastModel ?? (unavailable ? 'unavailable' : route) ?? 'auto'}
      message={`${loading ? '加载中 · ' : ''}${message}`}
      onRefresh={() => setRevision((value) => value + 1)}
      onClose={role ? backToRoles : close}
      onSelect={(entry) => {
        if (entry.id === 'unavailable') throw new Error('请检查供应商配置，或选择其他模型');
        setLastModel(entry.id);
        if (entry.id === 'manual') {
          setManualValue(`${session.providerName}:`);
          setManual(true);
          return;
        }
        if (entry.id === 'auto' && role) return saveRole(undefined);
        if (entry.id === 'inherit' && role) return saveRole('inherit');
        const model = catalog.get(entry.id);
        if (model) setChosen(model);
      }}
    />
  );
}
