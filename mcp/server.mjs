#!/usr/bin/env node
// Minimal MCP stdio server for the WorkBuddy Kimi Code plugin.

import readline from 'node:readline';
import {
  KNOWN_MODELS,
  RECOMMENDED_MODEL_IDS,
  ensureRelay,
  getCredits,
  getModels,
  getStatus,
  installKimiConfig,
  listAccounts,
  logLine,
  readConfig,
  relayHealth,
  removeKimiConfig,
  selectAccount,
  stopRelay,
} from '../lib/workbuddy.mjs';

const PLUGIN_VERSION = '1.0.0';
const SERVER_NAME = 'workbuddy-kimi-plugin';

const TOOLS = [
  {
    name: 'workbuddy_status',
    description: '检测 WorkBuddy 桌面端登录状态、可用账号、当前所选账号、剩余积分、本地转发服务与 Kimi Code 配置状态。接入流程的第一步必须调用此工具。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'workbuddy_list_accounts',
    description: '列出检测到的 WorkBuddy 账号（包含当前桌面端登录账号与已保存凭据的账号），标记当前所选账号，并返回是否已登录。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'workbuddy_select_account',
    description: '选择要用于 Kimi Code 的 WorkBuddy 账号，并返回该账号当前剩余积分。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: '账号 uid、昵称、手机号或 workbuddy_list_accounts 列表中的序号（从 1 开始）' },
      },
      required: ['account'],
      additionalProperties: false,
    },
  },
  {
    name: 'workbuddy_list_models',
    description: '获取当前（或指定）WorkBuddy 账号可用的模型列表及上下文、输出上限、工具/图片/思考能力。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: '可选：账号 uid、昵称或序号；省略则使用当前所选账号' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'workbuddy_credits',
    description: '查询当前（或指定）WorkBuddy 账号的剩余积分、已用积分、总量与各积分套餐到期时间。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: '可选：账号 uid、昵称或序号；省略则使用当前所选账号' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'workbuddy_install',
    description: '完成 WorkBuddy 接入：选择账号、启动本地转发服务，并把 workbuddy provider 与所选模型写入 Kimi Code 的 config.toml。写入后需在 Kimi Code 中执行 /reload 或新开会话生效。',
    inputSchema: {
      type: 'object',
      properties: {
        models: {
          type: 'array',
          items: { type: 'string' },
          description: '要接入的 WorkBuddy 模型 ID 列表（如 ["kimi-k3.1-pro","kimi-k3.2-flash"]）。省略则安装当前账号可用的推荐模型（最多 6 个）。',
        },
        account: { type: 'string', description: '可选：先选择该账号（uid、昵称或序号）再安装' },
        set_default: { type: 'boolean', description: '可选：是否把第一个所选模型设为 Kimi Code 的 default_model，默认 false' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'workbuddy_remove',
    description: '从 Kimi Code 的 config.toml 中移除 workbuddy provider 与 workbuddy/* 模型配置；可选同时停止本地转发服务。',
    inputSchema: {
      type: 'object',
      properties: {
        stop_relay: { type: 'boolean', description: '是否同时停止本地转发服务，默认 true' },
      },
      additionalProperties: false,
    },
  },
];

function textResult(obj) {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
  return { content: [{ type: 'text', text }] };
}

function errorResult(err) {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

function summarizeAccounts(info) {
  const lines = info.accounts.map((a, i) => {
    const tags = [];
    if (a.selected) tags.push('当前所选');
    if (a.activeInDesktop) tags.push('桌面端当前登录');
    if (!a.hasCredential) tags.push('无可用凭据');
    return `${i + 1}. ${a.label}${tags.length ? ` [${tags.join('，')}]` : ''} — ${a.uid}`
      + (a.expiresAt ? `，凭据有效期至 ${a.expiresAt}` : '');
  });
  return { ...info, summary: lines.join('\n') };
}

async function handleTool(name, args = {}) {
  switch (name) {
    case 'workbuddy_status': {
      const status = await getStatus();
      return textResult(status);
    }
    case 'workbuddy_list_accounts': {
      return textResult(summarizeAccounts(listAccounts()));
    }
    case 'workbuddy_select_account': {
      if (!args.account) throw new Error('缺少 account 参数');
      const selected = selectAccount(args.account);
      let credits = null;
      let creditsError = null;
      if (selected.hasCredential) {
        try { credits = await getCredits(selected.uid); } catch (err) { creditsError = String(err.message || err); }
      }
      return textResult({
        selected,
        credits,
        creditsError: creditsError || undefined,
        accounts: summarizeAccounts(listAccounts()),
        summary: credits ? `${selected.label}：${credits.summary}` : `已选择账号 ${selected.label}`,
      });
    }
    case 'workbuddy_list_models': {
      const result = await getModels(args.account);
      const lines = result.models.map((m, i) => {
        const tags = [];
        if (m.recommended) tags.push('推荐');
        if (m.supportedEfforts) tags.push(`思考档位 ${m.supportedEfforts.join('/')}`);
        else if (m.supportsReasoning) tags.push(`固定思考档位 ${m.defaultEffort}`);
        if (m.supportsImages) tags.push('图片');
        if (m.supportsTools) tags.push('工具');
        return `${i + 1}. ${m.id} — ${m.displayName}，上下文 ${m.context}，输出 ${m.output}${tags.length ? `，${tags.join('，')}` : ''}`;
      });
      return textResult({ ...result, summary: lines.join('\n') });
    }
    case 'workbuddy_credits': {
      const credits = await getCredits(args.account);
      return textResult(credits);
    }
    case 'workbuddy_install': {
      // 1) account selection
      if (args.account) selectAccount(args.account);
      const accountsInfo = listAccounts();
      const selected = accountsInfo.accounts.find(a => a.selected) || accountsInfo.accounts[0];
      if (!selected || !selected.hasCredential) {
        throw new Error('未检测到可用的 WorkBuddy 登录凭据。请先打开 WorkBuddy 桌面端登录，然后重试。');
      }

      // 2) model catalog + selection
      const catalog = await getModels(selected.uid);
      const byId = new Map(catalog.models.map(m => [m.id, m]));
      let requested;
      if (Array.isArray(args.models) && args.models.length) {
        requested = args.models;
      } else {
        requested = RECOMMENDED_MODEL_IDS.filter(id => byId.has(id));
        if (requested.length === 0) requested = catalog.models.slice(0, 6).map(m => m.id);
      }
      requested = requested.map(m => String(m).trim().replace(/^workbuddy\//, '')).filter(Boolean);
      const uniqueIds = [...new Set(requested)];
      const missing = uniqueIds.filter(id => !byId.has(id) && !KNOWN_MODELS[id]);
      if (missing.length) {
        throw new Error(`以下模型不在当前 WorkBuddy 账号的模型列表中：${missing.join(', ')}。可用模型：${[...byId.keys()].join(', ')}`);
      }
      const selectedModels = uniqueIds.map(id => byId.get(id) || {
        id, name: KNOWN_MODELS[id].name, displayName: KNOWN_MODELS[id].name,
        context: KNOWN_MODELS[id].context, output: KNOWN_MODELS[id].output,
        supportsTools: true, supportsImages: true, supportsReasoning: true,
        supportedEfforts: KNOWN_MODELS[id].supportedEfforts,
        defaultEffort: KNOWN_MODELS[id].defaultEffort,
      });

      // 3) relay + Kimi config
      const relay = await ensureRelay();
      const config = readConfig();
      const installed = installKimiConfig({ models: selectedModels, setDefault: args.set_default === true });

      // 4) credits (non-fatal)
      let credits = null;
      let creditsError = null;
      try { credits = await getCredits(selected.uid); } catch (err) { creditsError = String(err.message || err); }

      const modelAliases = selectedModels.map(m => `workbuddy/${m.id}`);
      return textResult({
        ok: true,
        installed: {
          ...installed,
          providerBaseUrl: `http://127.0.0.1:${relay.port}/v1`,
          models: selectedModels.map(m => ({
            id: m.id,
            alias: `workbuddy/${m.id}`,
            displayName: `${m.displayName || m.name || m.id} (WorkBuddy)`,
            context: m.context,
            output: m.output,
            supportedEfforts: m.supportedEfforts || null,
            defaultEffort: m.supportedEfforts ? m.defaultEffort : null,
          })),
        },
        relay: { running: relay.running, started: relay.started, port: relay.port, url: relay.url },
        account: { uid: selected.uid, label: selected.label },
        credits,
        creditsError: creditsError || undefined,
        nextStep: '配置已写入。请在 Kimi Code 中执行 /reload（或新开会话），然后在模型选择器中选择 workbuddy/<模型>。',
        summary: `已接入账号「${selected.label}」的 ${modelAliases.length} 个 WorkBuddy 模型：${modelAliases.join('、')}；转发服务运行于 127.0.0.1:${relay.port}。`
          + (credits ? ` ${credits.summary}` : '')
          + ' 执行 /reload 或新开会话后生效。',
      });
    }
    case 'workbuddy_remove': {
      const removed = removeKimiConfig();
      if (args.stop_relay !== false) await stopRelay();
      return textResult({
        ok: true,
        ...removed,
        stoppedRelay: args.stop_relay !== false,
        message: '已从 config.toml 移除 workbuddy provider 与 workbuddy/* 模型配置。执行 /reload 或新开会话后生效。',
      });
    }
    default:
      throw new Error(`未知工具: ${name}`);
  }
}

async function handleMessage(msg) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;
  if (method === 'initialize') {
    const protocolVersion = params?.protocolVersion || '2025-06-18';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: PLUGIN_VERSION },
        instructions: 'WorkBuddy integration for Kimi Code. Call workbuddy_status first to check WorkBuddy login state, then workbuddy_list_accounts / workbuddy_select_account, workbuddy_list_models, workbuddy_credits, and workbuddy_install. Slash commands: /workbuddy:setup, /workbuddy:status, /workbuddy:credits, /workbuddy:models, /workbuddy:accounts.',
      },
    };
  }
  if (isNotification) return null;
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      const result = await handleTool(name, args);
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      logLine(`[mcp] tool ${name} failed:`, err instanceof Error ? err.stack || err.message : String(err));
      return { jsonrpc: '2.0', id, result: errorResult(err) };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

function send(msg) {
  if (!msg) return;
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    logLine('[mcp] invalid JSON input:', String(err));
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  Promise.resolve(handleMessage(msg))
    .then(send)
    .catch((err) => {
      logLine('[mcp] unhandled message error:', err instanceof Error ? err.stack || err.message : String(err));
      if (msg && msg.id !== undefined && msg.id !== null) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(err.message || err) } });
      }
    });
});
rl.on('close', () => {
  // Keep process exiting cleanly when the host closes stdin.
  process.exit(0);
});
