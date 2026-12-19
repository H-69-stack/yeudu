/**
 * 对话面板（阅读器右侧）：会话切换 + 流式渲染 + 引用 chip + 针对选中段落提问。
 *
 * 前端不做业务判断：引用是否有效由服务端校验（`done.citations` 计数），
 * 这里只负责「一条引用都没有时显式告知用户」——不假装有依据。
 *
 * 界面增强：流式「思考中」动画、助手消息复制、快捷提问 chips、
 * Markdown + 代码高亮渲染（marked + DOMPurify + highlight.js，见 vendor/md/）。
 */
import { api } from './api.js';
import { toast } from './ui.js';
import {
  cardKindForTool,
  createCardForDetails,
  detailsKind,
  genericToolCard,
  normalizeTodoDetails,
  parseDetails,
  placeholderCard,
  renderTodoSummary,
  skillCard,
  subagentCard,
  todoCard,
  todoStatusMeta,
  workflowCard,
} from './chat-cards.js';

/** Markdown 三件套是否就绪（reader.html 同步引入；缺失时自动退回纯文本，不让对话挂掉）。 */
const MD_OK = Boolean(window.marked && window.DOMPurify);

/**
 * 把助手消息渲染成 Markdown。
 * 安全边界：marked 的输出**必须**先过 DOMPurify 再 innerHTML（正文里可能出现模型生成的任意 HTML）；
 * 高亮在插入之后做——只改 DOM 结构、不再进 innerHTML，无需二次消毒。
 * @param {HTMLElement} bubble 目标气泡
 * @param {string} text 原始 Markdown 文本
 */
function renderMarkdown(bubble, text) {
  if (!MD_OK || !text) {
    bubble.textContent = text || '';
    return;
  }
  const raw = window.marked.parse(text, { gfm: true, breaks: true });
  bubble.innerHTML = window.DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } });
  bubble.classList.add('md');
  if (window.hljs) {
    bubble.querySelectorAll('pre code').forEach((block) => {
      try {
        window.hljs.highlightElement(block);
      } catch {
        /* 未知语言 / 已高亮块，保持原样 */
      }
    });
  }
  bubble.querySelectorAll('a').forEach((a) => {
    a.target = '_blank';
    a.rel = 'noreferrer noopener';
  });
}

/** 给每个代码块补一个「复制」按钮（流式结束后与历史消息渲染各调一次；重复调用幂等）。 */
function addCodeCopy(bubble) {
  bubble.querySelectorAll('pre').forEach((pre) => {
    if (pre.querySelector('.code-copy')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'code-copy';
    btn.textContent = '复制';
    btn.addEventListener('click', () => {
      const code = pre.querySelector('code');
      const t = code ? code.textContent : pre.textContent;
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(t).then(() => {
          btn.textContent = '已复制';
          setTimeout(() => { btn.textContent = '复制'; }, 1600);
        }, () => { btn.textContent = '复制失败'; });
      } else {
        btn.textContent = '不支持复制';
      }
    });
    pre.append(btn);
  });
}

/**
 * 工具卡片：普通工具沿用原 `.tool-card` 单行提示；todo / subagent / workflow /
 * skill / session_search 由 chat-cards.js 渲染成可展开的 DSH 式卡片。
 * 本文件只负责事件接线与状态映射（liveCards / subagentCards / workflowCards）。
 */

/**
 * 把一张图片附件渲染进气泡下方（tools 引擎的 `image` 事件 / 历史消息的 attachments）。
 * 只按 attachmentId 回源，不内联 base64（与后端「引用而非内联」一致）。
 * 增强：点击放大到新标签、提供下载按钮（?dl=1）。
 */
function appendImage(bubble, a, chatId) {
  const fig = document.createElement('figure');
  fig.className = 'att-figure';
  const url = a.url || `/api/chats/${chatId || 0}/attachments/${encodeURIComponent(a.attachmentId)}`;
  const link = document.createElement('a');
  link.className = 'att-enlarge';
  link.href = url;
  link.target = '_blank';
  link.rel = 'noreferrer noopener';
  link.title = '点击在新标签放大查看';
  const img = document.createElement('img');
  img.className = 'att-img';
  img.loading = 'lazy';
  img.src = url;
  img.alt = `页面图片 ${a.width ? `${a.width}×${a.height}` : ''}`.trim();
  link.append(img);
  const cap = document.createElement('figcaption');
  const bits = [];
  if (a.width && a.height) bits.push(`${a.width}×${a.height}`);
  if (a.bytes) bits.push(`${Math.round(a.bytes / 1024)} KB`);
  cap.textContent = bits.join(' · ') || '页面图片';
  const actions = document.createElement('span');
  actions.className = 'att-actions';
  const dl = document.createElement('a');
  dl.href = `${url}?dl=1`;
  dl.target = '_blank';
  dl.rel = 'noreferrer noopener';
  dl.textContent = '下载';
  actions.append(dl);
  fig.append(link, cap, actions);
  bubble.parentElement.append(fig);
}

