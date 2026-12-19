/**
 * 本地 OpenAI 兼容 stub：不联网、不花钱，用于验收 03-code tools 引擎的
 * tool loop / SSE / compaction。
 *
 * 用法：
 *   node 04-test/llm-stub.mjs
 *   STUB_PORT=18080 STUB_SCENARIO=todo node 04-test/llm-stub.mjs
 *
 * 场景：todo | subagent | workflow | session_search | multitool | compact
 * 也支持根据请求里 tools 是否含 subagent 自动判断「父/子」。
 */
import http from 'node:http';

const PORT = Number(process.env.STUB_PORT || 18080);
const SCENARIO = String(process.env.STUB_SCENARIO || 'multitool');
const MODEL = 'deepseek-chat';

const now = () => Math.floor(Date.now() / 1000);

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function chunk(delta, finish = null) {
  return {
    id: 'chatcmpl-stub',
    object: 'chat.completion.chunk',
    created: now(),
    model: MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

function usageChunk() {
  return {
    id: 'chatcmpl-stub',
    object: 'chat.completion.chunk',
    created: now(),
    model: MODEL,
    choices: [],
    usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
  };
}

function toolChunks(name, args, id = 'call_stub_1') {
  const json = JSON.stringify(args);
  return [
    chunk({ role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: json.slice(0, Math.ceil(json.length / 2)) } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: json.slice(Math.ceil(json.length / 2)) } }] }),
    chunk({}, 'tool_calls'),
  ];
}

function textChunks(text) {
  const parts = String(text).match(/[\s\S]{1,24}/g) || [''];
  const out = [chunk({ role: 'assistant', content: '' })];
  for (const p of parts) out.push(chunk({ content: p }));
  out.push(chunk({}, 'stop'));
  return out;
}

function jsonResponse(res, content) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion',
      created: now(),
      model: MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 200, completion_tokens: 120, total_tokens: 320 },
    }),
  );
}

function isCompactionPrompt(body) {
  if (body.stream) return false;
  const text = (body.messages || [])
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')))
    .join('\n');
  return /Primary Request and Intent|compacted-summary|压缩|摘要/.test(text) && !/tools/.test(text);
}

function summaryText() {
  return [
    '## Primary Request and Intent',
    '- 用户要求对比 4.13 与 4.14 的方法，并给出可核验结论。',
    '## Key Technical Concepts',
    '- KV cache、attention、推理优化；锚点保留 [p12#3]。',
    '## Files and Code',
    '- 03-code/server/services/chat/pipeline.js:169 postMessageTools。',
    '## Errors and Fixes',
    '- 暂无阻塞错误。',
    '## Pending Jobs',
    '- 继续读 4.14 的 experiment。',
    '## Current Work',
    '- 已完成 4.13 的 method 提取。',
    '## Next Step',
    '- 调用 lit_read 读 4.14。',
    '## Critical Context',
    '- 已确认文献编号 4.13 / 4.14；页码来自 segments 真行。',
  ].join('\n');
}

function plan(body, scenario) {
  const messages = body.messages || [];
  const toolMsgs = messages.filter((m) => m.role === 'tool');
  const toolNames = new Set((body.tools || []).map((t) => t?.function?.name).filter(Boolean));
  const hasSubagentTool = toolNames.has('subagent');
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const userText = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content || '');

  // 子代理：工具集不含 subagent，直接给最终结论（可带一次 lit_search，但为稳定不调）。
  if (!hasSubagentTool && (toolNames.has('lit_read') || toolNames.has('lit_search'))) {
    return { kind: 'text', text: `子代理结论（${scenario}）：4.13 用 KV cache 分块，4.14 用 paged attention；证据锚点保留。` };
  }

  if (scenario === 'todo' || scenario === 'multitool') {
    if (toolMsgs.length === 0) {
      return {
        kind: 'tool',
        name: 'todo_write',
        args: {
          todos: [
            { content: '读 4.13 的 method', status: 'in_progress' },
            { content: '对比 4.14 的 method', status: 'pending' },
            { content: '汇总 3 条结论', status: 'pending' },
          ],
        },
      };
    }
    if (scenario === 'multitool' && toolMsgs.length === 1) {
      return { kind: 'tool', name: 'lit_search', args: { query: 'KV cache' } };
    }
    return { kind: 'text', text: '已完成清单：先读 4.13 的 method，再对比 4.14，最后汇总。' };
  }

  if (scenario === 'subagent') {
    if (toolMsgs.length === 0) {
      return {
        kind: 'tool',
        name: 'subagent',
        args: {
          description: '读 4.13 方法',
          prompt: '只读 4.13 的 method，提取 3 条可核验结论，保留 [p#] 锚点。',
          preset: 'researcher',
        },
      };
    }
    return { kind: 'text', text: `父代理汇总：${toolMsgs[toolMsgs.length - 1]?.content || '子代理返回空'}。` };
  }

  if (scenario === 'workflow') {
    if (toolMsgs.length === 0) {
      return {
        kind: 'tool',
        name: 'workflow',
        args: {
          script:
            "phase('读原文');\nconst a = await agent('读 4.13，列出 3 条结论');\nphase('对比');\nconst b = await agent('读 4.14，列出 3 条结论');\nreturn { a, b };",
          meta: {
            name: 'compare-4-13',
            description: '对比 4.13 与 4.14 的方法',
            phases: [{ title: '读原文' }, { title: '对比' }],
          },
        },
      };
    }
    return { kind: 'text', text: 'workflow 完成：两篇方法已对比，结果见卡片。' };
  }

  if (scenario === 'session_search') {
    if (toolMsgs.length === 0) {
      const query = userText.replace(/\[scenario:[a-z_]+\]\s*/i, '').slice(0, 60).trim() || 'KV cache';
      return { kind: 'tool', name: 'session_search', args: { query, scope: 'all', limit: 5 } };
    }
    return { kind: 'text', text: '已找到历史会话中的相关讨论，详见检索卡片。' };
  }

  return { kind: 'text', text: `stub 收到：${userText.slice(0, 80)}` };
}

const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || !req.url.startsWith('/v1/chat/completions')) {
    res.writeHead(404).end('not found');
    return;
  }
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    let body;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      res.writeHead(400).end('bad json');
      return;
    }
    const msgs = body.messages || [];
    const toolCount = msgs.filter((m) => m.role === 'tool').length;
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
    const userText = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content || '');
    const override = userText.match(/\[scenario:([a-z_]+)\]/);
    const scenario = override ? override[1] : SCENARIO;
    console.log(
      JSON.stringify({
        at: new Date().toISOString(),
        scenario,
        stream: Boolean(body.stream),
        tools: (body.tools || []).map((t) => t?.function?.name),
        roles: msgs.map((m) => m.role),
        toolCount,
      }),
    );

    if (isCompactionPrompt(body)) {
      jsonResponse(res, summaryText());
      return;
    }

    const p = plan(body, scenario);
    if (!body.stream) {
      jsonResponse(res, p.kind === 'text' ? p.text : 'stub non-stream tool plan');
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const chunks = p.kind === 'tool' ? toolChunks(p.name, p.args) : textChunks(p.text);
    for (const c of chunks) sse(res, c);
    sse(res, usageChunk());
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`LLM stub listening on http://127.0.0.1:${PORT}/v1 (scenario=${SCENARIO})`);
});