export class ChatPanel {
  /**
   * @param {{no:string, onCitation:(c:{pageNo:number,segmentId:number})=>void, getSelection:()=>{pageNo:number,text:string}|null}} opts
   */
  constructor({ no, onCitation, getSelection }) {
    this.no = no;
    this.onCitation = onCitation;
    this.getSelection = getSelection;
    this.chatId = null;
    this.streaming = false;
    this.ctl = null;
    /** 待发送的用户附件（上传成功后累积，发送时随消息一起带走） */
    this.pendingAttachments = [];
    /** 本轮 SSE 卡片：tool id → {kind, card, done}；子代理/工作流 id → 卡片 */
    this.liveCards = new Map();
    this.subagentCards = new Map();
    this.workflowCards = new Map();
    this._todoCard = null;
    this._skillCard = null;
    this._pendingSubagent = null;
    this._pendingWorkflow = null;
    /** 当前正在产事件的子代理/工作流卡（tool 事件与无 id 事件都路由到它） */
    this._activeSubagent = null;
    this._activeWorkflow = null;
    this._compactionNote = null;
    this._renderTimer = null;
    this._chats = [];
    this.el = {
      msgs: document.getElementById('chatMsgs'),
      todo: document.getElementById('chatTodo'),
      text: document.getElementById('chatText'),
      send: document.getElementById('btnSend'),
      stop: document.getElementById('btnStop'),
      select: document.getElementById('chatSelect'),
      newChat: document.getElementById('btnNewChat'),
      askSel: document.getElementById('btnAskSelection'),
      quick: document.getElementById('chatQuick'),
      attach: document.getElementById('chatFile'),
      btnAttach: document.getElementById('btnAttach'),
      pending: document.getElementById('chatPending'),
      title: document.getElementById('chatTitle'),
      expand: document.getElementById('btnChatExpand'),
      context: document.getElementById('chatContext'),
      rail: document.getElementById('chatRail'),
      railChats: document.getElementById('railChats'),
      railNew: document.getElementById('railNewChat'),
      railSearch: document.getElementById('railSearch'),
      railWork: document.getElementById('railWork'),
    };
    this.bind();
  }

  bind() {
    this.el.send.addEventListener('click', () => this.send());
    this.el.text.addEventListener('keydown', (e) => {
      // 输入法组合期间不抢 Enter；Esc Esc 停止生成（DSH 习惯）
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        if (!this.streaming) return;
        const now = Date.now();
        if (this._lastEsc && now - this._lastEsc < 650) {
          this._lastEsc = 0;
          this.stop();
        } else {
          this._lastEsc = now;
        }
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.send();
      }
    });
    this.el.text.addEventListener('input', () => this.autoGrow());
    if (this.el.expand) {
      this.el.expand.addEventListener('click', () => this.toggleFull());
    }
    // 截屏后直接 Ctrl+V：把剪贴板里的图片/文件当附件上传；纯文本粘贴保持原样
    this.el.text.addEventListener('paste', (e) => this.onPaste(e));
    this.el.stop.addEventListener('click', () => this.stop());
    this.el.newChat.addEventListener('click', () => this.createChat());
    if (this.el.railNew) this.el.railNew.addEventListener('click', () => this.createChat());
    if (this.el.railSearch) {
      this.el.railSearch.addEventListener('input', () => this.renderRail());
    }
    // 多模态：附件按钮 → 打开文件选择；选择后逐文件上传
    if (this.el.btnAttach && this.el.attach) {
      this.el.btnAttach.addEventListener('click', () => this.el.attach.click());
      this.el.attach.addEventListener('change', (e) => {
        const files = e.target.files;
        if (files && files.length) this.onFilesPicked(files);
        e.target.value = ''; // 允许重复选同一文件
      });
    }
    this.el.select.addEventListener('change', () => {
      this.chatId = this.el.select.value ? Number(this.el.select.value) : null;
      if (this.chatId) this.loadMessages();
      else {
        this.el.msgs.textContent = '';
        this.clearTodoBar();
      }
      this.updateTitle();
      this.renderRail();
    });
    this.el.askSel.addEventListener('click', () => {
      const sel = this.getSelection ? this.getSelection() : null;
      if (!sel || !sel.text) {
        toast('先在左边正文里选中一段文字', 'warn', 3600);
        return;
      }
      this.send('请解释我选中的这段话，并说明它在全文中的作用。', sel);
    });
    // 快捷提问：填入输入框并聚焦，便于用户微调后再发送
    if (this.el.quick) {
      this.el.quick.querySelectorAll('button').forEach((b) => {
        b.addEventListener('click', () => {
          this.el.text.value = b.dataset.q || '';
          this.el.text.focus();
          this.autoGrow();
        });
      });
    }
  }

  /** 输入框随内容长高，最高 180px（DSH composer 的手感） */
  autoGrow() {
    const t = this.el.text;
    if (!t) return;
    t.style.height = 'auto';
    t.style.height = `${Math.min(180, Math.max(24, t.scrollHeight))}px`;
  }

  /** 会话标题：下拉选项的显示名去掉「 · 条数 · 时间」尾巴 */
  updateTitle() {
    if (!this.el.title) return;
    const opt = this.el.select && this.el.select.selectedOptions && this.el.select.selectedOptions[0];
    const raw = opt && opt.value ? String(opt.textContent || '') : '';
    const title = raw.split(' · ')[0].trim();
    this.el.title.textContent = title || '新对话';
    this.renderRail();
  }

  /** 全屏对话；再次点击回到右侧抽屉 */
  toggleFull() {
    const on = document.body.classList.toggle('chat-full');
    if (this.el.expand) {
      this.el.expand.textContent = on ? '⤡' : '⤢';
      this.el.expand.title = on ? '退出全屏' : '全屏对话';
      this.el.expand.setAttribute('aria-pressed', String(on));
    }
    this.renderRail();
    setTimeout(() => this.scrollToEnd(), 40);
  }

  /** meta 事件里的 contextChars → composer 左侧的上下文 chip */
  updateContextChip(payload) {
    const n = Number(payload && payload.contextChars);
    if (!this.el.context) return;
    if (!Number.isFinite(n) || n <= 0) {
      this.el.context.hidden = true;
      return;
    }
    this.el.context.hidden = false;
    this.el.context.textContent = n >= 1000 ? `上下文 ${(n / 1000).toFixed(1)}k` : `上下文 ${n} 字`;
    this.el.context.title = '本轮发送给模型的上下文字符数（含历史与检索段落）';
  }

  async init() {
    try {
      const chats = await api.get(`/api/chats?workNo=${encodeURIComponent(this.no)}`);
      this.renderChatList(chats);
      if (chats.length) {
        this.chatId = chats[0].chatId;
        this.el.select.value = String(this.chatId);
        await this.loadMessages();
      }
    } catch (e) {
      toast(`会话加载失败：${e.message}`, 'err');
    }
  }

  renderChatList(chats) {
    this._chats = Array.isArray(chats) ? chats : [];
    const sel = this.el.select;
    sel.textContent = '';
    const opt0 = document.createElement('option');
    opt0.value = '';
    opt0.textContent = this._chats.length ? '（选择会话）' : '（还没有会话）';
    sel.append(opt0);
    for (const c of this._chats) {
      const o = document.createElement('option');
      o.value = String(c.chatId);
      o.textContent = `${c.title || '未命名'} · ${c.messageCount} 条 · ${new Date(c.updatedAt).toLocaleString()}`;
      sel.append(o);
    }
    this.renderRail();
  }

  /** 全屏工作台的左侧会话列表；抽屉模式不显示（CSS 控制） */
  renderRail() {
    const box = this.el.railChats;
    if (!box) return;
    if (this.el.railWork) {
      const crumb = document.getElementById('docTitle') || document.getElementById('crumbWork');
      const t = crumb && crumb.textContent ? crumb.textContent.trim() : '';
      this.el.railWork.textContent = t && t !== '阅读' && t !== '文献详情' ? t : '未选择文献';
    }
    const q = this.el.railSearch ? this.el.railSearch.value.trim().toLowerCase() : '';
    const list = q
      ? this._chats.filter((c) => String(c.title || '').toLowerCase().includes(q))
      : this._chats;
    box.textContent = '';
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'rail-empty';
      empty.textContent = this._chats.length ? '没有匹配的会话' : '还没有会话';
      box.append(empty);
      return;
    }
    for (const c of list) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `rail-chat${String(c.chatId) === String(this.chatId) ? ' active' : ''}`;
      const title = document.createElement('span');
      title.className = 'rail-chat-title';
      title.textContent = c.title || '未命名会话';
      const meta = document.createElement('span');
      meta.className = 'rail-chat-meta';
      meta.textContent = `${c.messageCount || 0} 条 · ${new Date(c.updatedAt).toLocaleDateString()}`;
      b.append(title, meta);
      b.addEventListener('click', () => {
        this.chatId = Number(c.chatId);
        this.el.select.value = String(c.chatId);
        this.loadMessages();
        this.renderRail();
      });
      box.append(b);
    }
  }

  async createChat() {
    try {
      const out = await api.post('/api/chats', { workNo: this.no });
      this.chatId = out.chatId;
      const chats = await api.get(`/api/chats?workNo=${encodeURIComponent(this.no)}`);
      this.renderChatList(chats);
      this.el.select.value = String(out.chatId);
      this.el.msgs.textContent = '';
      this.clearTodoBar();
      this._compactionNote = null;
      this.updateTitle();
      toast('已新建会话（provider/model 在此刻固定）', 'ok');
    } catch (e) {
      toast(`新建会话失败：${e.message}（${e.code}）`, 'err', 5000);
    }
  }

  async loadMessages() {
    const out = await api.get(`/api/chats/${this.chatId}/messages`);
    this.el.msgs.textContent = '';
    this._compactionNote = null;
    this._todoCard = null;
    this._skillCard = null;
    this._pendingSubagent = null;
    this._pendingWorkflow = null;
    this._activeSubagent = null;
    this._activeWorkflow = null;
    this.liveCards = new Map();
    this.subagentCards = new Map();
    this.workflowCards = new Map();
    for (const m of out.messages) this.appendMessage(m);
    // todo 栏是「当前任务状态」而非过程卡片：加载历史时用最后一条 todo details 重建
    this.restoreTodoBar(out.messages);
    this.updateTitle();
    this.scrollToEnd();
  }

  appendMessage(m) {
    const wrap = document.createElement('div');
    wrap.className = `msg ${m.role}`;
    if (m.id !== undefined && m.id !== null) wrap.dataset.messageId = String(m.id);
    const who = document.createElement('div');
    who.className = 'who';
    who.textContent = m.role === 'user' ? '我' : `助手${m.model ? ` · ${m.model}` : ''}`;
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    if (m.role === 'assistant' && !m.content) {
      // 流式占位：先显示「思考中」动画，首个 delta 到达后由 send() 替换为正文
      const typing = document.createElement('span');
      typing.className = 'typing';
      typing.innerHTML = '<i></i><i></i><i></i>';
      bubble.append(typing);
    } else if (m.role === 'assistant') {
      // 历史助手消息：按 Markdown 渲染（用户消息保持纯文本，所见即所输）
      bubble._raw = m.content || '';
      renderMarkdown(bubble, m.content || '');
      addCodeCopy(bubble);
    } else {
      bubble.textContent = m.content || '';
    }
    // 附件渲染必须在挂载之后：appendImage/卡片依赖 bubble.parentElement（挂载前为 null）
    wrap.append(who, bubble);
    // 用户消息若携带附件（上传的图片/文件），在气泡下方回显
    if (m.role === 'user' && Array.isArray(m.attachments) && m.attachments.length) {
      if (!String(m.content || '').trim()) bubble.hidden = true; // 纯图/纯文件消息：不显示空气泡
      this.appendUserAttachments(bubble, m.attachments, this.chatId);
    }

    // tools 引擎的历史消息：按 toolCalls[].details.kind 回放结构化卡片；无 details 退回普通工具行
    if (Array.isArray(m.toolCalls) && m.toolCalls.length) {
      const box = document.createElement('div');
      box.className = 'tool-cards';
      for (const t of m.toolCalls) {
        const src = t && typeof t === 'object' ? t : {};
        const card = src.details
          ? createCardForDetails(src.details, this.cardOpts())
          : genericToolCard({ name: src.name, args: src.args });
        // 历史 details 已含终态；外层 ok/ms/chars 再兜一层（老数据没有 details.status）
        card.update({ name: src.name, args: src.args, ok: src.ok, ms: src.ms, chars: src.chars, error: src.error, details: src.details });
        box.append(card.el);
      }
      wrap.insertBefore(box, bubble);
    }

    // 助手消息的附件（工具产图）：按 id 回源渲染（不内联 base64），可放大/下载
    // 只处理 assistant —— 用户附件已在上方由 appendUserAttachments 渲染，避免重复
    if (m.role === 'assistant' && Array.isArray(m.attachments) && m.attachments.length) {
      for (const a of m.attachments) {
        if (a.kind === 'file') wrap.append(this.renderAttachmentCard(a, this.chatId));
        else appendImage(bubble, a, this.chatId);
      }
    }

    if (m.role === 'assistant') {
      const actions = document.createElement('div');
      actions.className = 'msg-actions';
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.textContent = '复制';
      copy.addEventListener('click', () => {
        // Markdown 渲染后 textContent 会丢结构，复制原始文本（_raw 由渲染方维护）
        const text = bubble._raw != null ? bubble._raw : bubble.textContent;
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(text).then(
            () => toast('已复制回答', 'ok', 1600),
            () => toast('复制失败', 'err'),
          );
        } else {
          toast('当前环境不支持自动复制', 'warn');
        }
      });
      const save = document.createElement('button');
      save.type = 'button';
      save.textContent = '导出 .md';
      save.title = '把这条回答的 Markdown 原文下载到本地';
      save.addEventListener('click', () => {
        const text = bubble._raw != null ? bubble._raw : bubble.textContent;
        try {
          const heading = /^#{1,6}\s+(.+)$/m.exec(text);
          const stem = (heading ? heading[1] : '回答')
            .replace(/[\\/:*?"<>|]/g, '')
            .replace(/\s+/g, '-')
            .slice(0, 48) || '回答';
          const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${stem}.md`;
          document.body.append(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          toast('已导出 Markdown', 'ok', 1600);
        } catch (e) {
          toast(`导出失败：${e.message}`, 'err', 3000);
        }
      });
      actions.append(copy);
      actions.append(save);
      wrap.append(actions);
    }

    if (m.citations && m.citations.length) {
      const cites = document.createElement('div');
      cites.className = 'cites';
      for (const c of m.citations) {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.textContent = `p${c.pageNo}#${c.ord}`;
        chip.title = c.quote || '';
        chip.addEventListener('click', () => this.onCitation(c));
        cites.append(chip);
      }
      wrap.append(cites);
    } else if (m.role === 'assistant' && m.content) {
      // 历史已完成、且无引用的助手消息：明确告知未引用原文
      const warn = document.createElement('div');
      warn.className = 'no-cite';
      warn.textContent = m.retrievalMiss
        ? '未检索到原文依据（两侧索引均无命中，含改写重试）'
        : '本回答未引用原文段落（可能在文献中没有依据）';
      wrap.append(warn);
    }
    if (m.truncated) {
      const t = document.createElement('div');
      t.className = 'truncated';
      t.textContent = '（回答被中断，仅保留已产出部分）';
      wrap.append(t);
    }
    this.el.msgs.append(wrap);
    return { wrap, bubble };
  }

  scrollToEnd() {
    this.el.msgs.scrollTop = this.el.msgs.scrollHeight;
  }

  async ensureChat() {
    if (this.chatId) return this.chatId;
    const out = await api.post('/api/chats', { workNo: this.no });
    this.chatId = out.chatId;
    const chats = await api.get(`/api/chats?workNo=${encodeURIComponent(this.no)}`);
    this.renderChatList(chats);
    this.el.select.value = String(out.chatId);
    return this.chatId;
  }

  async send(presetText, presetSelection) {
    if (this.streaming) return;
    const content = String(presetText || this.el.text.value || '').trim();
    // 允许「纯图/纯文件」发送：无文字但有待发附件时也放行（后端 postMessageTools 契约同样允许）
    if (!content && !this.pendingAttachments.length) return;
    let selection = presetSelection || null;
    if (!selection && this.getSelection) {
      const sel = this.getSelection();
      // 只有用户真的有选区时才带 selection（避免把上一次的残留带上）
      if (sel && sel.text && window.getSelection && String(window.getSelection()).trim()) selection = sel;
    }
    try {
      await this.ensureChat();
    } catch (e) {
      toast(`会话创建失败：${e.message}（${e.code}）`, 'err', 5000);
      return;
    }

    this.el.text.value = '';
    this.autoGrow();
    // 捕获本次要带走的附件（随后清空待发区），让乐观渲染的用户气泡立即显示图片/文件
    const userAtts = this.pendingAttachments.slice();
    this.appendMessage({ role: 'user', content, citations: [], attachments: userAtts });
    this.pendingAttachments = [];
    this.renderPendingAttachments();
    const { bubble } = this.appendMessage({ role: 'assistant', content: '', citations: [] });
    // 流式占位提示：首个 delta 到达前显示「思考中」
    const noCite = document.createElement('div');
    noCite.className = 'no-cite';
    noCite.hidden = true;
    bubble.parentElement.append(noCite);
    // tools 引擎：工具调用卡片容器（气泡上方；legacy 引擎下永远为空，不占高度）
    const toolBox = document.createElement('div');
    toolBox.className = 'tool-cards';
    bubble.parentElement.insertBefore(toolBox, bubble);
    this.scrollToEnd();

    this.streaming = true;
    this.el.send.disabled = true;
    this.el.stop.disabled = false;
    this.ctl = new AbortController();
    let text = '';
    let citations = [];
    let finished = false;
    let retrievalMiss = false;
    // 每轮重建：tool id → {kind, card}；子代理/工作流事件按 id 复用同一张卡
    this.liveCards = new Map();
    this.subagentCards = new Map();
    this.workflowCards = new Map();
    this._todoCard = null;
    this._skillCard = null;
    this._pendingSubagent = null;
    this._pendingWorkflow = null;
    this._activeSubagent = null;
    this._activeWorkflow = null;

    try {
      const res = await fetch(`/api/chats/${this.chatId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content,
          selection,
          attachmentIds: userAtts.map((a) => a.attachmentId),
        }),
        signal: this.ctl.signal,
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        throw new Error((payload && payload.error && payload.error.message) || `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const evLine = raw.split('\n').find((l) => l.startsWith('event:'));
          const dataLine = raw.split('\n').find((l) => l.startsWith('data:'));
          if (evLine && dataLine) {
            const ev = evLine.slice(6).trim();
            let payload = {};
            try {
              payload = JSON.parse(dataLine.slice(5).trim());
            } catch {
              payload = {};
            }
            if (ev === 'tool') {
              this.handleToolEvent(payload, toolBox);
            } else if (ev === 'tool_result') {
              this.handleToolResult(payload, toolBox);
            } else if (ev === 'todo') {
              this.handleTodo(payload, toolBox);
            } else if (ev === 'skill') {
              this.handleSkill(payload, toolBox);
            } else if (ev === 'subagent') {
              this.handleSubagent(payload, toolBox);
            } else if (ev === 'workflow') {
              this.handleWorkflow(payload, toolBox);
            } else if (ev === 'compaction') {
              this.handleCompaction(payload);
            } else if (ev === 'image' && payload.attachmentId) {
              appendImage(bubble, payload, this.chatId);
              this.scrollToEnd();
            } else if (ev === 'delta' && payload.text) {
              text += payload.text;
              bubble._raw = text;
              // Markdown 重渲染有成本，节流到 ~10fps；最终态在 finally 里补一次全量渲染
              if (!this._renderTimer) {
                this._renderTimer = setTimeout(() => {
                  this._renderTimer = null;
                  renderMarkdown(bubble, text);
                  this.scrollToEnd();
                }, 90);
              }
              this.scrollToEnd();
            } else if (ev === 'citation' && payload.citations) {
              citations = payload.citations;
            } else if (ev === 'meta') {
              if (payload.retrievalMiss) retrievalMiss = true;
              this.updateContextChip(payload);
            } else if (ev === 'done') {
              finished = true;
              // 流正常结束时还没收到 tool_result 的卡片不应永久转圈
              this.finalizeLiveCards('未返回结果', 'error');
              if (payload.retrievalMiss) retrievalMiss = true;
              if (payload.noCitation) {
                noCite.textContent = '本回答未引用原文段落（可能在文献中没有依据）';
                noCite.hidden = false;
              }
            } else if (ev === 'error') {
              noCite.textContent = `出错了：${payload.code || ''} ${payload.message || ''}`;
              noCite.hidden = false;
              if (!text) bubble.textContent = '（没有返回内容，见下方错误信息）';
              this.finalizeLiveCards(payload.message || '执行出错', 'error');
            }
          }
          idx = buf.indexOf('\n\n');
        }
      }
    } catch (e) {
      if (e.name === 'AbortError') {
        const t = document.createElement('div');
        t.className = 'truncated';
        t.textContent = '（已取消，保留已产出部分）';
        bubble.parentElement.append(t);
        if (!text) bubble.textContent = '（已取消，未返回内容）';
      } else {
        toast(`提问失败：${e.message}`, 'err', 5000);
      }
    } finally {
      // 收尾：清掉未触发的节流定时器，再全量渲染一次最终态（含代码高亮与复制按钮）。
      // 空文本时不渲染——保留 error/abort 分支写入的提示文案。
      if (this._renderTimer) {
        clearTimeout(this._renderTimer);
        this._renderTimer = null;
      }
      if (text) {
        renderMarkdown(bubble, text);
        addCodeCopy(bubble);
      }
      // 断线 / 取消时把仍在运行的卡片收尾（已完成的卡不动）
      if (!finished) {
        const aborted = Boolean(this.ctl && this.ctl.signal.aborted);
        this.finalizeLiveCards(aborted ? '已取消' : '连接中断', aborted ? 'canceled' : 'error');
      }
      this.streaming = false;
      this.el.send.disabled = false;
      this.el.stop.disabled = true;
      this.ctl = null;
    }

    // 引用 chip（用 done 时服务端校验过的结果重建，客户端不自己解析锚点）
    const wrap = bubble.parentElement;
    if (citations.length) {
      const cites = document.createElement('div');
      cites.className = 'cites';
      for (const c of citations) {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.textContent = `p${c.pageNo}#${c.ord}`;
        chip.title = c.quote || '';
        chip.addEventListener('click', () => this.onCitation(c));
        cites.append(chip);
      }
      wrap.append(cites);
    } else if (finished) {
      noCite.textContent = retrievalMiss
        ? '未检索到原文依据（两侧索引均无命中，含改写重试）'
        : '本回答未引用原文段落（可能在文献中没有依据）';
      noCite.hidden = false;
    }
    this.scrollToEnd();
  }

  // ── DSH 式卡片：SSE 事件接线与 todo 栏 ──────────────────────────────────────

  /** 卡片回调：会话检索结果点击后切到对应会话 */
  cardOpts() {
    return { onOpenChat: (result) => this.openChat(result) };
  }

  /** tool 事件：先放一张占位卡；收到 details 后可能原地升级成专用卡 */
  handleToolEvent(payload = {}, toolBox) {
    const card = placeholderCard(payload.name, payload.args || {}, this.cardOpts());
    const kind = cardKindForTool(payload.name);
    this.liveCards.set(payload.id, { kind, card, done: false });
    if (kind === 'subagent') this._pendingSubagent = card;
    else if (kind === 'workflow') this._pendingWorkflow = card;
    else if (kind === 'todo') this._todoCard = card;
    else if (kind === 'skill') this._skillCard = card;
    toolBox.append(card.el);
    this.scrollToEnd();
  }

  /** tool_result：按 details.kind 分派；占位卡 kind 不符时换成正确的卡 */
  handleToolResult(payload = {}, toolBox) {
    const kind = detailsKind(payload.details);
    let entry = this.liveCards.get(payload.id) || null;
    let card = entry ? entry.card : null;
    if (entry && kind && entry.kind !== kind) {
      const next = createCardForDetails(payload.details, this.cardOpts());
      if (card.el.parentNode) card.el.parentNode.replaceChild(next.el, card.el);
      card = next;
      entry.kind = kind;
      entry.card = next;
    }
    if (!card) {
      card = createCardForDetails(payload.details || { name: payload.name, args: payload.args }, this.cardOpts());
      toolBox.append(card.el);
      entry = { kind: kind || 'generic', card, done: false };
      this.liveCards.set(payload.id, entry);
    }
    card.update({ ...payload, details: payload.details });
    entry.done = true;
    if (kind === 'todo') {
      this.updateTodoBar(payload.details);
    } else if (kind === 'subagent' || kind === 'workflow') {
      const details = parseDetails(payload.details);
      const id = details.id !== undefined && details.id !== null ? String(details.id) : '';
      if (kind === 'subagent') {
        if (id) this.subagentCards.set(id, { card, done: true });
        if (this._pendingSubagent === card) this._pendingSubagent = null;
        if (this._activeSubagent === card) this._activeSubagent = null;
      } else {
        if (id) this.workflowCards.set(id, { card, done: true });
        if (this._pendingWorkflow === card) this._pendingWorkflow = null;
        if (this._activeWorkflow === card) this._activeWorkflow = null;
      }
    }
    this.scrollToEnd();
  }

  /** todo 事件：更新 todo 栏，并把本轮 todo 卡更新到最新清单 */
  handleTodo(payload = {}, toolBox) {
    this.updateTodoBar(payload);
    let card = this._todoCard && this._todoCard.el.isConnected ? this._todoCard : null;
    if (!card) {
      for (const item of this.liveCards.values()) {
        if (item.kind === 'todo' && item.card.el.isConnected) { card = item.card; break; }
      }
    }
    if (!card) {
      card = todoCard(payload);
      toolBox.append(card.el);
    }
    this._todoCard = card;
    card.update(payload);
    this.scrollToEnd();
  }

  handleSkill(payload = {}, toolBox) {
    let card = this._skillCard && this._skillCard.el.isConnected ? this._skillCard : null;
    if (!card) {
      card = skillCard(payload);
      toolBox.append(card.el);
    }
    this._skillCard = card;
    card.update(payload);
    this.scrollToEnd();
  }

  /** subagent 事件：start/tool/end 全都落在同一张卡上（按 id 复用） */
  handleSubagent(payload = {}, toolBox) {
    const phase = payload.phase ? String(payload.phase) : '';
    const id = payload.id !== undefined && payload.id !== null ? String(payload.id) : '';
    const live = (card) => Boolean(card && card.el.isConnected);
    let card = null;

    if (phase === 'tool') {
      // 内部工具事件自带的 id 是「工具调用 id」，不是子代理 id：挂到当前活跃卡
      if (live(this._activeSubagent)) card = this._activeSubagent;
      if (!card) {
        for (const item of this.subagentCards.values()) {
          if (!item.done && live(item.card)) card = item.card;
        }
      }
      if (!card && live(this._pendingSubagent)) card = this._pendingSubagent;
      if (!card) {
        card = subagentCard(payload);
        toolBox.append(card.el);
      }
      this._activeSubagent = card;
    } else if (phase === 'start') {
      if (live(this._pendingSubagent)) card = this._pendingSubagent;
      if (!card && id && this.subagentCards.has(id)) card = this.subagentCards.get(id).card;
      if (!card) {
        card = subagentCard(payload);
        toolBox.append(card.el);
      }
      this._pendingSubagent = null;
      this._activeSubagent = card;
      if (id) this.subagentCards.set(id, { card, done: false });
    } else {
      if (id && this.subagentCards.has(id)) card = this.subagentCards.get(id).card;
      if (!card && live(this._activeSubagent)) card = this._activeSubagent;
      if (!card && live(this._pendingSubagent)) card = this._pendingSubagent;
      if (!card) {
        card = subagentCard(payload);
        toolBox.append(card.el);
      }
      if (this._pendingSubagent === card) this._pendingSubagent = null;
      if (phase === 'end' || !phase) {
        if (this._activeSubagent === card) this._activeSubagent = null;
      }
      if (id && phase === 'end') this.subagentCards.set(id, { card, done: true });
    }
    card.update(payload);
    this.scrollToEnd();
  }

  /** workflow 事件：run-start / phase / agent-* / log / run-end 全部复用一张卡 */
  handleWorkflow(payload = {}, toolBox) {
    const phase = payload.phase ? String(payload.phase) : '';
    const id = payload.id !== undefined && payload.id !== null ? String(payload.id) : '';
    const live = (card) => Boolean(card && card.el.isConnected);
    let card = null;

    if (id && this.workflowCards.has(id)) card = this.workflowCards.get(id).card;
    // 除 run-start 外，phase/agent-*/log/run-end 都不带 run id：挂到当前活跃卡
    if (!card && phase !== 'run-start' && live(this._activeWorkflow)) card = this._activeWorkflow;
    if (!card && live(this._pendingWorkflow)) card = this._pendingWorkflow;
    if (!card) {
      card = workflowCard(payload);
      toolBox.append(card.el);
    }
    if (this._pendingWorkflow === card) this._pendingWorkflow = null;
    if (id) this.workflowCards.set(id, { card, done: phase === 'run-end' });
    if (phase === 'run-start' || !phase) this._activeWorkflow = card;
    if (phase === 'run-end' && this._activeWorkflow === card) this._activeWorkflow = null;
    card.update(payload);
    this.scrollToEnd();
  }

  /** 压缩事件：会话顶部一条弱提示，重复事件原地更新 */
  handleCompaction(payload = {}) {
    if (!payload.compacted && !payload.error) return;
    let note = this._compactionNote && this._compactionNote.isConnected ? this._compactionNote : null;
    if (!note) {
      note = document.createElement('div');
      note.className = 'compaction-note';
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      const body = document.createElement('div');
      body.className = 'compaction-body';
      details.append(summary, body);
      note.append(details);
      note._summary = summary;
      note._body = body;
      this.el.msgs.insertBefore(note, this.el.msgs.firstChild);
      this._compactionNote = note;
    }
    const bits = [];
    if (payload.model) bits.push(`模型 ${payload.model}`);
    if (payload.upto !== undefined && payload.upto !== null) bits.push(`截至消息 #${payload.upto}`);
    if (payload.error) bits.push(`错误：${payload.error}`);
    const detailText = bits.join(' · ');
    note.classList.toggle('is-error', Boolean(payload.error));
    note._summary.textContent = payload.error
      ? '压缩未完成，继续使用完整上下文'
      : `已压缩早前对话（摘要 ${payload.chars || 0} 字）`;
    note._summary.title = detailText;
    note._body.textContent = detailText;
    note._body.hidden = !detailText;
  }

  /** 断线 / 取消 / 提前 done：只收尾仍在 running 的卡，已完成的卡保持原状态 */
  finalizeLiveCards(reason, status = 'error') {
    const seen = new Set();
    const mark = (card) => {
      if (!card || seen.has(card) || !card.el.isConnected) return;
      seen.add(card);
      if (typeof card.isRunning === 'function' && !card.isRunning()) return;
      card.update({ status, ok: false, error: reason });
    };
    for (const item of this.liveCards.values()) mark(item.card);
    for (const item of this.subagentCards.values()) mark(item.card);
    for (const item of this.workflowCards.values()) mark(item.card);
  }

  // ── todo 栏（输入框上方常驻的当前任务状态） ─────────────────────────────────

  /** 加载历史时用最后一条 todo details 恢复 todo 栏 */
  restoreTodoBar(messages = []) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const calls = messages[i] && messages[i].toolCalls;
      if (!Array.isArray(calls)) continue;
      for (let j = calls.length - 1; j >= 0; j -= 1) {
        const details = calls[j] && calls[j].details;
        if (detailsKind(details) === 'todo') {
          this.updateTodoBar(details);
          return;
        }
      }
    }
    this.clearTodoBar();
  }

  updateTodoBar(details) {
    const box = this.el.todo;
    if (!box) return;
    const d = normalizeTodoDetails(details);
    const total = d.counts.total || d.todos.length;
    if (!d.todos.length && !total) {
      this.clearTodoBar();
      return;
    }
    this.todoDetails = d;
    box.hidden = false;
    box.textContent = '';
    const head = document.createElement('div');
    head.className = 'chat-todo-head';
    const label = document.createElement('span');
    label.className = 'ct-label';
    label.textContent = '任务';
    const sum = document.createElement('span');
    sum.className = 'ct-sum';
    sum.textContent = `${d.counts.completed}/${total}`;
    const cur = document.createElement('span');
    cur.className = 'ct-cur';
    const active = d.todos.find((t) => t.status === 'in_progress');
    if (active) cur.textContent = `· 进行中：${active.content}`;
    else if (total && d.counts.completed >= total) cur.textContent = '· 全部完成';
    else cur.textContent = '· 等待开始';
    head.append(label, sum, cur);
    const list = document.createElement('ul');
    list.className = 'chat-todo-list';
    for (const t of d.todos) {
      const meta = todoStatusMeta(t.status);
      const li = document.createElement('li');
      li.className = `chat-todo-item ${meta.dot}`;
      const glyph = document.createElement('span');
      glyph.className = 'ct-glyph';
      glyph.textContent = meta.glyph;
      const textEl = document.createElement('span');
      textEl.className = 'ct-text';
      textEl.textContent = t.content;
      li.title = meta.label;
      li.append(glyph, textEl);
      list.append(li);
    }
    box.append(head, list);
    box.title = renderTodoSummary(d);
  }

  clearTodoBar() {
    this.todoDetails = null;
    const box = this.el.todo;
    if (!box) return;
    box.hidden = true;
    box.textContent = '';
    box.removeAttribute('title');
  }

  // ── 会话检索结果 → 切换历史会话 ─────────────────────────────────────────────

  /**
   * session_search 结果点击：同 work 内切换会话并高亮消息；跨 work 只提示
   *（阅读器没有跨文献导航能力，强行跳转会把当前阅读位置弄丢）。
   */
  async openChat(result = {}) {
    if (this.streaming) {
      toast('当前回答还在生成，请先停止再切换会话', 'warn', 3000);
      return;
    }
    const chatId = Number(result.chatId);
    if (!Number.isInteger(chatId) || chatId <= 0) {
      toast('这条结果没有可跳转的会话', 'warn', 3000);
      return;
    }
    if (result.workNo !== undefined && result.workNo !== null && String(result.workNo) !== String(this.no)) {
      const where = result.workTitle ? `《${result.workTitle}》` : `文献 ${result.workNo}`;
      toast(`该结果属于${where}，请先在文献页打开它`, 'info', 5200);
      return;
    }
    try {
      const hasOption = Array.from(this.el.select.options).some((o) => o.value === String(chatId));
      if (!hasOption) {
        const chats = await api.get(`/api/chats?workNo=${encodeURIComponent(this.no)}`);
        this.renderChatList(chats);
      }
      this.chatId = chatId;
      this.el.select.value = String(chatId);
      await this.loadMessages();
      this.updateTitle();
      this.highlightMessage(result.messageId);
      toast('已切换到该历史会话', 'ok', 2000);
    } catch (e) {
      toast(`切换会话失败：${e.message}`, 'err', 4000);
    }
  }

  highlightMessage(messageId) {
    const id = Number(messageId);
    if (!Number.isFinite(id) || id <= 0) return;
    const target = this.el.msgs.querySelector(`[data-message-id="${id}"]`);
    if (!target) return;
    target.classList.add('msg-hit');
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => target.classList.remove('msg-hit'), 1600);
  }

  // ── 多模态上传（两步式：先传后引） ──────────────────────────────────────────

  /**
   * Ctrl+V 粘贴：剪贴板里有文件（截图通常是 image/png）就上传为待发送附件；
   * 纯文本粘贴不拦截，保持 textarea 的默认行为。
   * @param {ClipboardEvent} e
   */
  onPaste(e) {
    const dt = e.clipboardData;
    if (!dt) return;
    const files = [];
    if (dt.files && dt.files.length) files.push(...dt.files);
    if (!files.length && dt.items) {
      for (const item of dt.items) {
        if (item.kind !== 'file') continue;
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (!files.length) return;
    e.preventDefault();
    const named = files.map((f, i) => {
      const type = f.type || 'image/png';
      if (f.name && f.name !== 'image.png') return f;
      const ext = (type.split('/')[1] || 'png').replace('jpeg', 'jpg');
      return new File([f], `paste-${Date.now()}-${i}.${ext}`, { type, lastModified: Date.now() });
    });
    this.onFilesPicked(named);
  }

  /** 用户选了若干文件：逐个上传，成功后累积到 pendingAttachments */
  async onFilesPicked(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    if (this.pendingAttachments.length + files.length > 4) {
      toast('每则消息最多附带 4 个附件，已忽略超出部分', 'warn', 3600);
    }
    this.el.send.disabled = true;
    try {
      for (const file of files.slice(0, 4 - this.pendingAttachments.length)) {
        // eslint-disable-next-line no-await-in-loop
        await this.uploadOne(file);
      }
    } finally {
      this.el.send.disabled = this.streaming;
    }
  }

  /** 上传单个文件：POST multipart 到 /api/chats/:id/attachments，成功后 push 引用 */
  async uploadOne(file) {
    if (!this.chatId) await this.ensureChat();
    const fd = new FormData();
    fd.append('file', file, file.name);
    try {
      const res = await fetch(`/api/chats/${this.chatId}/attachments`, { method: 'POST', body: fd });
      const text = await res.text();
      let payload = null;
      try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
      if (!res.ok) throw new Error((payload && payload.error && payload.error.message) || `HTTP ${res.status}`);
      this.pendingAttachments.push(payload);
      this.renderPendingAttachments();
    } catch (e) {
      toast(`「${file.name}」上传失败：${e.message}`, 'err', 5000);
    }
  }

  /** 在输入框上方渲染待发送附件缩略（图片缩略图 / 文件图标 + 名称），每张可移除 */
  renderPendingAttachments() {
    const box = this.el.pending;
    if (!box) return;
    box.textContent = '';
    if (!this.pendingAttachments.length) { box.hidden = true; return; }
    box.hidden = false;
    this.pendingAttachments.forEach((a, idx) => {
      const chip = document.createElement('div');
      chip.className = 'pending-att';
      const isImg = a.kind === 'image';
      if (isImg) {
        const img = document.createElement('img');
        img.src = a.url || `/api/chats/${this.chatId || 0}/attachments/${encodeURIComponent(a.attachmentId)}`;
        chip.append(img);
      } else {
        const ic = document.createElement('span');
        ic.className = 'pa-ic';
        ic.textContent = '📄';
        chip.append(ic);
      }
      const name = document.createElement('span');
      name.className = 'pa-name';
      name.textContent = `${a.mediaType.split('/')[1] || 'file'} · ${Math.round((a.bytes || 0) / 1024)}KB`;
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'pa-x';
      x.textContent = '×';
      x.title = '移除';
      x.addEventListener('click', () => {
        this.pendingAttachments.splice(idx, 1);
        this.renderPendingAttachments();
      });
      chip.append(name, x);
      box.append(chip);
    });
  }

  /** 用户消息里的附件：图片可放大/下载（与助手产图一致），文件渲染成可下载卡片 */
  appendUserAttachments(bubble, attachments, chatId) {
    for (const a of attachments || []) {
      if (a.kind === 'image') appendImage(bubble, a, chatId);
      else bubble.parentElement.append(this.renderAttachmentCard(a, chatId));
    }
  }

  /** 统一渲染一个文件类附件为可下载卡片 */
  renderAttachmentCard(a, chatId) {
    const card = document.createElement('div');
    card.className = 'file-card';
    const name = document.createElement('span');
    name.className = 'fc-name';
    name.textContent = `${a.mediaType || 'file'} · ${Math.round((a.bytes || 0) / 1024)}KB`;
    const dl = document.createElement('a');
    dl.className = 'fc-dl';
    dl.textContent = '下载';
    dl.href = `${a.url || `/api/chats/${chatId || 0}/attachments/${encodeURIComponent(a.attachmentId)}`}?dl=1`;
    dl.target = '_blank';
    dl.rel = 'noreferrer noopener';
    card.append(name, dl);
    return card;
  }

  async stop() {
    if (!this.chatId) return;
    try {
      await api.post(`/api/chats/${this.chatId}/messages/0/cancel`, {});
      if (this.ctl) this.ctl.abort();
    } catch (e) {
      toast(`取消失败：${e.message}`, 'err');
    }
  }
}
