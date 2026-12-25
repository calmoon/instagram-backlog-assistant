// ==UserScript==
// @name         Instagram DM Backlog Assistant
// @namespace    ig-backlog-assistant
// @version      2.6.2
// @description  Fila dos compartilhamentos recebidos numa DM, do mais antigo pro mais novo, com pulo instantâneo, destaque, progresso salvo e resposta rápida pelo visualizador. Só age no Instagram quando você aciona um botão ou atalho do painel.
// @homepageURL  https://github.com/calmoon/instagram-backlog-assistant
// @supportURL   https://github.com/calmoon/instagram-backlog-assistant/issues
// @updateURL    https://raw.githubusercontent.com/calmoon/instagram-backlog-assistant/main/instagram-backlog-assistant.user.js
// @downloadURL  https://raw.githubusercontent.com/calmoon/instagram-backlog-assistant/main/instagram-backlog-assistant.user.js
// @match        https://www.instagram.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM.xmlHttpRequest
// @grant        GM.getValue
// @grant        GM.setValue
// @connect      api.github.com
// @connect      gist.githubusercontent.com
// @inject-into  page
// @sandbox      raw
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';
  // Com @grant, o gerenciador dá ao script um "window" próprio; a janela de verdade da página é o
  // unsafeWindow (é nela que ficam o __IBA de depuração e a trava contra rodar duas vezes).
  /* global unsafeWindow */
  const pageWindow = typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;
  if (pageWindow.__IBA_LOADED__) return;
  pageWindow.__IBA_LOADED__ = true;

  /* =====================================================================
   * CONFIGURAÇÃO
   * ===================================================================== */
  const CONFIG = {
    DEFAULT_START_DATE: '', // data sugerida no primeiro uso (AAAA-MM-DD); vazio = 30 dias atrás
    // texto/áudio dela até 1 min depois de um item (ou do texto anterior dele) entra junto com ele. Medido em
    // conversas reais: quase todos chegam em segundos, o mais lento sobre o item levou 39 s, e aos 88 s já era outro assunto
    GROUP_WINDOW_MS: 60 * 1000,
    HISTORY_STEP_MS: 700, // intervalo entre "rolar pro topo" ao carregar histórico
    HISTORY_STALL_TRIES: 14, // tentativas sem carregar nada antes de desistir (~10 s)
    TICK_MS: 1000, // varredura periódica (novas mensagens, troca de conversa)
    STORAGE_PREFIX: 'igBacklog:v1:',
    UNDO_LIMIT: 300,
    TYPING_GAP_MS: 600, // tecla a menos disso da anterior conta como digitação, não como atalho
    SHORTCUT_DELAY_MS: 220, // o atalho espera esse tempo; se outra tecla vier, era digitação e é cancelado
  };

  /* =====================================================================
   * MODO DE TESTE (só para desenvolvimento)
   * Ativado por aba: abra a conversa com ?iba_test=N (N = quantos compartilhamentos
   * recentes entram na fila; padrão 15). Desativa com ?iba_test=off.
   * Usa um armazenamento separado: não lê nem altera o progresso normal.
   * ===================================================================== */
  const TEST_FLAG = 'igBacklog:testMode';
  const TEST_N = (() => {
    try {
      const p = new URLSearchParams(location.search).get('iba_test');
      if (p === 'off' || p === '0') sessionStorage.removeItem(TEST_FLAG);
      else if (p !== null) sessionStorage.setItem(TEST_FLAG, p || '15');
      const v = sessionStorage.getItem(TEST_FLAG);
      return v ? Math.max(1, parseInt(v, 10) || 15) : 0;
    } catch (e) {
      return 0;
    }
  })();
  const STORE_PREFIX = CONFIG.STORAGE_PREFIX + (TEST_N ? 'test:' : '');
  // ?iba_mine=1 (só junto do modo de teste): as minhas próprias mensagens também entram na fila.
  // Serve pra testar numa conversa com uma conta própria. Nesse caso, e só se a conversa não tiver
  // NENHUMA mensagem da outra pessoa, enviar/reagir deixam de ser ensaio (ver dryRun()).
  const TEST_MINE_FLAG = 'igBacklog:testMine';
  const TEST_MINE = (() => {
    try {
      const p = new URLSearchParams(location.search).get('iba_mine');
      if (p === 'off' || p === '0') sessionStorage.removeItem(TEST_MINE_FLAG);
      else if (p !== null) sessionStorage.setItem(TEST_MINE_FLAG, '1');
      return !!TEST_N && sessionStorage.getItem(TEST_MINE_FLAG) === '1';
    } catch (e) {
      return false;
    }
  })();

  /* =====================================================================
   * SELETORES E CHAVES INTERNAS DO INSTAGRAM
   * Se o Instagram mudar o HTML, é aqui que se ajusta.
   * ===================================================================== */
  const SEL = {
    // cada mensagem da conversa
    message: '[role="article"][aria-roledescription="message"]',
    // URL de uma conversa aberta
    threadPath: /^\/direct\/t\/([^/?#]+)/,
    // campos onde o usuário digita (atalhos de teclado ficam desligados neles)
    typing: 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]',
    // botões de ação de cada mensagem (ficam no DOM mesmo escondidos; aparecem no hover)
    replyBtn: '[role="button"][aria-label^="Responda à mensagem"], [role="button"][aria-label^="Reply to"]',
    reactBtn: '[role="button"][aria-label^="Envie um uma reação"], [role="button"][aria-label^="Envie uma reação"], [role="button"][aria-label^="React to"]',
    // grupo de ações que aparece no hover da mensagem (Reagir, Responder, Mais)
    actionsGroup: '[role="group"][aria-label="Message actions"], [role="group"][aria-label="Ações da mensagem"]',
    // caixa de mensagem da DM e botões ao redor dela
    composer: '[role="textbox"][contenteditable="true"]',
    sendBtn: '[role="button"][aria-label="Enviar"], [role="button"][aria-label="Send"]',
    cancelReply: '[aria-label="Cancelar resposta"], [aria-label="Cancel reply"]',
    // ícones da barra do topo da conversa (a pílula do painel fica à esquerda deles)
    headerIcon:
      'svg[aria-label="Ligação de áudio"], svg[aria-label="Ligação de vídeo"], svg[aria-label="Informações da conversa"], ' +
      'svg[aria-label="Audio call"], svg[aria-label="Video call"], svg[aria-label="Conversation information"]',
    // visualizador do Instagram (modal de post/reel aberto a partir da DM)
    dialog: '[role="dialog"]',
    viewerPath: /^\/(?:p|reel|reels|tv)\/([^/?#]+)/,
    viewerClose: '[aria-label="Fechar"], [aria-label="Close"]',
  };
  // reações rápidas do Instagram, na ordem do seletor (teclas 1–6 no visualizador)
  const QUICK_REACTIONS = ['❤️', '😂', '😮', '😢', '😡', '👍'];
  const RELAY = {
    // registros do store Relay (cache de dados do Instagram Web)
    threadPrefix: 'XFBIGDirectViewerThread:',
    messagePrefix: 'SlideMessage:',
    // lista ordenada de mensagens da conversa
    messagesConnectionPrefix: '__IGDMessagesList_slide_messages_connection',
    // prop do React (nos ancestrais do article) que referencia a mensagem
    messageRefProp: 'slideMessageRef',
  };

  /* =====================================================================
   * TIPOS DE ITEM
   * attach: true = não vira item próprio por padrão; gruda no item anterior dela
   * ===================================================================== */
  const TYPES = {
    reel: { label: 'Reel', plural: 'Reels', icon: '🎬', def: true },
    post: { label: 'Post', plural: 'Posts', icon: '🖼️', def: true },
    story: { label: 'Story', plural: 'Stories', icon: '📖', def: true },
    foto: { label: 'Foto', plural: 'Fotos', icon: '📷', def: true },
    video: { label: 'Vídeo', plural: 'Vídeos', icon: '🎥', def: true },
    link: { label: 'Link', plural: 'Links', icon: '🔗', def: true },
    outro: { label: 'Perfil/outro', plural: 'Perfis/outros', icon: '👤', def: true },
    indisponivel: { label: 'Indisponível', plural: 'Indisponíveis', icon: '⚠️', def: false },
    texto: { label: 'Texto', plural: 'Textos', icon: '💬', def: false, attach: true },
    audio: { label: 'Áudio', plural: 'Áudios', icon: '🎤', def: false, attach: true },
  };

  /* =====================================================================
   * UTILITÁRIOS
   * ===================================================================== */
  // GM_info é fornecido pelo gerenciador de userscripts mesmo com @grant none
  const SCRIPT_VERSION = typeof GM_info !== 'undefined' && GM_info.script ? GM_info.script.version : '?';
  const log = (...a) => console.log('%c[Backlog]', 'color:#0095f6;font-weight:bold', ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fmtFull = new Intl.DateTimeFormat('pt-BR', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const fmtDay = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const fmtShort = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const fmtTime = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const fmtDayHead = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', day: '2-digit', month: 'short' });
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const isoDay = (ts) => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const parseDay = (s) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : NaN;
  };

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style') el.style.cssText = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'value' || k === 'checked' || k === 'disabled') el[k] = v;
        else el.setAttribute(k, v === true ? '' : v);
      }
    }
    for (const c of kids.flat()) {
      if (c == null || c === false || c === '') continue;
      el.append(c instanceof Node ? c : String(c));
    }
    return el;
  }

  /* =====================================================================
   * PERSISTÊNCIA (localStorage do instagram.com)
   * ===================================================================== */
  const storage = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem(STORE_PREFIX + key);
        return v == null ? fallback : JSON.parse(v);
      } catch (e) {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(STORE_PREFIX + key, JSON.stringify(value));
      } catch (e) {
        log('Falha ao salvar', key, e);
        setStatus('⚠️ Não foi possível salvar o progresso (armazenamento cheio?)');
      }
    },
    del(key) {
      localStorage.removeItem(STORE_PREFIX + key);
    },
  };

  function defaultState() {
    return {
      v: 1,
      startTs: null,
      startConfirmed: false,
      currentId: null,
      manual: {}, // id -> 'd' (feito) | 'p' (pendente, sobrepõe a marcação automática)
      undo: [], // [{id, prev}]
      settings: {
        types: Object.fromEntries(Object.entries(TYPES).map(([k, t]) => [k, t.def])),
        autoDone: true,
        hideExpired: true,
        holdOnSend: true, // enviar mensagem comum (sem responder ninguém) não leva a conversa pro fim
        autoAdvance: false, // no visualizador (e no player do celular): depois de reagir/responder, marca feito e vai pro próximo
        autoAdvanceDm: true, // na conversa: depois de reagir/responder ao item atual, marca feito e vai pro próximo
      },
    };
  }
  function normalizeState(st) {
    const d = defaultState();
    if (!st || typeof st !== 'object') return d;
    st.manual = st.manual || {};
    st.undo = st.undo || [];
    st.settings = Object.assign(d.settings, st.settings || {});
    st.settings.types = Object.assign({}, d.settings.types, (st.settings && st.settings.types) || {});
    return Object.assign(d, st);
  }

  /* =====================================================================
   * ACESSO AOS DADOS (React + Relay) — somente leitura
   * ===================================================================== */
  function fiberOf(el) {
    for (const k of Object.keys(el)) if (k.startsWith('__reactFiber$')) return el[k];
    return null;
  }

  let ENV = null;
  function relayEnv() {
    if (ENV) return ENV;
    for (const el of document.querySelectorAll(SEL.message)) {
      let f = fiberOf(el);
      for (let d = 0; f && d < 80; d++, f = f.return) {
        let c = f.dependencies && f.dependencies.firstContext;
        while (c) {
          const v = c.memoizedValue;
          if (v && typeof v === 'object') {
            if (typeof v.getStore === 'function') return (ENV = v);
            if (v.environment && typeof v.environment.getStore === 'function') return (ENV = v.environment);
          }
          c = c.next;
        }
        const p = f.memoizedProps;
        if (p && p.environment && typeof p.environment.getStore === 'function') return (ENV = p.environment);
      }
    }
    return null;
  }
  function relaySource() {
    const env = relayEnv();
    try {
      return env ? env.getStore().getSource() : null;
    } catch (e) {
      ENV = null;
      return null;
    }
  }
  const deref = (src, rec, key) => {
    const v = rec && rec[key];
    return v && v.__ref ? src.get(v.__ref) : null;
  };
  const derefAll = (src, rec, key) => {
    const v = rec && rec[key];
    return v && Array.isArray(v.__refs) ? v.__refs.map((r) => src.get(r)).filter(Boolean) : [];
  };
  const msgIdOf = (m) => m.message_id || m.id;

  // O Instagram mantém cópias ocultas (tamanho 0) de mensagens no DOM; só as visíveis contam.
  const isShown = (el) => el.getClientRects().length > 0 && el.getBoundingClientRect().height > 0;
  // elementos da cópia estática da página (véu de carregamento) nunca contam como reais
  const inSnap = (el) => !!(el && el.closest && el.closest('#iba-snap'));
  const realOnes = (selector, root = document) => [...root.querySelectorAll(selector)].filter((el) => !inSnap(el));
  const visibleMessages = (root = document) => realOnes(SEL.message, root).filter(isShown);

  // id da mensagem renderizada num <article>
  function msgIdOfEl(el) {
    let f = fiberOf(el);
    for (let d = 0; f && d < 45; d++, f = f.return) {
      const p = f.memoizedProps;
      const ref = p && p[RELAY.messageRefProp];
      if (ref && typeof ref.__id === 'string') return ref.__id.replace(RELAY.messagePrefix, '');
    }
    return null;
  }

  function threadFbidFromDom() {
    const src = relaySource();
    if (!src) return null;
    for (const a of visibleMessages()) {
      const id = msgIdOfEl(a);
      const rec = id && src.get(RELAY.messagePrefix + id);
      if (rec && rec.thread_fbid) return String(rec.thread_fbid);
    }
    return null;
  }

  // Lê a conversa inteira que já está carregada no store, do mais antigo pro mais novo.
  function readThread() {
    const src = relaySource();
    if (!src || !app.threadFbid) return null;
    const th = src.get(RELAY.threadPrefix + app.threadFbid);
    if (!th) return null;
    let key = Object.keys(th).find((k) => k.startsWith(RELAY.messagesConnectionPrefix));
    if (!key) {
      let best = 0;
      for (const k of Object.keys(th)) {
        if (!/slide_messages/.test(k)) continue;
        const c = deref(src, th, k);
        const n = c && c.edges && c.edges.__refs ? c.edges.__refs.length : 0;
        if (n > best) (best = n), (key = k);
      }
    }
    const conn = key && deref(src, th, key);
    if (!conn || !conn.edges) return null;
    const seen = new Set();
    const nodes = [];
    for (const e of derefAll(src, conn, 'edges')) {
      const n = deref(src, e, 'node');
      if (!n || !n.timestamp_ms) continue;
      const id = msgIdOf(n);
      if (seen.has(id)) continue;
      seen.add(id);
      nodes.push(n);
    }
    nodes.sort((a, b) => +a.timestamp_ms - +b.timestamp_ms);
    const pi = deref(src, conn, 'page_info') || {};
    const hasMore = pi.has_next_page !== false || pi.has_previous_page === true;
    const viewer = deref(src, th, 'viewer');
    let me = viewer && viewer.interop_messaging_user_fbid ? String(viewer.interop_messaging_user_fbid) : null;
    const group = th.is_group === true;
    if (group) readGroup(src, th, nodes, me);
    if (!me && app.pathId && !group) {
      // nas DMs 1:1 a URL usa o id da outra pessoa
      const other = nodes.find((n) => String(n.sender_fbid) !== app.pathId);
      if (other) me = String(other.sender_fbid);
    }
    if (!app.partnerName) {
      const theirs = nodes.find((n) => String(n.sender_fbid) !== me);
      const s = theirs && deref(src, theirs, 'sender');
      const ud = s && deref(src, s, 'user_dict');
      app.partnerName = (s && s.name) || (ud && (ud.full_name || ud.username)) || '';
    }
    const index = new Map(nodes.map((n, i) => [msgIdOf(n), i]));
    // usado pela trava do envio real no teste: qualquer mensagem da outra pessoa (ou "me" desconhecido) = conversa real
    app.threadHasOther = !me || nodes.some((n) => String(n.sender_fbid) !== me);
    return { src, nodes, index, hasMore, me, group, oldestTs: nodes.length ? +nodes[0].timestamp_ms : Infinity };
  }

  /* ---------- grupos ----------
   * Cada item guarda quem mandou (it.by = id da pessoa). app.people: id → {n: nome, u: @, pic: foto}. Nome
   * e @ ficam salvos por conversa (quem saiu do grupo continua com nome nos itens antigos); a foto, não: o
   * endereço dela vence. */
  function readGroup(src, th, nodes, me) {
    app.isGroup = true;
    let changed = false;
    const learn = (id, name, ud) => {
      id = String(id || '');
      if (!id || id === me) return;
      const old = app.people[id];
      if (old && old.pic) return; // já conhecida nesta visita
      const p = { n: name || (ud && (ud.full_name || ud.username)) || (old && old.n) || '', u: (ud && ud.username) || (old && old.u) || '' };
      if (!old || old.n !== p.n || old.u !== p.u) changed = true;
      app.people[id] = { ...p, pic: (ud && ud.profile_pic_url) || '' };
    };
    for (const u of derefAll(src, th, 'users')) learn(u.interop_messaging_user_fbid, '', u);
    for (const n of nodes) {
      const known = app.people[String(n.sender_fbid)];
      if (known && known.pic) continue;
      const s = deref(src, n, 'sender');
      if (s) learn(n.sender_fbid, s.name, deref(src, s, 'user_dict'));
    }
    if (changed) storage.set('people:' + app.pathId, Object.fromEntries(Object.entries(app.people).map(([id, p]) => [id, { n: p.n, u: p.u }])));
    app.partnerName = th.thread_title || Object.values(app.people).map((p) => p.n || p.u).filter(Boolean).join(', ') || 'grupo';
  }
  const personName = (id) => {
    const p = app.people[id];
    return (p && (p.n || p.u)) || 'Alguém';
  };
  // Foto redonda da pessoa (ou a inicial, sem foto).
  function avatar(id) {
    const p = app.people[id] || {};
    const el = h('span', { class: 'iba-av', title: personName(id) }, personName(id).slice(0, 1).toUpperCase());
    if (p.pic) {
      const img = h('img', { src: p.pic, alt: '' });
      img.addEventListener('error', () => img.remove());
      el.append(img);
    }
    return el;
  }

  /* =====================================================================
   * CLASSIFICAÇÃO E AGRUPAMENTO
   * ===================================================================== */
  function classify(src, m) {
    const ct = String(m.content_type || '');
    const c = deref(src, m, 'content');
    const ctn = (c && c.__typename) || '';
    if (/AdminText/.test(ctn) || /_XMAT$|ADMIN|ACTION_LOG/.test(ct)) return { kind: 'system' };
    if (m.tombstone_reason) return { kind: 'system' };

    const x = c && deref(src, c, 'xma');
    if (x) {
      const xt = x.__typename || '';
      const url = x.target_url || '';
      const author = String(x.header_title_text || '');
      const eyebrow = String(x.eyebrow_text || '');
      if (/ExpiredPlaceholder/.test(xt)) return { kind: 'story', unav: true, note: 'Story expirado' };
      if (/Placeholder/.test(xt)) return { kind: 'indisponivel', unav: true, note: String(x.title_text || 'Mensagem indisponível') };
      let u = null;
      try {
        if (url) u = new URL(url, 'https://www.instagram.com');
      } catch (e) {
        /* url inválida */
      }
      if (/STORY/.test(ct) || /story/i.test(eyebrow) || (u && /\/stories\//.test(u.pathname))) return { kind: 'story', author };
      if (u) {
        if (!/(^|\.)instagram\.com$/i.test(u.hostname)) return { kind: 'link', author: u.hostname.replace(/^www\./, '') };
        const [seg = '', code = ''] = u.pathname.split('/').filter(Boolean);
        if (seg === 'reel' || seg === 'reels') return { kind: 'reel', author, code };
        if (seg === 'p' || seg === 'tv') return { kind: 'post', author, code };
        return { kind: 'outro', author: author || seg };
      }
      if (/Portrait/.test(xt)) return { kind: 'reel', author };
      return { kind: 'outro', author };
    }
    if (/Audio/i.test(ctn) || /AUDIO/.test(ct)) return { kind: 'audio' };
    if (/Sticker|Gif|Animated/i.test(ctn) || /STICKER|GIF|ANIMATED/.test(ct)) return { kind: 'system' }; // GIFs ficam fora
    const raven = /Raven/i.test(ctn) || /RAVEN/.test(ct);
    if (/Video/i.test(ctn) || /VIDEO/.test(ct)) return { kind: 'video', note: raven ? 'Visualização única' : '' };
    if (/Image|Photo|Media/i.test(ctn) || /IMAGE|PHOTO|MEDIA/.test(ct)) {
      const atts = derefAll(src, c, 'attachments');
      if (atts.length && atts.every((a) => /Video/i.test(a.__typename || ''))) return { kind: 'video', note: raven ? 'Visualização única' : '' };
      return { kind: 'foto', note: raven ? 'Visualização única' : '' };
    }
    if (/Text/.test(ctn) || ct === 'TEXT') {
      const t = String((c && c.text_body) || m.text_body || '');
      const um = t.match(/https?:\/\/[^\s]+/);
      if (um && um[0].length >= t.trim().length * 0.6) {
        let host = '';
        try {
          host = new URL(um[0]).hostname.replace(/^www\./, '');
        } catch (e) {
          /* ignore */
        }
        if (!/instagram\.com$/i.test(host)) return { kind: 'link', author: host, text: t };
      }
      return { kind: 'texto', text: t };
    }
    return { kind: 'outro' };
  }

  function myReaction(src, m, me) {
    for (const key of ['reactions', 'msg_reactions']) {
      for (const r of derefAll(src, m, key)) {
        const sender = r.sender_fbid != null ? String(r.sender_fbid) : String((r.sender && r.sender.__ref) || '');
        // só valores que são emoji (o Instagram às vezes tem registros intermediários com outro formato)
        if ((sender === me || sender.endsWith(':' + me)) && r.reaction && /[^\x00-\x7F]/.test(r.reaction)) return r.reaction;
      }
    }
    return '';
  }

  function newItem(id, ts, cl) {
    return {
      id,
      ts,
      lastTs: ts,
      type: cl.kind,
      author: cl.author || '',
      unav: !!cl.unav,
      note: cl.note || '',
      text: cl.text ? String(cl.text).slice(0, 200) : '',
      code: cl.code || '', // código do post/reel (/p/<code>/), pra reconhecer o item no visualizador
      att: [],
      mids: [id],
      handled: '',
      react: '', // minha reação na mensagem principal
      replies: [], // textos das minhas respostas ('' = resposta sem texto)
    };
  }

  // Monta os itens (compartilhamentos dela + o que vier grudado) a partir das mensagens carregadas.
  const ITEM_RULE = 2; // aumentar quando mudar como buildItems separa os itens (as filas salvas são relidas)
  function buildItems(t) {
    const { src, nodes, me, group } = t;
    const items = [];
    // último item aberto (que ainda recebe textos e áudios). Em grupo, um por pessoa: o texto de alguém
    // não gruda no compartilhamento de outra pessoa
    const opens = {};
    const byMsg = new Map();
    const replied = new Set();
    for (const m of nodes) if (me && String(m.sender_fbid) === me && m.replied_to_message_id) replied.add(m.replied_to_message_id);

    const others = new Set(); // comentários de outra pessoa num item: responder ou reagir a eles não trata o item
    const closeAll = () => Object.keys(opens).forEach((k) => delete opens[k]);
    for (const m of nodes) {
      const by = group ? String(m.sender_fbid) : '';
      const create = (id, ts, cl) => {
        const it = newItem(id, ts, cl);
        if (by) it.by = by;
        items.push(it);
        opens[by] = it;
        return it;
      };
      const id = msgIdOf(m);
      const ts = +m.timestamp_ms;
      if (!id || !ts) continue;
      const cl = classify(src, m);
      if (cl.kind === 'system') continue;
      const mine = me && String(m.sender_fbid) === me;
      // resposta minha a uma mensagem de um item: guarda o texto no item (aparece no cartão com ↩)
      const repliedItem = mine && m.replied_to_message_id && !others.has(m.replied_to_message_id) && byMsg.get(m.replied_to_message_id);
      if (repliedItem) {
        repliedItem.replies.push(cl.kind === 'texto' || cl.text ? String(cl.text || '').slice(0, 200) : '');
        closeAll();
        continue;
      }
      if (mine && !TEST_MINE) {
        closeAll(); // mensagem minha no meio: os textos seguintes já não são sobre o item
        continue;
      }
      let item;
      const open = opens[by];
      if (!TYPES[cl.kind].attach) item = create(id, ts, cl);
      else {
        let target = null;
        const rt = m.replied_to_message_id && byMsg.get(m.replied_to_message_id);
        if (rt) {
          if (!TYPES[rt.type].attach) target = rt; // resposta dela a um compartilhamento dela
        } else if (!m.replied_to_message_id && open && ts - open.lastTs <= CONFIG.GROUP_WINDOW_MS) target = open;
        if (target) {
          const a = [cl.kind, String(cl.text || '').slice(0, 200)];
          if (by && by !== target.by) a.push(by); // resposta de outra pessoa do grupo ao item
          target.att.push(a);
          target.mids.push(id);
          if (target === open) open.lastTs = ts;
          item = target;
        } else item = create(id, ts, cl);
      }
      byMsg.set(id, item);
      if (by && by !== item.by) {
        others.add(id);
        continue;
      }
      const r = me ? myReaction(src, m, me) : '';
      if (r && id === item.id) item.react = r; // reação minha na mensagem principal (a barra de reações age nela)
      if (r) item.handled = `Você reagiu ${r}`;
      else if (replied.has(id) && !item.handled) item.handled = 'Você respondeu';
    }
    return items;
  }

  // Junta o que veio do store com o índice salvo (que cobre o que o Instagram já descarregou).
  function mergeIndex(fresh, t) {
    const items = app.items;
    const cutoff = t.hasMore ? t.oldestTs + CONFIG.GROUP_WINDOW_MS * 2 : -Infinity;
    const freshIds = new Set(fresh.map((i) => i.id));
    const attached = new Set();
    for (const i of fresh) for (const x of i.mids.slice(1)) attached.add(x);
    let changed = false;
    for (const [id, old] of items) {
      if ((old.ts >= cutoff && !freshIds.has(id)) || attached.has(id)) {
        items.delete(id);
        changed = true;
      }
    }
    for (const it of fresh) {
      const old = items.get(it.id);
      if (old && it.ts < cutoff) {
        if (it.handled && !old.handled) {
          old.handled = it.handled;
          changed = true;
        }
        continue;
      }
      if (!old || JSON.stringify(old) !== JSON.stringify(it)) {
        items.set(it.id, it);
        changed = true;
      }
    }
    if (changed) {
      app.msgToItem = new Map();
      for (const it of items.values()) for (const m of it.mids) app.msgToItem.set(m, it);
      app.sorted = [...items.values()].sort((a, b) => a.ts - b.ts);
    }
    return changed;
  }

  /* =====================================================================
   * ESTADO DO APP
   * ===================================================================== */
  const app = {
    pathId: null, // id na URL (chave do progresso salvo)
    threadFbid: null, // id interno da conversa
    pathChangedAt: 0,
    st: null,
    items: new Map(),
    sorted: [],
    msgToItem: new Map(),
    partnerName: '', // nome da outra pessoa ou, em grupo, do grupo
    isGroup: false,
    people: {}, // grupo: id → {n, u, pic} (ver readGroup)
    view: 'hidden', // hidden | pill | setup | preview | main
    previewItem: null,
    previewNote: '',
    picking: false,
    loading: null,
    cancelLoad: false,
    located: null,
    test: TEST_N, // > 0 = modo de teste nesta aba
    phonePlayer: false, // celular: player de reels do Instagram aberto por cima da conversa, num item da fila
    playerItemId: null, // item da fila aberto nesse player
    playerBusy: false, // trocando de item no player (fecha, pula, reabre)
    playerExpanded: false, // mini-barra do player (ou da página do post) aberta; sempre começa recolhida
    postVisit: null, // celular: {pathId, itemId, target} do post da fila aberto na página dele (/p/…)
    returnVisit: null, // o postVisit da volta à conversa (resume usa pra decidir onde parar)
    postBusy: false, // saindo da página do post pela mini-barra (voltando à conversa)
    playerHandled: false, // o item já estava respondido/reagido quando o player abriu (pro "Avançar sozinho")
    lastTap: null, // {id, at}: última mensagem tocada (é ela que o player abre)
    ownReply: null, // {target, name, label, thumb}: barra "Respondendo a…" do "Responder sem pular" aberta
    ownSending: false, // enviando a resposta da nossa barra (véu na tela, teclado parado)
    viewerActive: false, // visualizador do Instagram aberto sobre a conversa
    viewerFlag: false, // o visualizador foi aberto pelo script
    viewerItemId: null,
    viewerBusy: false,
    viewerPendingUntil: 0, // URL de visualizador já mudou, modal ainda abrindo
    busyEl: null, // véu de carregamento do visualizador
    busyLabel: null,
    fastTimer: 0,
    jumpToken: 0,
    awaiting: false, // conversa aberta com fila: esperando o "Retomar de onde parou"
    resuming: false, // retomando: carregando o histórico até o item
    resumeId: 0, // muda a cada retomada ou pulo pedido (uma retomada em andamento para se mudar)
    userScrolledAt: 0,
    sc: null,
    prefs: storage.get('prefs', { pos: null, collapsed: false, open: { filters: false, options: false } }),
    statusEl: null,
    statusText: '',
    statusPct: null,
    statusTimer: 0,
    lastSig: '',
  };
  pageWindow.__IBA = app; // para depuração no console
  // a seção "Opções" sempre começa recolhida (dá pra abrir; só não é lembrado entre carregamentos)
  app.prefs.open = Object.assign({ filters: false }, app.prefs.open, { options: false });

  function saveState() {
    // na página de um post da fila (celular) a conversa não está na tela, mas o estado ainda é dela
    const pathId = app.pathId || (app.view === 'post' && app.postVisit ? app.postVisit.pathId : null);
    if (!pathId || !app.st) return;
    const changed = stampChanges(app.st);
    storage.set('state:' + pathId, app.st);
    if (changed) scheduleSync(2000);
  }
  let saveItemsTimer = 0;
  const saveItems = () => {
    clearTimeout(saveItemsTimer);
    saveItemsTimer = setTimeout(() => app.pathId && storage.set('items:' + app.pathId, app.sorted), 400);
  };
  const savePrefs = () => storage.set('prefs', app.prefs);

  /* =====================================================================
   * SINCRONIZAÇÃO ENTRE APARELHOS (Gist secreto no GitHub do usuário)
   * O progresso de cada conversa (início, marcações, filtros e opções) vai pra um arquivo JSON num
   * Gist secreto. Só IDs de mensagem e horários: nada do conteúdo das mensagens. Cada marcação guarda
   * a hora em que foi feita; ao juntar dois aparelhos, vale a mais recente. O token (só com permissão
   * de Gist) fica no armazenamento da extensão, não no do Instagram.
   * As requisições passam pela extensão (GM_xmlhttpRequest): o Instagram bloqueia fetch pra outros sites.
   * ===================================================================== */
  const SYNC = {
    file: TEST_N ? 'instagram-backlog.test.json' : 'instagram-backlog.json',
    files: ['instagram-backlog.json', 'instagram-backlog.test.json'],
    desc: 'Instagram Backlog Assistant — sincronização (não editar à mão)',
    api: 'https://api.github.com',
    tokenUrl: 'https://github.com/settings/tokens/new?scopes=gist&description=Instagram%20Backlog%20Assistant',
    keys: ['startTs', 'startConfirmed', 'startAt', 'settings', 'settingsAt', 'manual', 'manualAt', 'resetAt'],
  };
  /* global GM_xmlhttpRequest, GM_getValue, GM_setValue, GM */
  const gmApi = {
    xhr:
      typeof GM_xmlhttpRequest === 'function'
        ? GM_xmlhttpRequest
        : typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function'
          ? (o) => GM.xmlHttpRequest(o)
          : null,
    async get(k, d) {
      try {
        if (typeof GM_getValue === 'function') return GM_getValue(k, d);
        if (typeof GM !== 'undefined' && GM && GM.getValue) return await GM.getValue(k, d);
      } catch (e) {
        /* sem armazenamento da extensão */
      }
      return d;
    },
    async set(k, v) {
      try {
        if (typeof GM_setValue === 'function') return GM_setValue(k, v);
        if (typeof GM !== 'undefined' && GM && GM.setValue) return await GM.setValue(k, v);
      } catch (e) {
        /* sem armazenamento da extensão */
      }
    },
  };
  // decided: lado escolhido no aviso de conflito, por conversa · pending: conversas em conflito na última
  // sincronização (não enviam nem recebem) · deferred: "decidir depois", só não pergunta (até recarregar)
  const sync = { token: '', gistId: '', user: '', running: null, again: false, timer: 0, lastAt: 0, error: '', statusEl: null, setupEl: null, decided: {}, pending: {}, deferred: {} };
  (async () => {
    sync.token = (await gmApi.get('syncToken', '')) || '';
    sync.gistId = (await gmApi.get('syncGist', '')) || '';
    sync.user = (await gmApi.get('syncUser', '')) || '';
    if (sync.token) scheduleSync(500);
  })();

  // JSON com as chaves em ordem: comparar dois estados sem depender da ordem dos campos.
  const canon = (v) =>
    JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x).sort().reduce((o, key) => ((o[key] = x[key]), o), {}) : x));
  const syncPart = (st) => Object.fromEntries(SYNC.keys.filter((k) => st && st[k] !== undefined && st[k] !== null).map((k) => [k, st[k]]));

  // Hora de cada mudança: compara o estado com a última versão salva (ou carregada) desta conversa.
  let stSnap = null;
  const snapOf = (st) => ({ manual: Object.assign({}, st.manual), settings: JSON.stringify(st.settings), start: `${st.startTs}|${st.startConfirmed}` });
  function stampChanges(st) {
    const now = Date.now();
    const prev = stSnap || { manual: {}, settings: null, start: null };
    let changed = false;
    st.manualAt = st.manualAt || {};
    for (const id of new Set([...Object.keys(prev.manual), ...Object.keys(st.manual)])) {
      if (prev.manual[id] !== st.manual[id]) {
        st.manualAt[id] = now;
        changed = true;
      }
    }
    if (JSON.stringify(st.settings) !== prev.settings) {
      st.settingsAt = now;
      changed = true;
    }
    if (`${st.startTs}|${st.startConfirmed}` !== prev.start) {
      st.startAt = now;
      changed = true;
    }
    stSnap = snapOf(st);
    return changed;
  }

  // Junta o progresso de dois aparelhos. Em cada parte vale a mudança mais recente; empatado (dados
  // de antes da sincronização, sem hora), vale o lado que tem o dado. "Zerar" apaga tudo que é anterior.
  function mergeThread(L, R) {
    const out = {};
    const resetAt = Math.max(L.resetAt || 0, R.resetAt || 0);
    const newer = (ka, has) => ((R[ka] || 0) > (L[ka] || 0) ? R : (L[ka] || 0) > (R[ka] || 0) ? L : has(L) ? L : R);
    // um início confirmado vence um não confirmado (ex.: aparelho novo, ainda na tela de configurar), a não
    // ser que o lado sem início tenha zerado a fila depois que o outro confirmou o dele
    let S;
    if (!!L.startConfirmed !== !!R.startConfirmed) {
      const conf = L.startConfirmed ? L : R;
      const unc = conf === L ? R : L;
      S = (unc.resetAt || 0) > (conf.startAt || 0) ? unc : conf;
    } else S = newer('startAt', (x) => x.startConfirmed);
    if (S.startTs != null) out.startTs = S.startTs;
    if (S.startConfirmed) out.startConfirmed = true;
    if (L.startAt || R.startAt) out.startAt = Math.max(L.startAt || 0, R.startAt || 0);
    const T = newer('settingsAt', (x) => !!x.settings);
    if (T.settings) out.settings = T.settings;
    if (L.settingsAt || R.settingsAt) out.settingsAt = Math.max(L.settingsAt || 0, R.settingsAt || 0);
    out.manual = {};
    out.manualAt = {};
    const lm = L.manual || {};
    const rm = R.manual || {};
    const la = L.manualAt || {};
    const ra = R.manualAt || {};
    for (const id of new Set([...Object.keys(lm), ...Object.keys(la), ...Object.keys(rm), ...Object.keys(ra)])) {
      const ta = la[id] || 0;
      const tb = ra[id] || 0;
      const ts = Math.max(ta, tb);
      if (resetAt && ts <= resetAt) continue;
      const v = tb > ta ? rm[id] : ta > tb ? lm[id] : lm[id] !== undefined ? lm[id] : rm[id];
      if (v) out.manual[id] = v;
      if (ts) out.manualAt[id] = ts; // sem valor e com hora = desmarcado (vale contra o outro aparelho)
    }
    if (resetAt) out.resetAt = resetAt;
    return out;
  }

  function gh(method, path, body) {
    return new Promise((resolve, reject) => {
      gmApi.xhr({
        method,
        url: SYNC.api + path,
        headers: Object.assign(
          { Authorization: `Bearer ${sync.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
          body ? { 'Content-Type': 'application/json' } : {}
        ),
        data: body ? JSON.stringify(body) : undefined,
        timeout: 20000,
        onload: (r) => {
          let json = null;
          try {
            json = JSON.parse(r.responseText);
          } catch (e) {
            /* resposta sem JSON */
          }
          resolve({ status: r.status, json });
        },
        onerror: () => reject(new Error('sem conexão com o GitHub')),
        ontimeout: () => reject(new Error('o GitHub demorou demais pra responder')),
      });
    });
  }
  const httpError = (r) => new Error(r.status === 401 ? 'token inválido ou expirado' : r.status === 403 ? 'o token não tem permissão de Gist' : `GitHub respondeu ${r.status}`);

  async function findGist() {
    const r = await gh('GET', '/gists?per_page=100');
    if (r.status !== 200) throw httpError(r);
    const g = (r.json || []).find((x) => x.description === SYNC.desc || SYNC.files.some((f) => x.files && x.files[f]));
    sync.gistId = g ? g.id : '';
    if (sync.gistId) await gmApi.set('syncGist', sync.gistId);
  }
  async function readRemote() {
    if (!sync.gistId) await findGist();
    if (!sync.gistId) return null;
    const r = await gh('GET', `/gists/${sync.gistId}`);
    if (r.status === 404) {
      sync.gistId = '';
      await gmApi.set('syncGist', '');
      return null;
    }
    if (r.status !== 200) throw httpError(r);
    const f = r.json && r.json.files && r.json.files[SYNC.file];
    if (!f) return null;
    let content = f.content;
    if (f.truncated && f.raw_url) {
      content = await new Promise((resolve, reject) =>
        gmApi.xhr({ method: 'GET', url: f.raw_url, timeout: 20000, onload: (x) => resolve(x.responseText), onerror: () => reject(new Error('sem conexão com o GitHub')) })
      );
    }
    return JSON.parse(content);
  }
  async function writeRemote(doc) {
    const files = { [SYNC.file]: { content: JSON.stringify(doc) } };
    if (sync.gistId) {
      const r = await gh('PATCH', `/gists/${sync.gistId}`, { files });
      if (r.status !== 200) throw httpError(r);
      return;
    }
    const r = await gh('POST', '/gists', { description: SYNC.desc, public: false, files });
    if (r.status !== 201) throw httpError(r);
    sync.gistId = r.json.id;
    await gmApi.set('syncGist', sync.gistId);
  }
  const localThreadIds = () => {
    const pre = STORE_PREFIX + 'state:';
    const ids = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(pre)) ids.push(k.slice(pre.length));
    }
    return ids;
  };
  // Início confirmado de um estado ('' = sem fila) e a "base": o início combinado com a nuvem na última
  // sincronização desta conversa (fica só no aparelho). Comparando os dois lados com a base, dá pra saber
  // qual deles mudou.
  const startKey = (x) => (x && x.startConfirmed && x.startTs != null ? String(x.startTs) : '');
  const localStateOf = (id) => (id === app.pathId && app.st ? app.st : storage.get('state:' + id, null));
  const baseOf = (id) => {
    const st = localStateOf(id);
    return st ? st.syncBase : undefined;
  };
  function setBase(id, M) {
    const st = localStateOf(id);
    if (!st || st.syncBase === startKey(M)) return;
    st.syncBase = startKey(M);
    storage.set('state:' + id, st);
  }
  // Os dois aparelhos mudaram o início da fila desta conversa: pergunta qual progresso manter.
  function showSyncConflict(c) {
    if (document.getElementById('iba-confirm')) return;
    const name = openThreadTitle() || 'esta conversa';
    // mesma conta do painel (inclui respondidos/reagidos); se a fila ainda não foi toda lida neste
    // aparelho, só dá pra contar o que foi marcado à mão
    const progress = (x) => {
      const manual = x.manual || {};
      const cover = coverOf();
      if (!cover || cover.from > x.startTs) return `${plural(Object.values(manual).filter((v) => v === 'd').length, 'item marcado', 'itens marcados')} à mão`;
      const s = normalizeState({ settings: x.settings }).settings;
      const items = app.sorted.filter((it) => it.ts >= x.startTs && s.types[it.type] && !(s.hideExpired && it.type === 'story' && it.unav) && !personOff(s, it));
      const done = items.filter((it) => manual[it.id] === 'd' || (manual[it.id] !== 'p' && s.autoDone && it.handled)).length;
      return `${done} de ${items.length} feitos`;
    };
    const when = (x) => Math.max(x.startAt || 0, x.settingsAt || 0, ...Object.values(x.manualAt || {}));
    const fmtWhen = (t) => (t ? new Date(t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
    const side = (title, x) =>
      h(
        'div',
        { class: 'iba-sync-side' },
        h('b', null, title),
        h('div', null, `Início: ${x.startTs ? fmtDay.format(x.startTs) : '—'}`),
        h('div', null, progress(x)),
        h('div', null, `Última mudança: ${fmtWhen(when(x))}`)
      );
    const close = () => ov.remove();
    const pick = (choice) => {
      close();
      sync.decided[c.id] = choice;
      runSync();
    };
    const ov = h(
      'div',
      { id: 'iba-confirm' },
      h(
        'div',
        { class: 'iba-confirm-box', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Progresso diferente' },
        h('div', { class: 'iba-h' }, 'Qual progresso manter?'),
        h('p', { class: 'iba-p' }, 'A fila de ', h('b', null, name), ' está diferente neste aparelho e na nuvem. O lado escolhido substitui o outro por inteiro.'),
        h('div', { class: 'iba-sync-sides' }, side('Na nuvem', c.R), side('Neste aparelho', c.L)),
        h(
          'div',
          { class: 'iba-row' },
          h('button', { class: 'iba-btn primary', onclick: () => pick('cloud') }, 'Usar o da nuvem'),
          h('button', { class: 'iba-btn', onclick: () => pick('local') }, 'Usar o deste aparelho')
        ),
        h(
          'div',
          { class: 'iba-row' },
          h('button', { class: 'iba-btn sm', title: 'Não sincroniza esta conversa até recarregar a página ou usar "Sincronizar agora"', onclick: () => ((sync.deferred[c.id] = true), close(), paintSync()) }, 'Decidir depois')
        )
      )
    );
    for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'click']) ov.addEventListener(type, (e) => e.stopPropagation());
    document.body.appendChild(ov);
  }
  // Grava no aparelho o resultado da junção. Na conversa aberta, atualiza a tela (e, se a fila
  // chegou agora de outro aparelho, já abre o painel nela).
  function applyMerged(id, M) {
    if (id !== app.pathId) {
      storage.set('state:' + id, normalizeState(Object.assign(storage.get('state:' + id, null) || {}, M)));
      return;
    }
    const was = app.st;
    const wasConfirmed = !!(was && was.startConfirmed);
    const wasStart = startKey(was);
    app.st = normalizeState(Object.assign(was || {}, M));
    if (!M.resetAt) delete app.st.resetAt;
    storage.set('state:' + id, app.st);
    stSnap = snapOf(app.st);
    if (!wasConfirmed && app.st.startConfirmed && (app.view === 'pill' || app.view === 'setup')) {
      // na tela de configurar (token recém-colado): lê a fila já. Só aberta: espera o botão de retomar
      const fromSetup = app.view === 'setup';
      app.view = 'main';
      if (fromSetup) resume(); // antes de desenhar: o painel já nasce em "Lendo a fila…"
      else app.awaiting = true;
      render();
      return;
    }
    if (wasConfirmed && !app.st.startConfirmed) app.view = 'pill';
    render();
    ensureHighlight();
    // o início da fila mudou em outro aparelho: lê o que faltar e vai pro primeiro pendente dela
    if (app.view === 'main' && !app.awaiting && startKey(app.st) !== wasStart) resume();
  }
  async function runSync() {
    if (!sync.token || !gmApi.xhr) return;
    if (sync.running) {
      sync.again = true;
      return;
    }
    clearTimeout(sync.timer);
    sync.running = (async () => {
      try {
        const remote = await readRemote();
        const threads = (remote && remote.threads) || {};
        const out = { v: 1, threads: {} };
        let remoteChanged = !remote;
        const conflicts = [];
        const pending = {};
        const afterWrite = [];
        for (const id of new Set([...localThreadIds(), ...Object.keys(threads)])) {
          let L = syncPart(id === app.pathId && app.st ? app.st : storage.get('state:' + id, null));
          let R = threads[id] || {};
          let M;
          const choice = sync.decided[id];
          const lk = startKey(L);
          const rk = startKey(R);
          if (choice) {
            // o usuário escolheu um dos lados: vale ele inteiro (como a nuvem de saves de jogo)
            // (a escolha pelo aparelho só é esquecida depois de chegar na nuvem; se o envio falhar, tenta de novo)
            if (choice === 'cloud') delete sync.decided[id];
            else afterWrite.push(() => delete sync.decided[id]);
            M = choice === 'cloud' ? Object.assign({ manual: {}, manualAt: {} }, R) : Object.assign({}, L, { startAt: Date.now() });
          } else {
            if (lk && rk && lk !== rk) {
              // inícios diferentes: se só um lado mudou desde a última sincronização, vale ele; se os dois
              // mudaram (ou este aparelho nunca sincronizou esta conversa), pergunta qual manter
              const base = baseOf(id);
              if (base === lk) L = Object.assign({}, L, { startAt: 0 });
              else if (base === rk) R = Object.assign({}, R, { startAt: 0 });
              else {
                pending[id] = true;
                if (!sync.deferred[id]) conflicts.push({ id, L, R });
                out.threads[id] = threads[id];
                continue;
              }
            }
            M = mergeThread(L, R);
          }
          out.threads[id] = M;
          if (canon(M) !== canon(threads[id] || {})) remoteChanged = true;
          if (canon(M) !== canon(L)) applyMerged(id, M);
          // a base é o que a nuvem tem: se o início ainda vai ser enviado, só vale depois que o envio der certo
          // (senão, com o envio falho, a próxima sincronização acharia que foi a nuvem que mudou)
          if (startKey(M) === rk) setBase(id, M);
          else afterWrite.push(() => setBase(id, M));
        }
        if (remoteChanged) {
          out.updated = Date.now();
          await writeRemote(out);
        }
        for (const fn of afterWrite) fn();
        sync.pending = pending;
        sync.lastAt = Date.now();
        sync.error = '';
        // só pergunta sobre a conversa aberta; as outras ficam como estão até serem abertas
        const conflict = conflicts.find((c) => c.id === app.pathId);
        if (conflict) showSyncConflict(conflict);
      } catch (e) {
        sync.error = e.message || String(e);
        log('Sincronização falhou:', sync.error);
      } finally {
        sync.running = null;
        paintSync();
        if (sync.again) {
          sync.again = false;
          scheduleSync(300);
        }
      }
    })();
    paintSync(); // "Sincronizando…"
    return sync.running;
  }
  function scheduleSync(ms) {
    if (!sync.token || !gmApi.xhr) return;
    clearTimeout(sync.timer);
    sync.timer = setTimeout(runSync, ms);
  }
  // Busca o que o outro aparelho fez ao voltar pra aba (e a cada 2 min com ela aberta); ao sair
  // dela (trocar de app no celular, fechar), envia o que estiver pendente na hora.
  document.addEventListener('visibilitychange', () => scheduleSync(document.visibilityState === 'visible' ? 300 : 0));
  setInterval(() => document.visibilityState === 'visible' && scheduleSync(0), 2 * 60 * 1000);

  async function connectSync(token) {
    token = String(token || '').trim();
    if (!token) return;
    sync.token = token;
    sync.error = '';
    try {
      const r = await gh('GET', '/user');
      if (r.status !== 200) throw httpError(r);
      sync.user = (r.json && r.json.login) || '';
      sync.gistId = '';
      await gmApi.set('syncToken', token);
      await gmApi.set('syncUser', sync.user);
      await gmApi.set('syncGist', '');
      setStatus('Sincronização ligada.', null, 3000);
      render();
      await runSync();
    } catch (e) {
      sync.token = '';
      setStatus(`Não foi possível conectar: ${e.message}.`, null, 6000);
      render();
    }
  }
  async function disconnectSync() {
    sync.token = '';
    sync.user = '';
    sync.gistId = '';
    sync.error = '';
    clearTimeout(sync.timer);
    await gmApi.set('syncToken', '');
    await gmApi.set('syncUser', '');
    await gmApi.set('syncGist', '');
    setStatus('Sincronização desligada neste aparelho.', null, 3500);
    render();
  }
  function syncStatusText() {
    if (sync.running) return 'Sincronizando…';
    if (sync.error) return `⚠️ ${sync.error}`;
    if (sync.pending[app.pathId]) return '⏸ Conversa em conflito: falta escolher o progresso';
    if (sync.lastAt) return `Sincronizado às ${new Date(sync.lastAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`;
    return 'Aguardando a primeira sincronização';
  }
  // Nome das conversas já abertas neste aparelho (não vai pra nuvem): serve pra dizer quais estão em conflito.
  function rememberName() {
    if (!app.pathId || !app.partnerName) return;
    const names = storage.get('names', {});
    if (names[app.pathId] === app.partnerName) return;
    names[app.pathId] = app.partnerName;
    storage.set('names', names);
  }
  // Na tela de configurar, já conectado: diz o que se sabe da nuvem sobre esta conversa.
  function paintSetupSync() {
    const el = sync.setupEl;
    if (!el) return;
    el.textContent = '';
    if (sync.error) el.append(h('span', null, `⚠️ ${sync.error}`), h('button', { class: 'iba-btn sm', onclick: () => runSync() }, 'Tentar de novo'));
    else if (sync.lastAt) el.append(h('span', null, 'Sincronização ligada. Esta conversa ainda não tem fila na nuvem.'));
    else el.append(miniSpin(), h('span', null, 'Procurando a fila na nuvem…'));
  }
  function paintSync() {
    paintSetupSync();
    const el = sync.statusEl;
    if (!el) return;
    el.textContent = syncStatusText();
    const others = Object.keys(sync.pending).filter((id) => id !== app.pathId);
    if (!others.length || sync.running || sync.error) return;
    const names = storage.get('names', {});
    el.append(h('br'), 'Em conflito: ');
    others.forEach((id, i) =>
      el.append(i ? ', ' : '', h('a', { href: `/direct/t/${id}/${location.search}`, title: 'Abrir a conversa e escolher qual progresso manter' }, names[id] || 'outra conversa'))
    );
  }
  // Seção "Sincronização" dentro de Opções.
  function syncSection() {
    const box = h('div', { class: 'iba-sync' }, h('div', { class: 'iba-sync-t' }, 'Sincronizar entre aparelhos'));
    if (!gmApi.xhr) {
      box.append(h('small', null, 'Indisponível neste gerenciador de scripts (falta GM_xmlhttpRequest).'));
      return box;
    }
    if (!sync.token) {
      const input = h('input', { type: 'password', class: 'iba-sync-in', placeholder: 'Cole o token aqui', autocomplete: 'off' });
      input.addEventListener('keydown', (e) => e.key === 'Enter' && connectSync(input.value));
      box.append(
        h(
          'small',
          null,
          'Guarda o progresso num Gist secreto do seu GitHub (só IDs e horários). Crie um token só com permissão de Gist e cole aqui, uma vez em cada aparelho. ',
          h('a', { href: SYNC.tokenUrl, target: '_blank', rel: 'noopener' }, 'Criar token')
        ),
        h('div', { class: 'iba-row' }, input, h('button', { class: 'iba-btn sm', onclick: () => connectSync(input.value) }, 'Conectar'))
      );
      return box;
    }
    sync.statusEl = h('small', { class: 'iba-sync-st' });
    paintSync();
    box.append(
      h('small', null, `Conectado${sync.user ? ' como @' + sync.user : ''}.`),
      sync.statusEl,
      h(
        'div',
        { class: 'iba-row' },
        h('button', { class: 'iba-btn sm', onclick: () => (delete sync.deferred[app.pathId], runSync()) }, '⟳ Sincronizar agora'),
        h('button', { class: 'iba-btn sm', onclick: disconnectSync }, 'Desconectar')
      )
    );
    return box;
  }

  function isDone(it) {
    const m = app.st.manual[it.id];
    if (m === 'd') return true;
    if (m === 'p') return false;
    return !!(app.st.settings.autoDone && it.handled);
  }
  function eligible(it) {
    const s = app.st.settings;
    if (!s.types[it.type]) return false;
    if (s.hideExpired && it.type === 'story' && it.unav) return false;
    return !personOff(s, it);
  }
  // Grupo: pessoa desligada no filtro (settings.peopleOff: id → true).
  const personOff = (s, it) => !!(it.by && s.peopleOff && s.peopleOff[it.by]);
  function queue() {
    if (!app.st || app.st.startTs == null) return [];
    return app.sorted.filter((it) => it.ts >= app.st.startTs && eligible(it));
  }
  function currentItem(q = queue()) {
    if (!q.length) return null;
    let it = q.find((x) => x.id === app.st.currentId);
    if (!it) {
      const ref = app.items.get(app.st.currentId);
      const fromTs = ref ? ref.ts : -Infinity;
      it = q.find((x) => x.ts >= fromTs && !isDone(x)) || q.find((x) => !isDone(x)) || q[q.length - 1];
      app.st.currentId = it.id;
    }
    return it;
  }

  /* =====================================================================
   * ROLAGEM, CARREGAMENTO DO HISTÓRICO E PULO
   * ===================================================================== */
  function scroller() {
    // o Instagram troca o contêiner de rolagem (ex.: ao entrar no modo "Responder") e deixa o antigo oculto
    if (app.sc && app.sc.isConnected && app.sc.clientHeight > 0) return app.sc;
    app.sc = null;
    for (const a of visibleMessages().slice(0, 3)) {
      for (let el = a.parentElement; el && el !== document.body; el = el.parentElement) {
        const s = getComputedStyle(el);
        if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 10) return (app.sc = el);
      }
    }
    return null;
  }
  const isReversed = (sc) => getComputedStyle(sc).flexDirection === 'column-reverse';
  function scrollToOldest(sc) {
    sc.scrollTop = isReversed(sc) ? -sc.scrollHeight : 0;
    sc.dispatchEvent(new Event('scroll'));
  }

  // Pede a página anterior (20 mensagens, o máximo que o servidor entrega) com a mesma consulta que o
  // Instagram faz ao rolar. As mensagens entram na lista da conversa sem rolar nada. false = indisponível
  // ou falhou.
  function fetchOlder() {
    const R = igRequire('relay-runtime');
    const query = igRequire('IGDMessageListOffMsysQuery.graphql');
    const env = relayEnv();
    const src = relaySource();
    const th = src && app.threadFbid && src.get(RELAY.threadPrefix + app.threadFbid);
    const key = th && Object.keys(th).find((k) => k.startsWith(RELAY.messagesConnectionPrefix));
    const conn = key && deref(src, th, key);
    const pi = conn && deref(src, conn, 'page_info');
    if (!R || typeof R.fetchQuery !== 'function' || !query || !env || !pi || !pi.end_cursor) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 8000);
      const end = (ok) => {
        clearTimeout(timer);
        resolve(ok);
      };
      try {
        R.fetchQuery(env, query, {
          id: app.threadFbid,
          after: pi.end_cursor,
          before: null,
          first: 20,
          last: null,
          newer_than_message_id: null,
          older_than_message_id: null,
        }).subscribe({ error: () => end(false), complete: () => end(true) });
      } catch (e) {
        end(false);
      }
    });
  }
  // Carrega mensagens anteriores a `untilTs` (ou até `stopWhen()` ser verdadeiro): pela consulta direta
  // ou, se ela não trouxer nada, rolando pro topo até o Instagram carregar.
  async function loadHistory(untilTs, label, stopWhen) {
    if (app.loading) return app.loading;
    app.cancelLoad = false;
    app.loading = (async () => {
      let lastN = -1;
      let stall = 0;
      while (!app.cancelLoad) {
        const t = readThread();
        if (!t) {
          await sleep(300);
          if (++stall > CONFIG.HISTORY_STALL_TRIES) break;
          continue;
        }
        refreshFrom(t);
        if (t.oldestTs <= untilTs || !t.hasMore || (stopWhen && stopWhen())) break;
        if (t.nodes.length === lastN) {
          if (++stall >= CONFIG.HISTORY_STALL_TRIES) {
            setStatus('⚠️ O Instagram parou de carregar mensagens antigas. Tente "Recarregar histórico".', null, 6000);
            break;
          }
        } else {
          stall = 0;
          lastN = t.nodes.length;
        }
        const span = Math.max(1, Date.now() - untilTs);
        const pct = isFinite(t.oldestTs) ? Math.min(0.99, (Date.now() - t.oldestTs) / span) : 0;
        setStatus(`${label}… ${isFinite(t.oldestTs) ? fmtDay.format(t.oldestTs) : ''} · ${t.nodes.length} mensagens`, stopWhen ? null : pct);
        if (!stall && (await fetchOlder())) {
          await sleep(20);
          continue;
        }
        if (app.cancelLoad) break;
        const sc = scroller();
        if (!sc) break;
        if (stall && stall % 4 === 0) {
          // cutucão: desce um pouco e volta, pra disparar o carregamento
          sc.scrollTop = isReversed(sc) ? -(sc.scrollHeight - sc.clientHeight - 400) : 400;
          await sleep(150);
        }
        scrollToOldest(sc);
        await sleep(CONFIG.HISTORY_STEP_MS);
      }
    })();
    paintStatus(); // o primeiro passo roda antes de app.loading existir: sem isto, faltariam o indicador e o "cancelar"
    try {
      await app.loading;
    } finally {
      app.loading = null;
      if (!app.statusTimer) setStatus('');
      render();
    }
  }

  function findRendered(sc, id) {
    for (const a of sc.querySelectorAll(SEL.message)) if (msgIdOfEl(a) === id && isShown(a)) return a;
    return null;
  }

  // Encontra a "linha" (div placeholder) correspondente ao índice da mensagem, mesmo fora da tela.
  function estimateRow(sc, t, idx) {
    const arts = visibleMessages(sc);
    if (!arts.length) return null;
    let rc = null;
    for (let a = arts[0]; a && a.parentElement && a.parentElement !== sc; a = a.parentElement) {
      if (a.parentElement.children.length >= Math.max(3, t.nodes.length * 0.5)) {
        rc = a.parentElement;
        break;
      }
    }
    if (!rc) return null;
    const rows = rc.children;
    const offs = [];
    for (const a of arts.slice(0, 40)) {
      const id = msgIdOfEl(a);
      const ni = id != null ? t.index.get(id) : undefined;
      if (ni == null) continue;
      let r = a;
      while (r && r.parentElement !== rc) r = r.parentElement;
      const ri = Array.prototype.indexOf.call(rows, r);
      if (ri >= 0) offs.push(ri - ni);
    }
    offs.sort((a, b) => a - b);
    const off = offs.length ? offs[offs.length >> 1] : rows.length - t.nodes.length;
    return rows[Math.min(rows.length - 1, Math.max(0, idx + off))] || null;
  }

  // Depois do pulo, o Instagram re-renderiza/desmonta as mensagens vizinhas e as alturas mudam,
  // o que faz a conversa "escorregar". Recentraliza até estabilizar (ou até o usuário rolar).
  async function holdPosition(sc, item, t, idx, token) {
    const startedAt = Date.now();
    let stable = 0;
    while (Date.now() - startedAt < 2000 && stable < 5) {
      await sleep(90);
      if (token !== app.jumpToken || app.userScrolledAt > startedAt) return;
      const e = findRendered(sc, item.id);
      if (!e) {
        stable = 0;
        const row = estimateRow(sc, t, idx);
        if (row) row.scrollIntoView({ block: 'center', behavior: 'instant' });
        continue;
      }
      const r = e.getBoundingClientRect();
      const v = visibleBox(sc);
      const tooTall = r.height > v.height - 40;
      const drift = tooTall ? r.top - (v.top + 20) : r.top + r.height / 2 - (v.top + v.height / 2);
      if (Math.abs(drift) > 24) {
        stable = 0;
        placeInView(sc, e);
      } else stable++;
    }
  }
  // Parte da conversa que dá pra ver: no celular, o painel em barra cobre a parte de baixo.
  function visibleBox(sc) {
    const s = sc.getBoundingClientRect();
    let bottom = s.bottom;
    const p = isPhone() && document.querySelector('#iba-root > .iba-panel');
    if (p) {
      const pr = p.getBoundingClientRect();
      if (pr.height && pr.top < bottom && pr.top > s.top + 80) bottom = pr.top;
    }
    return { top: s.top, height: bottom - s.top };
  }
  // Centraliza a mensagem na parte visível (ou mostra o começo dela, se for mais alta que a tela).
  function placeInView(sc, el) {
    const v = visibleBox(sc);
    const r = el.getBoundingClientRect();
    const want = r.height > v.height - 40 ? v.top + 20 : v.top + (v.height - r.height) / 2;
    sc.scrollTop += r.top - want;
  }
  // rolagem feita pelo usuário cancela o "segurar posição"
  for (const type of ['wheel', 'touchmove']) window.addEventListener(type, () => (app.userScrolledAt = Date.now()), { passive: true, capture: true });

  // Pulo instantâneo até um item, ou até qualquer mensagem ({id, ts}); carrega histórico se precisar.
  // track = false: não mexe no aviso "não encontrei o item atual" (pulo até mensagem avulsa).
  async function jumpTo(item, flash = true, track = true) {
    if (!item) return false;
    if (track) {
      // pulo pedido (item da lista, visualizador…): vale como ter retomado
      app.awaiting = false;
      app.resuming = false;
      app.resumeId++;
    }
    const token = ++app.jumpToken;
    const finish = (ok) => {
      if (track) app.located = ok;
      render();
      return ok;
    };
    let t = readThread();
    if (!t) return false;
    let idx = t.index.get(item.id);
    // (2ª volta: já havia uma leitura em andamento, até um item mais novo que este)
    for (let k = 0; k < 2 && idx == null && t && t.hasMore && item.ts < t.oldestTs + 1000; k++) {
      await loadHistory(item.ts - 1, 'Carregando até o item');
      if (token !== app.jumpToken) return false;
      if (app.cancelLoad) k = 2;
      t = readThread();
      idx = t && t.index.get(item.id);
    }
    if (idx == null) return finish(false);
    for (let attempt = 0; attempt < 12; attempt++) {
      if (token !== app.jumpToken) return false;
      const sc = scroller();
      if (!sc) {
        await sleep(200);
        continue;
      }
      const el = findRendered(sc, item.id);
      if (el) {
        placeInView(sc, el);
        ensureHighlight();
        await holdPosition(sc, item, t, idx, token);
        if (token !== app.jumpToken) return false;
        const el2 = findRendered(sc, item.id) || el;
        ensureHighlight();
        if (flash) {
          el2.setAttribute('data-iba-flash', '');
          setTimeout(() => el2.removeAttribute('data-iba-flash'), 1300);
        }
        return finish(true);
      }
      const row = estimateRow(sc, t, idx);
      if (row) {
        row.scrollIntoView({ block: 'center', behavior: 'instant' });
      } else {
        const frac = idx / Math.max(1, t.nodes.length - 1);
        const max = sc.scrollHeight - sc.clientHeight;
        sc.scrollTop = isReversed(sc) ? -(1 - frac) * max : frac * max;
      }
      await sleep(90 + attempt * 60);
      t = readThread() || t;
      idx = t.index.get(item.id) ?? idx;
    }
    return finish(false);
  }

  /* =====================================================================
   * DESTAQUE DAS MENSAGENS
   * ===================================================================== */
  function ensureHighlight() {
    const sc = scroller();
    if (!sc) return;
    const want = new Map();
    let done = false; // item atual marcado como feito: destaque verde em vez de amarelo
    if (app.view === 'preview' && app.previewItem) {
      app.previewItem.mids.forEach((m) => want.set(m, 'start'));
    } else if (app.view === 'main' && app.st && app.st.startConfirmed && !app.awaiting && !app.resuming) {
      const cur = currentItem();
      if (cur) {
        cur.mids.forEach((m, i) => want.set(m, i === 0 ? 'current' : 'attached'));
        done = isDone(cur);
      }
    }
    for (const a of sc.querySelectorAll(SEL.message)) {
      const k = want.size ? want.get(msgIdOfEl(a)) : undefined;
      if (k) {
        if (a.getAttribute('data-iba-hl') !== k) a.setAttribute('data-iba-hl', k);
        if (done !== a.hasAttribute('data-iba-done')) a.toggleAttribute('data-iba-done', done);
      } else {
        if (a.hasAttribute('data-iba-hl')) a.removeAttribute('data-iba-hl');
        if (a.hasAttribute('data-iba-done')) a.removeAttribute('data-iba-done');
      }
    }
  }
  let hlScheduled = false;
  const scheduleHighlight = () => {
    if (hlScheduled) return;
    hlScheduled = true;
    setTimeout(() => {
      hlScheduled = false;
      ensureHighlight();
      ensureHoverButtons();
    }, 120);
  };
  let observedSc = null;
  const mo = new MutationObserver(scheduleHighlight);
  function observeScroller() {
    const sc = scroller();
    if (sc && sc !== observedSc) {
      mo.disconnect();
      mo.observe(sc, { childList: true, subtree: true });
      observedSc = sc;
    }
  }

  /* =====================================================================
   * AÇÕES
   * ===================================================================== */
  function pushUndo(id) {
    const prev = app.st.manual[id];
    app.st.undo.push({ id, prev: prev === undefined ? null : prev });
    if (app.st.undo.length > CONFIG.UNDO_LIMIT) app.st.undo.splice(0, app.st.undo.length - CONFIG.UNDO_LIMIT);
  }
  function go(cur) {
    saveState();
    render();
    jumpTo(cur || currentItem());
  }
  function nextPendingAfter(q, i) {
    for (let j = i + 1; j < q.length; j++) if (!isDone(q[j])) return q[j];
    return null;
  }
  // Próximo pendente depois de um item, mesmo que ele esteja fora da fila (oculto pelos filtros…): pela data.
  function nextPendingFrom(item) {
    return queue().find((x) => x.id !== item.id && x.ts >= item.ts && !isDone(x)) || null;
  }
  // Leva a um item, onde quer que o usuário esteja: na conversa pula até ele; no visualizador, reabre nele.
  // Todas as ações abaixo servem aos dois painéis por meio desta função.
  function showItem(item) {
    if (!item) return;
    app.st.currentId = item.id;
    if (app.viewerActive) viewerGo(item);
    else if (app.view === 'post') postGo(item);
    else if (app.phonePlayer) playerGo(item);
    else go(item);
  }
  // Atualiza a tela depois de mudar o estado do item atual sem trocar de item.
  function refreshCurrent() {
    saveState();
    render();
    ensureHighlight();
  }
  // Item em que os botões agem: o aberto no visualizador, no player ou na página do post (abrir um
  // item tocando nele não muda o item atual da fila), senão o atual.
  function actingItem(q = queue()) {
    const id = app.viewerActive ? app.viewerItemId : app.view === 'post' && app.postVisit ? app.postVisit.itemId : app.phonePlayer ? app.playerItemId : null;
    const it = id && app.items.get(id);
    return it && q.includes(it) ? it : currentItem(q);
  }
  // Feito: marca como feito e vai pro próximo pendente (no fim da fila, volta aos que foram pulados).
  // No visualizador, com texto no campo de resposta, envia a resposta antes (e só avança se enviou).
  async function actDone() {
    if (resumeFirst()) return;
    const q = queue();
    const cur = actingItem(q);
    if (!cur) return;
    if (app.viewerActive && !isDone(cur) && normText(app.viewerDraft)) {
      const r = await viewerAct('reply', app.viewerDraft, { forceAdvance: true });
      if (r) app.viewerDraft = '';
      render();
      return;
    }
    if (!isDone(cur)) {
      pushUndo(cur.id);
      app.st.manual[cur.id] = 'd';
    }
    let target = nextPendingAfter(q, q.indexOf(cur));
    if (!target) {
      target = q.find((x) => !isDone(x));
      setStatus(target ? 'Fim da fila. Voltando aos itens que você pulou.' : '🎉 Tudo em dia!', null, 4000);
    }
    if (target) showItem(target);
    else refreshCurrent();
  }
  function actNext() {
    if (resumeFirst()) return;
    const q = queue();
    const cur = actingItem(q);
    if (!cur) return;
    const target = nextPendingAfter(q, q.indexOf(cur));
    if (target) showItem(target);
    else setStatus('Não há pendentes depois deste.', null, 3000);
  }
  function actPrev() {
    if (resumeFirst()) return;
    const q = queue();
    const i = q.indexOf(actingItem(q));
    if (i > 0) showItem(q[i - 1]);
    else setStatus('Este é o primeiro item da fila.', null, 3000);
  }
  function actUndo() {
    const u = app.st.undo.pop();
    if (!u) {
      setStatus('Nada para desfazer.', null, 2500);
      return;
    }
    if (u.prev == null) delete app.st.manual[u.id];
    else app.st.manual[u.id] = u.prev;
    const it = app.items.get(u.id);
    if (it && !eligible(it)) setStatus('O item desfeito está oculto pelos filtros.', null, 4000);
    // no visualizador (ou no player / página do post do celular), desfazer no próprio item não precisa reabrir
    const open = app.viewerActive || app.phonePlayer || app.view === 'post';
    if (open && it && u.id === (actingItem() || {}).id) refreshCurrent();
    else showItem(it || currentItem());
  }
  // Alterna feito/pendente sem sair do item (o "↶ Desmarcar" do botão verde).
  function actToggle() {
    const cur = actingItem();
    if (!cur) return;
    pushUndo(cur.id);
    app.st.manual[cur.id] = isDone(cur) ? 'p' : 'd';
    refreshCurrent();
  }
  function actCenter() {
    if (resumeFirst()) return;
    jumpTo(currentItem());
  }
  function actFirstPending() {
    const q = queue();
    showItem(q.find((x) => !isDone(x)));
  }

  /* =====================================================================
   * INTERAÇÃO COM A CONVERSA
   * Tudo aqui só roda quando o usuário clica num botão do painel ou aperta um atalho.
   * No modo de teste, enviar e reagir são "ensaio": o script faz tudo menos o clique final.
   * ===================================================================== */
  const visible = (el) => el && el.isConnected && isShown(el);
  const outsideDialog = (el) => !el.closest(SEL.dialog);
  const composerBox = () => realOnes(SEL.composer).find((e) => visible(e) && outsideDialog(e) && !e.closest('#iba-root')) || null;
  const normText = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  // Ensaio (não faz o clique final de enviar/reagir): sempre no modo de teste, exceto com ?iba_mine=1
  // numa conversa sem nenhuma mensagem da outra pessoa (conversa com uma conta própria).
  const liveTest = () => !!(TEST_N && TEST_MINE && app.threadHasOther === false);
  const dryRun = () => !!TEST_N && !liveTest();
  function testBadge() {
    if (!TEST_N) return '';
    const live = liveTest();
    return h(
      'span',
      {
        class: 'iba-test' + (live ? ' live' : ''),
        title: live
          ? 'Teste AO VIVO: conversa sem mensagens da outra pessoa, então enviar e reagir são de verdade.'
          : `Modo de teste (últimos ${TEST_N} itens, progresso separado; enviar e reagir são só ensaio). Sai com ?iba_test=off`,
      },
      live ? 'TESTE AO VIVO' : 'TESTE'
    );
  }

  // Garante que a mensagem do item esteja renderizada (pulando até ela se preciso).
  async function ensureRendered(item) {
    let sc = scroller();
    let el = sc && findRendered(sc, item.id);
    if (el) return el;
    await jumpTo(item, false);
    sc = scroller();
    return (sc && findRendered(sc, item.id)) || null;
  }
  // Botão de ação (Responder/Reagir) da mensagem: fica num ancestral próximo do <article>.
  function messageAction(article, selector) {
    let node = article;
    for (let i = 0; i < 8 && node; i++, node = node.parentElement) {
      const b = node.querySelector(selector);
      if (b) return b;
    }
    return null;
  }
  // Apaga o texto da caixa de mensagem. O editor do Instagram (Lexical) ignora execCommand('delete')
  // em alguns estados, mas respeita um beforeinput de apagar com tudo selecionado.
  async function clearComposer(box) {
    for (let i = 0; i < 3 && box && normText(box.innerText); i++) {
      box.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(box);
      sel.removeAllRanges();
      sel.addRange(range);
      box.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }));
      await sleep(150);
      box = composerBox() || box;
      if (normText(box.innerText)) {
        document.execCommand('delete');
        await sleep(150);
        box = composerBox() || box;
      }
    }
    return !normText(box && box.innerText);
  }
  let internalCancel = false;
  async function cancelReplyMode() {
    const c = realOnes(SEL.cancelReply)[0];
    internalCancel = true;
    try {
      if (c) c.click();
    } finally {
      internalCancel = false;
    }
    await sleep(150);
  }

  /* ---------- Responder / X de "Respondendo a…" / enviar sem pular pro fim ---------- */
  // Entrar ou sair do modo resposta não rola a conversa: o Instagram desmonta a lista e monta outra,
  // que nasce no fim. A troca acontece num microtask logo depois do clique, antes da pintura. Um
  // MutationObserver pega a lista nova nesse instante e já a posiciona onde a antiga estava (as duas
  // têm a mesma altura total), então o pulo nem chega à tela. Depois, keepAnchor acerta o último
  // pixel a cada quadro, enquanto as mensagens renderizam e a barra "Respondendo a…" muda de altura.
  // anchor: {id, off}, a mensagem a manter e a distância dela ao topo da área da conversa.
  let holdMo = null;
  // Solta a conversa: o próximo pulo do Instagram acontece.
  function releaseHold() {
    if (holdMo) holdMo.disconnect();
    holdMo = null;
    app.jumpToken++; // encerra o keepAnchor em andamento
  }
  function holdThroughJump(anchor) {
    const old = scroller();
    if (holdMo) holdMo.disconnect();
    if (old) {
      const pos = { viewTop: viewTopOf(old), y: old.getBoundingClientRect().top };
      const mo = new MutationObserver(() => {
        if (old.isConnected && old.clientHeight > 0) return;
        mo.disconnect();
        app.sc = null;
        const sc = scroller();
        if (sc && sc !== old) placeLikeOld(sc, pos);
      });
      mo.observe(document.body, { childList: true, subtree: true });
      holdMo = mo;
      // em conversas longas o Instagram leva vários segundos pra montar a lista nova
      setTimeout(() => mo.disconnect(), 8000);
    }
    return keepAnchor(anchor);
  }
  // A mensagem no meio da área da conversa, como âncora.
  function scrollAnchor(sc) {
    const s = sc.getBoundingClientRect();
    const mid = (s.top + s.bottom) / 2;
    let best = null;
    for (const a of visibleMessages(sc)) {
      const r = a.getBoundingClientRect();
      if (r.bottom < s.top || r.top > s.bottom) continue;
      const d = Math.abs((r.top + r.bottom) / 2 - mid);
      if (best && d >= best.d) continue;
      const id = msgIdOfEl(a);
      if (id) best = { id, d, off: r.top - s.top };
    }
    return best;
  }
  // Posição do conteúdo no topo da área visível, contada do início do conteúdo (vale pra lista
  // normal e pra column-reverse, que é como o Instagram monta a conversa).
  const viewTopOf = (sc) => (isReversed(sc) ? sc.scrollHeight - sc.clientHeight + sc.scrollTop : sc.scrollTop);
  function setViewTop(sc, vt) {
    sc.scrollTop = isReversed(sc) ? vt - (sc.scrollHeight - sc.clientHeight) : vt;
  }
  // Lista nova (remontada) no lugar onde a antiga estava: as duas têm a mesma altura total.
  function placeLikeOld(sc, old) {
    setViewTop(sc, old.viewTop + sc.getBoundingClientRect().top - old.y);
  }
  async function keepAnchor(anchor) {
    const token = app.jumpToken;
    let userScrolled = false;
    const onWheel = () => (userScrolled = true);
    window.addEventListener('wheel', onWheel, { capture: true, passive: true });
    try {
      // Segura até a conversa ficar 1 s sem precisar de correção (no máximo 15 s). Em conversas longas,
      // montar a lista nova trava a página por vários segundos; a barra "Respondendo a…" muda a altura
      // depois; e um envio pode remontar a lista de novo quando o Instagram confirma (~0,5 s depois).
      const t0 = Date.now();
      let misses = 0;
      let seen = false;
      let stableSince = t0;
      let last = null; // última lista vista com a mensagem no lugar: {sc, viewTop, y}
      let lastIter = t0;
      const running = () => {
        const now = Date.now();
        if (now - t0 > 15000) return false;
        return seen ? now - stableSince < 1000 : now - t0 < 1500 || misses < 30;
      };
      while (running() && !userScrolled && app.jumpToken === token) {
        // a cada quadro, antes da pintura: o pulo do Instagram é desfeito sem chegar a aparecer.
        // Com a janela coberta o Chrome segura os quadros; aí um timer de 50 ms faz o papel.
        await new Promise((r) => {
          requestAnimationFrame(r);
          setTimeout(r, 50);
        });
        // a página ficou parada um bom tempo (o Instagram montando a lista): isso não conta como estável
        const nowT = Date.now();
        if (nowT - lastIter > 400) stableSince = nowT;
        lastIter = nowT;
        const sc = scroller();
        if (!sc) continue;
        if (last && sc !== last.sc && !(last.sc.isConnected && last.sc.clientHeight > 0)) {
          // remontou de novo: a lista nova nasce no fim; volta pro lugar da antiga
          placeLikeOld(sc, last);
          last = null;
          misses = 0;
          stableSince = Date.now();
        }
        const el = findRendered(sc, anchor.id);
        if (!el) {
          if (++misses < 15) continue; // o Instagram ainda pode estar trocando o contêiner
          const src = relaySource();
          const rec = src && src.get(RELAY.messagePrefix + anchor.id);
          await jumpTo({ id: anchor.id, ts: rec ? +rec.timestamp_ms : Date.now() }, false, false);
          return;
        }
        misses = 0;
        if (!seen) {
          seen = true;
          stableSince = Date.now();
        }
        const delta = el.getBoundingClientRect().top - sc.getBoundingClientRect().top - anchor.off;
        if (Math.abs(delta) > 1) {
          sc.scrollTop += delta;
          stableSince = Date.now();
        }
        last = { sc, viewTop: viewTopOf(sc), y: sc.getBoundingClientRect().top };
      }
    } finally {
      window.removeEventListener('wheel', onWheel, true);
    }
  }
  window.addEventListener(
    'click',
    (e) => {
      if (internalCancel || remountGuard || !app.pathId || e.button !== 0) return; // com a guarda armada, ela cuida
      const x = e.target && e.target.closest && e.target.closest(SEL.cancelReply);
      if (!x || !outsideDialog(x) || x.closest('#iba-root')) return;
      const sc = scroller();
      const anchor = sc && scrollAnchor(sc);
      if (anchor) holdThroughJump(anchor);
    },
    true
  );
  // Âncora numa mensagem específica, se ela está renderizada e na tela.
  function anchorOn(el) {
    const sc = scroller();
    const id = el && el.isConnected && msgIdOfEl(el);
    if (!sc || !id) return null;
    const r = el.getBoundingClientRect();
    const s = sc.getBoundingClientRect();
    if (!(r.bottom > s.top && r.top < s.bottom)) return null;
    return { id, off: r.top - s.top };
  }

  /* ---------- Responder sem pular (botão no hover da mensagem e tecla R) ---------- */
  // Abre o nosso próprio modo resposta: uma barra "Respondendo a…" igual à do Instagram (com o ponto
  // amarelo), sem acionar o modo resposta nativo. O nativo remonta a lista da conversa (que nasce no
  // fim e trava a página em conversas longas); a nossa barra não mexe em nada. Só no envio o script
  // ativa a resposta nativa, por baixo de um véu com indicador (sendOwnReply).
  // target: {id, ts} de qualquer mensagem (um item da fila também serve)
  let leavingNative = false;
  async function replyWithoutJump(target, el) {
    if (app.ownSending || leavingNative) return;
    if (realOnes(SEL.cancelReply).length) {
      // o modo resposta do Instagram está aberto: sai dele antes, pra não ficarem os dois
      leavingNative = true;
      try {
        await leaveNativeReply();
      } finally {
        leavingNative = false;
      }
    }
    el = el && el.isConnected ? el : null;
    if (!el) {
      const sc = scroller();
      el = sc && findRendered(sc, target.id);
    }
    app.ownReply = { target: { id: target.id, ts: target.ts }, ...replyPreview(target, el) };
    showReplyBar();
    const box = composerBox();
    if (box) box.focus({ preventScroll: true });
  }
  // Fecha o modo resposta do Instagram com a conversa no lugar e sem perder o texto já escrito.
  async function leaveNativeReply() {
    const text = lineText((composerBox() || {}).innerText);
    const sc = scroller();
    const anchor = !remountGuard && sc && scrollAnchor(sc); // com a guarda armada, ela segura
    if (anchor) holdThroughJump(anchor);
    await cancelReplyMode();
    // em conversas longas, a troca pode levar segundos
    for (let i = 0; i < 80 && (realOnes(SEL.cancelReply).length || !composerBox()); i++) await sleep(100);
    const box = composerBox();
    if (text && box && !normText(box.innerText)) await restoreDraft(text);
  }
  // "Não pular para o fim da conversa depois de enviar mensagem" valendo nesta conversa.
  const holdActive = () => !!(app.pathId && app.st && app.st.startConfirmed && app.st.settings.holdOnSend);
  const nearEnd = (sc) => sc.scrollHeight - sc.clientHeight - viewTopOf(sc) < 80;
  // Clique no Responder do próprio Instagram: fecha a nossa barra (o texto fica na caixa) e segura a
  // conversa ao entrar no modo resposta. No X, idem (ver holdThroughJump). Só o envio pula pro fim, como
  // no Instagram: quem quer enviar sem pular usa o Responder sem pular.
  window.addEventListener(
    'click',
    (e) => {
      if (!e.isTrusted || e.button !== 0 || !app.pathId || app.ownSending) return;
      const b = e.target && e.target.closest && e.target.closest(SEL.replyBtn);
      if (!b || !outsideDialog(b) || b.closest('#iba-root, [data-iba-reply]')) return;
      if (app.ownReply) {
        app.ownReply = null;
        hideReplyBar();
      }
      const sc = scroller();
      disarmRemountGuard(); // a guarda da nossa barra (foto, áudio…) seguraria também o envio
      const anchor = sc && !nearEnd(sc) && scrollAnchor(sc);
      if (anchor) holdThroughJump(anchor);
    },
    true
  );
  // Textos da barra: nome de quem mandou, tipo/trecho da mensagem e miniatura da mídia.
  const PREVIEW_LABEL = { reel: 'Reel', post: 'Publicação', story: 'Story', foto: 'Foto', video: 'Vídeo', audio: 'Mensagem de voz', indisponivel: 'Mensagem indisponível', outro: 'Anexo' };
  function replyPreview(target, el) {
    const t = readThread();
    const m = t && t.nodes[t.index.get(target.id)];
    const mine = !!(m && t.me && String(m.sender_fbid) === t.me);
    const cl = m ? classify(t.src, m) : { kind: 'outro' };
    const text = cl.text ? normText(cl.text) : '';
    const label = text || PREVIEW_LABEL[cl.kind] || 'Mensagem';
    let thumb = '';
    if (el && !text) {
      let best = null;
      for (const img of el.querySelectorAll('img')) {
        const r = img.getBoundingClientRect();
        if (img.naturalWidth && r.width >= 40 && (!best || r.width * r.height > best.a)) best = { src: img.currentSrc || img.src, a: r.width * r.height };
      }
      thumb = best ? best.src : '';
    }
    const name = app.isGroup && m ? personName(String(m.sender_fbid)) : app.partnerName;
    return { mine, name: name || 'a mensagem', label, thumb };
  }
  // Seção da caixa de mensagem: o primeiro ancestral da caixa com a largura toda da conversa.
  // A barra entra logo antes dela (o mesmo lugar da barra nativa).
  function composerSection() {
    const box = composerBox();
    const sc = scroller();
    if (!box || !sc) return null;
    const w = sc.getBoundingClientRect().width;
    for (let n = box.parentElement; n && n !== document.body; n = n.parentElement) {
      if (n.getBoundingClientRect().width >= w - 2) return n.parentElement ? n : null;
    }
    return null;
  }
  // Insere/remove a barra sem a conversa se mexer: a lista encolhe/cresce, e a mensagem do meio
  // da tela é devolvida ao mesmo lugar na mesma tarefa (antes da pintura).
  function withAnchorKept(change) {
    const sc = scroller();
    const anchor = sc && scrollAnchor(sc);
    change();
    if (!anchor) return;
    const sc2 = scroller();
    const el = sc2 && findRendered(sc2, anchor.id);
    if (el) sc2.scrollTop += el.getBoundingClientRect().top - sc2.getBoundingClientRect().top - anchor.off;
  }
  function showReplyBar() {
    const r = app.ownReply;
    if (!r) return;
    const sec = composerSection();
    if (!sec) return;
    const x = h(
      'div',
      { class: 'iba-rb-x', role: 'button', tabindex: '0', 'aria-label': 'Cancelar resposta (Backlog)' },
      closeIcon()
    );
    // fecha já no início do toque: a barra fica dentro do contêiner da caixa de mensagem, e o
    // Instagram jogaria o foco pra caixa (no celular, o teclado abriria e o painel sumiria)
    x.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      cancelOwnReply();
    });
    x.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && cancelOwnReply());
    const bar = h(
      'div',
      // estilo pela classe: a cópia estática da tela (véu do envio) tira os ids dos elementos
      { id: 'iba-replybar', class: 'iba-replybar', title: 'Responder sem pular (Backlog)' },
      h(
        'div',
        { class: 'iba-rb' },
        h('div', { class: 'iba-rb-txt' }, h('div', { class: 'iba-rb-l1' }, ...(r.mine ? ['Respondendo à sua própria mensagem'] : ['Respondendo a ', h('b', null, r.name)]), h('i', { class: 'iba-rb-dot' })), h('div', { class: 'iba-rb-l2' }, r.label)),
        h('div', { class: 'iba-rb-end' }, r.thumb ? h('div', { class: 'iba-rb-thumb' }, h('img', { src: r.thumb, alt: '' })) : '', x)
      )
    );
    // toques na barra não chegam ao contêiner da caixa (o Instagram focaria a caixa)
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) bar.addEventListener(type, (e) => e.stopPropagation());
    // linha de cima com 1 pixel físico, como a da barra nativa
    bar.style.setProperty('--iba-hair', `${1 / (window.devicePixelRatio || 1)}px`);
    withAnchorKept(() => {
      document.getElementById('iba-replybar')?.remove();
      sec.parentElement.insertBefore(bar, sec);
    });
  }
  function hideReplyBar() {
    const bar = document.getElementById('iba-replybar');
    if (bar) withAnchorKept(() => bar.remove());
  }
  function cancelOwnReply() {
    if (app.ownSending) return;
    app.ownReply = null;
    hideReplyBar();
    // no celular, cancelar fecha o teclado e o painel volta
    if (isPhone()) {
      const box = composerBox();
      if (box && document.activeElement === box && !normText(box.innerText)) box.blur();
    }
  }
  // Mantém a barra na tela (o React pode recriar a seção da caixa de mensagem).
  function ensureReplyBar() {
    if (!app.ownReply || app.ownSending) return;
    const bar = document.getElementById('iba-replybar');
    if (!bar || !bar.isConnected) return showReplyBar();
    // a seção da caixa foi recriada: muda a mesma barra de lugar (recriar perderia um toque em andamento)
    const sec = composerSection();
    if (sec && sec !== bar && bar.nextElementSibling !== sec && !bar.contains(sec)) withAnchorKept(() => sec.parentElement.insertBefore(bar, sec));
  }
  // Ícone X igual ao da barra nativa (montado por DOM: o Instagram usa Trusted Types, sem innerHTML).
  function closeIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const el = (tag, attrs) => {
      const n = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      return n;
    };
    const stroke = { fill: 'none', stroke: 'currentColor', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-width': '3' };
    const svg = el('svg', { fill: 'currentColor', height: '12', width: '12', viewBox: '0 0 24 24', 'aria-hidden': 'true' });
    svg.append(el('polyline', { ...stroke, points: '20.643 3.357 12 12 3.353 20.647' }), el('line', { ...stroke, x1: '20.649', x2: '3.354', y1: '20.649', y2: '3.354' }));
    return svg;
  }

  /* ---------- envio direto (as mesmas chamadas internas que o Instagram faz ao enviar) ----------
   * Responder ou reagir pela interface liga o "modo resposta", e o Instagram remonta a conversa inteira:
   * em conversas longas, vários segundos de página travada a cada vez. Aqui vão as mesmas chamadas que
   * o Instagram faz ao enviar (IGDirectTextSendMutation / IGDirectReactionSendMutation), pelo ambiente
   * Relay da própria página: nada é remontado e a confirmação volta em ~0,5 s. Se o Instagram mudar e
   * elas não existirem mais, as funções devolvem null e o caminho antigo, pela interface, é usado. */
  function igRequire(name) {
    try {
      const req = pageWindow.require;
      return typeof req === 'function' ? req(name) : null;
    } catch (e) {
      return null;
    }
  }
  // id de envio no formato do Instagram (momento do envio + aleatório)
  const offlineId = () => ((BigInt(Date.now()) << 22n) | BigInt(Math.floor(Math.random() * 4194304))).toString();
  // resolve com a resposta do servidor, false se falhou, null se o envio direto não está disponível
  function commitIG(requestName, variables) {
    const R = igRequire('relay-runtime');
    const request = igRequire(requestName);
    const env = relayEnv();
    if (!R || typeof R.commitMutation !== 'function' || !request || !env || !app.threadFbid) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 15000);
      try {
        R.commitMutation(env, {
          mutation: request,
          variables,
          onCompleted: (resp, errors) => {
            clearTimeout(timer);
            resolve(errors && errors.length ? false : resp || true);
          },
          onError: (e) => {
            clearTimeout(timer);
            log('Envio direto falhou', e);
            resolve(false);
          },
        });
      } catch (e) {
        clearTimeout(timer);
        log('Envio direto indisponível', e);
        resolve(null);
      }
    });
  }
  const canDirect = (kind) => !!(app.threadFbid && igRequire('relay-runtime') && igRequire(kind === 'react' ? 'IGDirectReactionSendMutation.graphql' : 'IGDirectTextSendMutation.graphql'));
  // Responde (citando) uma mensagem da conversa. true = enviada, false = falhou, null = indisponível.
  async function directReply(messageId, text) {
    const r = await commitIG('IGDirectTextSendMutation.graphql', {
      ig_thread_igid: app.threadFbid,
      offline_threading_id: offlineId(),
      recipient_igids: null,
      replied_to_client_context: null,
      replied_to_item_id: null,
      reply_to_message_id: messageId,
      sampled: null,
      text: { sensitive_string_value: text },
      mentions: [],
      mentioned_user_ids: [],
      commands: null,
      forwarded_from_thread_id: null,
      is_forwarded_from_own_message: null,
      send_attribution: 'igd_web_chat_tab:in_thread',
    });
    return r === null ? null : !!r;
  }
  // Reage a uma mensagem (ou remove a minha reação). Mesmo retorno de directReply.
  async function directReact(messageId, emoji, remove) {
    const r = await commitIG('IGDirectReactionSendMutation.graphql', {
      input: { emoji: emojiKey(emoji), item_id: '', message_id: messageId, reaction_status: remove ? 'deleted' : 'created', thread_id: app.threadFbid },
    });
    return r === null ? null : !!r;
  }
  // A mensagem enviada entra no fim da conversa e empurra o resto pra cima: segura o que está na tela.
  function holdForNewMessage() {
    const sc = scroller();
    const anchor = sc && scrollAnchor(sc);
    if (anchor) keepAnchor(anchor);
  }

  // Envio com a nossa barra aberta. Normalmente pelo envio direto (sem modo resposta: nada remonta e a
  // conversa fica onde está). Sem ele, o caminho antigo: ativa a resposta nativa na mensagem, confere o
  // texto e envia, por baixo de um véu (a resposta nativa remonta a lista duas vezes).
  async function sendOwnReply() {
    const r = app.ownReply;
    let box = composerBox();
    if (!r || app.ownSending || !box) return;
    const text = lineText(box.innerText);
    if (!text) return;
    if (dryRun() || canDirect('reply')) {
      app.ownSending = true;
      let res;
      const sentAt = Date.now();
      try {
        if (dryRun()) res = 'dry';
        else {
          holdForNewMessage();
          res = await directReply(r.target.id, text);
        }
      } finally {
        app.ownSending = false;
      }
      if (res !== null) {
        if (!res) {
          setStatus('A resposta não foi enviada; o texto continua na caixa.', null, 5000);
          return;
        }
        await clearComposer(composerBox());
        app.ownReply = null;
        hideReplyBar();
        const b = composerBox();
        if (b && document.activeElement === b) b.blur(); // libera os atalhos (F etc.)
        if (res === 'dry') {
          setStatus(`🧪 Teste: resposta "${trunc(text.replace(/\n/g, ' ⏎ '), 40)}" conferida, mas não enviada.`, null, 5000);
          return;
        }
        // conta já: o item vira "respondido" (e feito, com a opção ligada) assim que a resposta chega
        const mids = (app.msgToItem.get(r.target.id) || { mids: [r.target.id] }).mids;
        waitHandled({ id: r.target.id, mids }, 'reply', sentAt, 20000)
          .then((seen) => {
            if (!seen) return setStatus('Resposta enviada, mas ainda não apareceu na conversa. Confira.', null, 5000);
            if (!app.loading) refreshFrom(readThread());
            render(true);
          })
          .catch(() => {});
        return;
      }
      // (envio direto indisponível: segue pelo caminho antigo)
    }
    app.ownSending = true;
    const sc = scroller();
    const anchor = sc && scrollAnchor(sc);
    await showBusy('Enviando…', dmRect());
    let ok = false;
    try {
      document.getElementById('iba-replybar')?.remove(); // a barra nativa ocupa o lugar dela
      // o texto fica na caixa: o Instagram guarda o rascunho ao trocar pro modo resposta (não precisa
      // apagar e redigitar, o que levava ~1 s e era o ponto que mais falhava com a página travada)
      const filled = await fillReply(r.target, text, () => anchor && holdThroughJump(anchor), true);
      if (!filled) {
        const left = composerBox();
        if (!left || !normText(left.innerText)) await restoreDraft(text);
        return;
      }
      if (anchor) holdThroughJump(anchor); // enviar (ou cancelar no ensaio) remonta a lista de novo
      if (dryRun()) {
        await clearComposer(composerBox());
        await cancelReplyMode();
        const lines = text.split('\n').length;
        setStatus(`🧪 Teste: resposta "${trunc(text.replace(/\n/g, ' ⏎ '), 40)}"${lines > 1 ? ` (${lines} linhas)` : ''} montada e conferida, mas não enviada.`, null, 6000);
        ok = true;
      } else {
        const sentAt = Date.now();
        clickSend(composerBox());
        ok = true;
        // (a página pode ficar travada vários segundos remontando a lista: espera mais que no envio comum)
        const mids = (app.msgToItem.get(r.target.id) || { mids: [r.target.id] }).mids;
        waitHandled({ id: r.target.id, mids }, 'reply', sentAt, 20000)
          .then((seen) => {
            if (!seen) return setStatus('Resposta enviada, mas ainda não apareceu na conversa. Confira.', null, 5000);
            // conta já: o item vira "tratado" (e feito, com a opção ligada) sem esperar o próximo ciclo
            if (!app.loading) refreshFrom(readThread());
            render(true);
          })
          .catch(() => {});
      }
      // espera a lista nova assentar (o ajuste fino dura 1 s depois que a página volta a responder)
      await sleep(250);
      for (let i = 0; i < 40 && realOnes(SEL.cancelReply).length; i++) await sleep(100);
      await sleep(900);
    } finally {
      app.ownSending = false;
      if (ok) {
        app.ownReply = null;
        const b = composerBox();
        if (b && document.activeElement === b) b.blur(); // libera os atalhos (F etc.)
      } else showReplyBar();
      await hideBusy();
    }
  }
  // Área da conversa (lista + caixa de mensagem), onde fica a sombra e o indicador do envio.
  function dmRect() {
    const sc = scroller();
    if (!sc) return null;
    const s = sc.getBoundingClientRect();
    const sec = composerSection();
    const bottom = sec ? sec.getBoundingClientRect().bottom : s.bottom;
    return { left: s.left, top: s.top, width: s.width, height: bottom - s.top };
  }
  // Devolve o texto à caixa (falha no envio, ou troca pra resposta nativa): nada se perde.
  // keepReply: mantém o modo resposta nativo que estiver ativo.
  async function restoreDraft(text, keepReply) {
    if (!keepReply && realOnes(SEL.cancelReply).length) await cancelReplyMode();
    const box = composerBox();
    if (!box) return;
    box.focus({ preventScroll: true });
    text.split('\n').forEach((line, i) => {
      if (i > 0) box.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true }));
      document.execCommand('insertText', false, line);
    });
  }
  function clickSend(box) {
    const send = realOnes(SEL.sendBtn).find((b) => visible(b) && outsideDialog(b));
    if (send) send.click();
    else if (box) box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
  }

  // Enter (sem Shift) ou o botão Enviar com a nossa barra aberta: o envio passa pelo sendOwnReply.
  // Outros botões da caixa (foto, áudio, GIF, curtir) passam pelo switchToNativeReply.
  window.addEventListener(
    'keydown',
    (e) => {
      if (app.ownSending) {
        // durante o envio o teclado fica parado (a caixa está sendo reescrita)
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (!app.ownReply || e.isComposing) return;
      const t = e.target;
      if (!t || !t.closest || !t.closest(SEL.composer) || !outsideDialog(t) || t.closest('#iba-root')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        cancelOwnReply();
      } else if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        sendOwnReply();
      }
    },
    true
  );
  window.addEventListener(
    'click',
    (e) => {
      if (!app.ownReply || app.ownSending || !e.isTrusted) return;
      const t = e.target;
      if (!t || !t.closest || !outsideDialog(t) || t.closest('#iba-root, .iba-replybar')) return;
      if (t.closest(SEL.sendBtn)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        sendOwnReply();
        return;
      }
      const sec = composerSection();
      const btn = t.closest('[role="button"], button, input[type="file"]');
      if (!sec || !btn || !sec.contains(btn)) return;
      const label = btn.getAttribute('aria-label') || btn.querySelector('[aria-label]')?.getAttribute('aria-label') || '';
      if (/emoji/i.test(label)) return; // o emoji só entra no texto
      e.preventDefault();
      e.stopImmediatePropagation();
      switchToNativeReply(label);
    },
    true
  );

  // Foto, áudio, GIF ou curtir com a nossa barra aberta: isso não passa pela caixa de texto, então é
  // o modo resposta do próprio Instagram que precisa estar ativo. O script troca pra ele por baixo do
  // véu (guardando o texto que estiver na caixa) e refaz o clique no mesmo botão. Daí em diante, a
  // guarda de remontagem segura a conversa quando a resposta nativa terminar (envio ou X).
  async function switchToNativeReply(label) {
    const r = app.ownReply;
    if (!r || app.ownSending) return;
    app.ownSending = true;
    let box = composerBox();
    const text = box ? lineText(box.innerText) : '';
    const guard = armRemountGuard();
    guard.frozen = true; // a posição guardada é a de agora, não a de algum pulo durante a troca
    await showBusy('Um instante…', dmRect());
    let active = false;
    try {
      if (text && !(await clearComposer(box))) {
        setStatus('Não foi possível preparar a resposta.', null, 4000);
        return;
      }
      document.getElementById('iba-replybar')?.remove();
      const el = await ensureRendered(r.target);
      const replyBtn = el && messageAction(el, SEL.replyBtn);
      if (!replyBtn) {
        setStatus('Botão Responder desta mensagem não encontrado.', null, 4000);
        if (text) await restoreDraft(text);
        return;
      }
      replyBtn.click();
      for (let i = 0; i < 30 && !realOnes(SEL.cancelReply).length; i++) await sleep(100);
      active = realOnes(SEL.cancelReply).length > 0;
      if (text) await restoreDraft(text, true);
    } finally {
      app.ownSending = false;
      if (active) {
        app.ownReply = null;
        // o mesmo botão, na caixa do modo resposta (o clique original ainda vale como gesto do usuário)
        const sec = composerSection();
        const target = sec && label ? [...sec.querySelectorAll('[aria-label]')].find((n) => n.getAttribute('aria-label') === label) : null;
        const clickable = target && (target.closest('[role="button"], button') || target);
        if (clickable) clickable.click();
        setTimeout(() => remountGuard === guard && guard.unfreeze(), 1200);
      } else {
        disarmRemountGuard();
        showReplyBar();
      }
      hideBusy();
    }
  }

  // Guarda de remontagem: enquanto o modo resposta nativo estiver ativo, guarda onde a conversa está
  // (atualizando a cada rolagem). Quando o Instagram remonta a lista (ao entrar e ao sair do modo
  // resposta), devolve a lista nova pra esse lugar antes da pintura, como holdThroughJump. Desarma
  // sozinha quando o modo resposta termina (ou depois de 15 min).
  let remountGuard = null;
  function armRemountGuard() {
    disarmRemountGuard();
    const g = { sc: null, anchor: null, viewTop: 0, y: 0, frozen: false, timer: 0 };
    const snap = () => {
      const sc = scroller();
      if (!sc) return;
      g.sc = sc;
      g.anchor = scrollAnchor(sc) || g.anchor;
      g.viewTop = viewTopOf(sc);
      g.y = sc.getBoundingClientRect().top;
    };
    snap();
    g.onScroll = () => {
      if (g.frozen) return;
      clearTimeout(g.timer);
      g.timer = setTimeout(snap, 120);
    };
    document.addEventListener('scroll', g.onScroll, true);
    g.unfreeze = () => {
      g.frozen = false;
      snap();
    };
    g.mo = new MutationObserver(() => {
      if (!g.sc) return;
      const remounted = !(g.sc.isConnected && g.sc.clientHeight > 0);
      // fim do modo resposta: o X nativo sumiu (guardado por referência, pra não varrer a página toda hora)
      let ended = false;
      if (!g.cancelEl) g.cancelEl = realOnes(SEL.cancelReply)[0] || null;
      else if (!g.cancelEl.isConnected) {
        g.cancelEl = realOnes(SEL.cancelReply)[0] || null;
        ended = !g.cancelEl;
      }
      if (!remounted && !ended) return;
      const anchor = g.anchor;
      if (remounted) {
        const old = g.sc;
        app.sc = null;
        const sc = scroller();
        if (!sc || sc === old) return;
        placeLikeOld(sc, g);
        g.sc = sc;
      } else if (anchor) {
        // saiu do modo resposta sem remontar (conversa curta): a barra some e a lista muda de altura
        const el = findRendered(g.sc, anchor.id);
        if (el) g.sc.scrollTop += el.getBoundingClientRect().top - g.sc.getBoundingClientRect().top - anchor.off;
      }
      if (ended) disarmRemountGuard();
      if (anchor)
        keepAnchor(anchor).then(() => {
          if (remountGuard === g && !g.frozen) snap();
        });
    });
    g.mo.observe(document.body, { childList: true, subtree: true });
    g.expire = setTimeout(() => remountGuard === g && disarmRemountGuard(), 15 * 60 * 1000);
    remountGuard = g;
    return g;
  }
  function disarmRemountGuard() {
    const g = remountGuard;
    if (!g) return;
    remountGuard = null;
    g.mo.disconnect();
    document.removeEventListener('scroll', g.onScroll, true);
    clearTimeout(g.timer);
    clearTimeout(g.expire);
  }
  async function actReply() {
    if (resumeFirst()) return;
    const cur = currentItem();
    if (cur) await replyWithoutJump(cur);
  }
  // Clique no botão injetado no hover de uma mensagem.
  function replyFromHover(article) {
    const id = msgIdOfEl(article);
    if (!id) return;
    const src = relaySource();
    const rec = src && src.get(RELAY.messagePrefix + id);
    const it = app.msgToItem.get(id);
    // (responder uma mensagem não muda o item atual da fila)
    replyWithoutJump({ id, ts: rec ? +rec.timestamp_ms : it ? it.ts : Date.now() }, article);
  }

  // Injeta o "Responder sem pular" ao lado do Responder nativo, no grupo de ações do hover.
  // É um clone do botão do Instagram (mesmo tamanho/ícone) com um ponto amarelo.
  function ensureHoverButtons() {
    if (!app.pathId) return;
    const sc = scroller();
    if (!sc) return;
    for (const art of visibleMessages(sc)) {
      let group = null;
      for (let n = art, i = 0; n && i < 8 && !group; i++, n = n.parentElement) group = n.querySelector(SEL.actionsGroup);
      if (!group || group.querySelector('[data-iba-reply]')) continue;
      const native = group.querySelector(SEL.replyBtn);
      if (!native) continue;
      // o "invólucro" do botão nativo é o filho direto da faixa de botões
      let wrap = native;
      while (wrap.parentElement && wrap.parentElement.parentElement !== group) wrap = wrap.parentElement;
      if (!wrap.parentElement) continue;
      const clone = wrap.cloneNode(true);
      clone.setAttribute('data-iba-reply', '');
      clone.removeAttribute('aria-describedby');
      for (const el of clone.querySelectorAll('[id], [aria-describedby]')) {
        el.removeAttribute('id');
        el.removeAttribute('aria-describedby');
      }
      const label = 'Responder sem pular (Backlog)';
      const btn = clone.querySelector('[role="button"]') || clone;
      btn.setAttribute('aria-label', label);
      btn.classList.add('iba-rsp');
      for (const s of clone.querySelectorAll('svg')) s.setAttribute('aria-label', label);
      // sem <title>/title: o tooltip é o balão no estilo do Instagram (hoverTip), não o do navegador
      for (const tt of clone.querySelectorAll('title')) tt.remove();
      btn.addEventListener('mouseenter', () => showHoverTip(btn, 'Responder sem pular\n(Backlog)'));
      btn.addEventListener('mouseleave', hideHoverTip);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        hideHoverTip();
        replyFromHover(art.isConnected ? art : msgArticleNear(clone));
      });
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          replyFromHover(art.isConnected ? art : msgArticleNear(clone));
        }
      });
      wrap.parentElement.insertBefore(clone, wrap.nextSibling);
    }
  }
  // Balão de dica igual ao dos botões nativos (Reagir/Responder/Mais): escuro, cantos de 8 px, seta curva,
  // centralizado sob o botão (ou acima, se não couber embaixo). Medidas copiadas do tooltip do Instagram.
  let hoverTipTimer = 0;
  function showHoverTip(anchor, text) {
    hideHoverTip();
    if (isTouch()) return; // no toque não há hover: o "toque" viraria um balão preso na tela
    hoverTipTimer = setTimeout(() => {
      if (!anchor.isConnected) return;
      const arrow = h('div', { class: 'iba-tip-arrow' });
      const tip = h('div', { id: 'iba-tip', role: 'tooltip' }, arrow, text);
      document.body.appendChild(tip);
      const a = anchor.getBoundingClientRect();
      const tr = tip.getBoundingClientRect();
      const gap = 21; // distância do botão ao balão, igual à do Instagram
      const below = a.bottom + gap + tr.height <= window.innerHeight - 8;
      tip.classList.toggle('above', !below);
      // centralizado no botão, mas sem sair da tela; a setinha continua apontando pro botão
      const ax = a.left + a.width / 2;
      const vw = document.documentElement.clientWidth;
      const cx = Math.min(vw - 8 - tr.width / 2, Math.max(8 + tr.width / 2, ax));
      tip.style.left = `${cx}px`;
      tip.style.top = `${below ? a.bottom + gap : a.top - gap - tr.height}px`;
      arrow.style.left = `${ax - (cx - tr.width / 2) - 7.5}px`;
    }, 120);
  }
  function hideHoverTip() {
    clearTimeout(hoverTipTimer);
    document.getElementById('iba-tip')?.remove();
  }

  // O <article> da mensagem dona de um grupo de ações (o React pode ter trocado o nó).
  function msgArticleNear(node) {
    for (let n = node; n; n = n.parentElement) {
      const a = n.querySelector && n.querySelector(SEL.message);
      if (a) return a;
    }
    return null;
  }

  // Envio comum (Enter ou botão Enviar, sem a nossa barra de resposta): com a opção de não pular ligada,
  // segura a conversa no item atual, se ele está na tela, ou onde ela estiver (menos no fim dela).
  // O envio com a nossa barra aberta é tratado por sendOwnReply.
  function onUserSend() {
    if (!app.pathId || app.ownReply || app.ownSending || remountGuard) return;
    if (realOnes(SEL.cancelReply).length) return releaseHold(); // resposta do Instagram: pula pro fim, como nele
    if (!holdActive()) return;
    const cur = currentItem();
    const sc = scroller();
    const anchor = anchorOn(cur && sc && findRendered(sc, cur.id)) || (sc && !nearEnd(sc) && scrollAnchor(sc));
    if (anchor) holdThroughJump(anchor);
  }
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      const t = e.target;
      if (t && t.closest && t.closest(SEL.composer) && outsideDialog(t) && !t.closest('#iba-root')) onUserSend();
    },
    true
  );
  window.addEventListener(
    'click',
    (e) => {
      const b = e.target && e.target.closest && e.target.closest(SEL.sendBtn);
      if (b && outsideDialog(b)) onUserSend();
    },
    true
  );

  // Espera a confirmação no store: uma resposta minha a este item, ou uma reação minha nele.
  async function waitHandled(item, kind, sinceTs, timeoutMs = 6000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      await sleep(250);
      const t = readThread();
      if (!t || !t.me) continue;
      if (kind === 'reply') {
        if (t.nodes.some((n) => String(n.sender_fbid) === t.me && +n.timestamp_ms >= sinceTs - 2000 && item.mids.includes(n.replied_to_message_id))) return true;
      } else {
        const m = t.nodes[t.index.get(item.id)];
        if (m && myReaction(t.src, m, t.me)) return true;
      }
    }
    return false;
  }

  /* ---------- envio de resposta (usado pelo visualizador) ---------- */
  // Texto em linhas (sem linhas vazias), pra comparar o que foi digitado com o que está na caixa.
  const lineText = (s) =>
    String(s || '')
      .replace(/\r/g, '')
      .split(/\n+/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
  // Abre a resposta nativa na mensagem e escreve o texto (já em linhas, via lineText), conferindo
  // que a caixa ficou exatamente com ele. Devolve a caixa, ou false (nesse caso nada sobra: a caixa é
  // limpa e o modo resposta, cancelado). beforeClick roda logo antes do clique em Responder.
  // keepDraft: o texto já está na caixa (o rascunho do Instagram sobrevive à troca pro modo resposta),
  // então não é apagado nem redigitado; só conferido. Se sumir, é digitado de novo.
  async function fillReply(item, text, beforeClick, keepDraft) {
    const el = await ensureRendered(item);
    const btn = el && messageAction(el, SEL.replyBtn);
    if (!btn) {
      setStatus('Botão Responder desta mensagem não encontrado.', null, 4000);
      return false;
    }
    let box = composerBox();
    const draft = box ? lineText(box.innerText) : '';
    if (draft && !(keepDraft && draft === text)) {
      setStatus('A caixa de mensagem da DM já tem um rascunho. Envie ou apague antes.', null, 6000);
      return false;
    }
    if (beforeClick) beforeClick();
    btn.click();
    // espera o modo resposta montar (em conversas longas a lista inteira é remontada: pode levar vários
    // segundos) e a caixa nova aparecer; escrever antes disso cairia na caixa que o Instagram vai descartar
    for (let i = 0; i < 100 && !(realOnes(SEL.cancelReply).length && composerBox()); i++) await sleep(50);
    await sleep(50);
    box = composerBox();
    if (!box) {
      await cancelReplyMode();
      setStatus('Caixa de mensagem não encontrada.', null, 4000);
      return false;
    }
    if (!(keepDraft && lineText(box.innerText) === text)) {
      box.focus({ preventScroll: true });
      // linha a linha; entre elas, uma quebra de linha (o mesmo que Shift+Enter no Instagram)
      text.split('\n').forEach((line, i) => {
        if (i > 0) box.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true }));
        document.execCommand('insertText', false, line);
      });
      for (let i = 0; i < 8 && (!composerBox() || lineText(composerBox().innerText) !== text); i++) await sleep(50);
    }
    box = composerBox();
    // trava de segurança: só envia se a caixa tiver exatamente o texto digitado (mesmas linhas)
    if (!box || lineText(box.innerText) !== text) {
      const cleared = await clearComposer(box);
      await cancelReplyMode();
      setStatus(cleared ? 'Algo deu errado ao montar a resposta; nada foi enviado.' : '⚠️ Nada foi enviado, mas sobrou texto na caixa de mensagem. Apague à mão.', null, 7000);
      return false;
    }
    return box;
  }
  async function sendReply(item, text) {
    text = lineText(text);
    if (!text) return false;
    if (!dryRun() && canDirect('reply')) {
      holdForNewMessage();
      const sentAt = Date.now();
      const sent = await directReply(item.id, text);
      if (sent !== null) {
        if (!sent) {
          setStatus('A resposta não foi enviada.', null, 5000);
          return false;
        }
        const ok = await waitHandled(item, 'reply', sentAt, 10000);
        setStatus(ok ? '✓ Resposta enviada.' : 'Resposta enviada, mas ainda não apareceu na conversa. Confira.', null, 4000);
        return ok || true;
      }
    }
    const box = await fillReply(item, text);
    if (!box) return false;
    if (dryRun()) {
      const cleared = await clearComposer(box);
      await cancelReplyMode();
      const lines = text.split('\n').length;
      setStatus(
        `🧪 Teste: resposta "${trunc(text.replace(/\n/g, ' ⏎ '), 40)}"${lines > 1 ? ` (${lines} linhas)` : ''} montada e conferida, mas não enviada.` + (cleared ? '' : ' ⚠️ Sobrou texto na caixa; apague à mão.'),
        null,
        6000
      );
      return 'dry';
    }
    const send = realOnes(SEL.sendBtn).find((b) => visible(b) && outsideDialog(b));
    const sentAt = Date.now();
    if (send) send.click();
    else box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
    const ok = await waitHandled(item, 'reply', sentAt);
    setStatus(ok ? '✓ Resposta enviada.' : 'Resposta enviada, mas ainda não apareceu na conversa. Confira.', null, 4000);
    return ok;
  }

  /* ---------- reação (usada pelo visualizador e pelas teclas 1–6) ---------- */
  // Emoji sem o seletor de variação (o Instagram guarda "❤" e o seletor mostra "❤️").
  const emojiKey = (e) => String(e || '').replace(/️/g, '').trim();
  // add: ainda não reagi · remove: clicar na reação que já é minha · swap: trocar por outra
  // Decide pelo que a barra do painel está mostrando (a reação destacada), pra o resultado sempre bater
  // com o que o usuário vê; sem barra na tela, usa o dado do item.
  function reactionMode(item, emoji) {
    const bar = document.querySelector('#iba-root .iba-rx');
    const current = bar ? (bar.querySelector('.iba-rx-b.on') || {}).textContent || '' : item.react || '';
    return !current ? 'add' : emojiKey(current) === emojiKey(emoji) ? 'remove' : 'swap';
  }
  // Espera o store refletir a reação: expected = emoji (add/swap) ou '' (remove).
  async function waitReaction(item, expected, timeoutMs = 6000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      await sleep(250);
      const t = readThread();
      if (!t || !t.me) continue;
      const m = t.nodes[t.index.get(item.id)];
      if (m && emojiKey(myReaction(t.src, m, t.me)) === emojiKey(expected)) return true;
    }
    return false;
  }
  async function sendReaction(item, emoji, mode = reactionMode(item, emoji)) {
    if (!dryRun() && canDirect('react')) {
      const sent = await directReact(item.id, emoji, mode === 'remove');
      if (sent !== null) {
        if (!sent) {
          setStatus('A reação não foi enviada.', null, 4000);
          return false;
        }
        const ok = await waitReaction(item, mode === 'remove' ? '' : emoji);
        const done = mode === 'remove' ? 'Reação removida' : mode === 'swap' ? `Reação trocada pra ${emoji}` : `Reação ${emoji} enviada`;
        setStatus(ok ? `✓ ${done}` : 'A reação foi enviada, mas ainda não apareceu na conversa. Confira.', null, 3500);
        return ok || true;
      }
    }
    const el = await ensureRendered(item);
    const btn = el && messageAction(el, SEL.reactBtn);
    if (!btn) {
      setStatus('Botão de reação desta mensagem não encontrado.', null, 4000);
      return false;
    }
    btn.click();
    let option = null;
    for (let i = 0; i < 20 && !option; i++) {
      await sleep(100);
      for (const d of realOnes(SEL.dialog)) {
        option = [...d.querySelectorAll('[role="button"]')].find((b) => emojiKey(b.innerText) === emojiKey(emoji));
        if (option) break;
      }
    }
    if (!option) {
      setStatus('O seletor de reações não abriu.', null, 4000);
      return false;
    }
    const verb = mode === 'remove' ? `remover ${emoji}` : mode === 'swap' ? `trocar pra ${emoji}` : `reagir ${emoji}`;
    if (dryRun()) {
      btn.click(); // fecha o seletor
      setStatus(`🧪 Teste: pra ${verb}, a opção foi encontrada no seletor, mas não clicada.`, null, 5000);
      return 'dry';
    }
    // escolher o mesmo emoji de novo remove a reação; outro emoji troca
    option.click();
    const ok = await waitReaction(item, mode === 'remove' ? '' : emoji);
    const done = mode === 'remove' ? 'Reação removida' : mode === 'swap' ? `Reação trocada pra ${emoji}` : `Reação ${emoji} enviada`;
    setStatus(ok ? `✓ ${done}` : `Opção escolhida pra ${verb}, mas a mudança ainda não apareceu na conversa. Confira.`, null, 3500);
    return ok;
  }

  /* ---------- visualizador (O, e navegação dentro dele) ---------- */
  const canOpen = (it) => ['reel', 'post', 'foto', 'video'].includes(it.type) && !it.unav;
  const viewerDialog = () => realOnes(SEL.dialog).find((d) => visible(d) && d.querySelector('video, img') && d.getBoundingClientRect().width > 400) || null;
  function isViewerOpen() {
    const viewerUrl = SEL.viewerPath.test(location.pathname);
    // a URL muda ~70 ms depois do clique e o modal só aparece ~700 ms depois: nesse intervalo o
    // visualizador já conta como aberto, pra o painel trocar na hora (desiste depois de 3 s sem modal)
    if (viewerUrl && app.viewerPendingUntil > Date.now() && realOnes(SEL.message).length) return true;
    if (!viewerDialog()) return false;
    return viewerUrl || !!app.viewerFlag;
  }
  async function openViewer(item) {
    if (!canOpen(item)) {
      setStatus('Este item não abre no visualizador.', null, 3500);
      return false;
    }
    const el = await ensureRendered(item);
    // a mensagem não aparece na conversa (o Instagram esconde alguns compartilhamentos, ex.: post apagado)
    if (!el) return 'missing';
    // a mídia é o maior botão dentro da mensagem (o link pequeno é o @autor, que abre o perfil); ela tem
    // dois botões do mesmo tamanho, um dentro do outro: tenta o de fora e, se nada acontecer, o de dentro
    const big = [...el.querySelectorAll('[role="button"]')].filter((b) => b.getBoundingClientRect().height > 80).sort((a, b) => b.getBoundingClientRect().height - a.getBoundingClientRect().height);
    if (!big.length) {
      setStatus('Mídia desta mensagem não encontrada.', null, 3500);
      return false;
    }
    const inner = big.find((b) => !big.some((o) => o !== b && b.contains(o)));
    const tries = inner && inner !== big[0] ? [big[0], inner] : [big[0]];
    app.viewerFlag = true;
    app.viewerItemId = item.id;
    for (const media of tries) {
      if (!media.isConnected) continue;
      media.click();
      // em conversas longas o Instagram pode levar vários segundos pra montar o post; enquanto a URL já
      // é a do post, ele está abrindo: espera mais. Sem URL nova em 1,5 s, o clique não pegou
      for (let i = 0; i < 120; i++) {
        await sleep(100);
        if (viewerDialog()) return true;
        const opening = SEL.viewerPath.test(location.pathname);
        if (!opening && i >= 15) break;
      }
      if (SEL.viewerPath.test(location.pathname)) break; // abriu a URL mas o modal não veio: não clica de novo
    }
    app.viewerFlag = false;
    setStatus('O visualizador não abriu; o item está destacado na conversa.', null, 4000);
    return false;
  }
  async function closeViewer() {
    const d = viewerDialog();
    if (!d) return true;
    const x = realOnes(SEL.viewerClose).find(visible);
    const target = x && (x.closest('[role="button"], button') || x);
    if (target) target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    // Em conversas longas o modal leva segundos pra sumir depois do "voltar". Clicar na conversa antes
    // disso fecharia de novo, e o segundo "voltar" sairia da conversa: espera ele sumir de verdade.
    // E espera a URL sair do post: com o "voltar" ainda pendente, o próximo post entraria no histórico
    // depois deste, e o "voltar" atrasado cairia na página deste, fora da conversa.
    for (let i = 0; i < 100; i++) {
      await sleep(80);
      if (!viewerDialog() && !SEL.viewerPath.test(location.pathname)) break;
    }
    app.viewerFlag = false;
    return !viewerDialog();
  }
  /* ---------- controles de vídeo no visualizador ----------
   * O vídeo do visualizador não tem barra de progresso nem velocidade. Este bloco põe por cima da parte
   * de baixo do vídeo (à esquerda do botão de volume do Instagram): tempo, barra de progresso clicável
   * e arrastável, e um seletor de velocidade (lembrado pros próximos vídeos). ←/→ voltam/avançam 5 s. */
  const VIDEO_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  const rateLabel = (r) => `${String(r).replace('.', ',')}×`;
  const fmtClock = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  // Área de um elemento que aparece de fato: recortada pela janela e por cada ancestral (até stop) que
  // esconde o que transborda. Num carrossel, os slides vizinhos ficam fora da "janela" do carrossel.
  function shownRect(el, stop) {
    let r = el.getBoundingClientRect();
    let l = Math.max(r.left, 0);
    let t = Math.max(r.top, 0);
    let rt = Math.min(r.right, window.innerWidth);
    let b = Math.min(r.bottom, window.innerHeight);
    for (let a = el.parentElement; a && a !== stop && rt > l && b > t; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      r = a.getBoundingClientRect();
      l = Math.max(l, r.left);
      t = Math.max(t, r.top);
      rt = Math.min(rt, r.right);
      b = Math.min(b, r.bottom);
    }
    return rt > l && b > t ? { width: rt - l, height: b - t } : { width: 0, height: 0 };
  }
  const shownArea = (el, stop) => {
    const s = shownRect(el, stop);
    return s.width * s.height;
  };
  // O vídeo que está na tela no visualizador: a mídia com mais área visível (num carrossel, a maior
  // mídia pode ser um slide vizinho, fora de vista, ou uma foto).
  function viewerVideo() {
    const d = viewerDialog();
    if (!d) return null;
    let best = null;
    let area = 0;
    for (const m of d.querySelectorAll('video, img')) {
      const a = isShown(m) ? shownArea(m, d) : 0;
      if (a > area) (area = a), (best = m);
    }
    return best && best.tagName === 'VIDEO' && area > 20000 && isFinite(best.duration) && best.duration > 0 ? best : null;
  }
  // Celular: o reel abre num player de tela cheia por cima da conversa, sem modal nem mudança de URL.
  // Deslizando, ele segue com reels sugeridos pelo Instagram; o vídeo "atual" é o que ocupa a tela.
  function phoneReelVideo() {
    if (!isPhone() || !app.pathId) return null;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      if (r.width >= window.innerWidth * 0.9 && r.height >= window.innerHeight * 0.6 && r.top > -r.height / 2 && r.top < window.innerHeight / 2 && isFinite(v.duration) && v.duration > 0) return v;
    }
    return null;
  }
  const currentVideo = () => (app.viewerActive ? (app.viewerBusy ? null : viewerVideo()) : phoneReelVideo());
  const wantedRate = () => app.prefs.videoRate || 1;
  let vctl = null; // {el, bar, rail, fill, knob, time, rateBtn, menu, video, dragging, raf, shown}
  function ensureVideoControls() {
    const v = currentVideo();
    if (!v) return removeVideoControls();
    if (!vctl) buildVideoControls();
    vctl.video = v;
    if (!vctl.raf) vctl.raf = requestAnimationFrame(videoFrame);
  }
  // Celular: com uma folha por cima do player, os controles e a pílula somem (ficariam na frente dela).
  function setCovered(on) {
    if (vctl) vctl.el.classList.toggle('iba-covered', on);
    const root = document.getElementById('iba-root');
    if (root) root.classList.toggle('iba-covered', on);
  }
  function removeVideoControls() {
    if (!vctl) return;
    setCovered(false);
    cancelAnimationFrame(vctl.raf);
    vctl.el.remove();
    vctl = null;
  }
  function buildVideoControls() {
    const fill = h('i', { class: 'iba-vc-fill' });
    const knob = h('b', { class: 'iba-vc-knob' });
    const rail = h('div', { class: 'iba-vc-rail' }, fill, knob);
    const track = h('div', { class: 'iba-vc-track', title: 'Clique ou arraste pra ir a outro ponto (←/→: 5 s)' }, rail);
    const time = h('span', { class: 'iba-vc-time' }, '0:00 / 0:00');
    const menu = h(
      'div',
      { class: 'iba-vc-menu' },
      ...VIDEO_RATES.map((r) => h('button', { 'data-rate': String(r), onclick: () => setVideoRate(r) }, rateLabel(r)))
    );
    menu.hidden = true;
    const rateBtn = h('button', { class: 'iba-vc-rate', title: 'Velocidade', onclick: () => (menu.hidden = !menu.hidden) }, rateLabel(wantedRate()));
    const bar = h('div', { class: 'iba-vc-bar' }, time, track, h('div', { class: 'iba-vc-ratewrap' }, rateBtn, menu));
    const el = h('div', { id: 'iba-vctl' }, h('div', { class: 'iba-vc-shade' }), bar);
    // cliques aqui não chegam ao Instagram (o modal fecharia com "clique fora", ou o vídeo pausaria)
    for (const type of ['mousedown', 'mouseup', 'click', 'dblclick', 'pointerdown', 'pointerup', 'wheel']) el.addEventListener(type, (e) => e.stopPropagation());
    const seekAt = (x) => {
      const v = vctl && vctl.video;
      if (!v) return;
      const r = rail.getBoundingClientRect();
      const f = Math.min(1, Math.max(0, (x - r.left) / r.width));
      v.currentTime = f * v.duration;
      paintVideoControls(true);
    };
    track.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      try {
        track.setPointerCapture(e.pointerId); // o arraste continua mesmo saindo da barra
      } catch (err) {
        /* ponteiro sem captura: o clique ainda funciona */
      }
      vctl.dragging = true;
      track.classList.add('drag');
      seekAt(e.clientX);
    });
    track.addEventListener('pointermove', (e) => vctl && vctl.dragging && seekAt(e.clientX));
    const endDrag = () => {
      if (!vctl) return;
      vctl.dragging = false;
      track.classList.remove('drag');
    };
    track.addEventListener('pointerup', endDrag);
    track.addEventListener('pointercancel', endDrag);
    document.body.appendChild(el);
    vctl = { el, bar, rail, fill, knob, time, rateBtn, menu, video: null, dragging: false, raf: 0, lastSec: -1 };
  }
  // Menu de velocidade fecha ao clicar fora dele.
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (vctl && !vctl.menu.hidden && !(e.target.closest && e.target.closest('.iba-vc-ratewrap'))) vctl.menu.hidden = true;
    },
    true
  );
  function setVideoRate(r) {
    app.prefs.videoRate = r;
    savePrefs();
    if (vctl) {
      vctl.menu.hidden = true;
      vctl.rateBtn.textContent = rateLabel(r);
      if (vctl.video) vctl.video.playbackRate = r;
      paintVideoControls(true);
    }
  }
  function seekVideoBy(sec) {
    const v = vctl && vctl.video;
    if (!v) return false;
    v.currentTime = Math.min(v.duration, Math.max(0, v.currentTime + sec));
    paintVideoControls(true);
    return true;
  }
  function paintVideoControls(force) {
    const v = vctl.video;
    const f = v.duration ? v.currentTime / v.duration : 0;
    vctl.fill.style.width = `${f * 100}%`;
    vctl.knob.style.left = `${f * 100}%`;
    const sec = Math.floor(v.currentTime);
    // outro vídeo (próximo slide do carrossel…) também começa em 0:00: redesenha a duração dele
    if (force || sec !== vctl.lastSec || v !== vctl.paintedFor || v.duration !== vctl.paintedDur) {
      vctl.lastSec = sec;
      vctl.paintedFor = v;
      vctl.paintedDur = v.duration;
      vctl.time.textContent = `${fmtClock(v.currentTime)} / ${fmtClock(v.duration)}`;
      for (const b of vctl.menu.children) b.classList.toggle('on', +b.dataset.rate === wantedRate());
    }
  }
  /* ---------- post remontado pelo Instagram depois de um clique ----------
   * No Firefox, o primeiro clique dentro do post aberto faz o Instagram jogar o post inteiro fora e montar
   * de novo (~0,1 s depois): o vídeo novo nasce do começo e os comentários voltam pro topo. Aqui o script
   * guarda o ponto e o estado do vídeo a cada quadro e a rolagem dos comentários no clique; se um vídeo
   * novo aparecer no mesmo lugar logo depois de um clique, devolve o ponto, a pausa e a rolagem. */
  let lastVid = null; // {v, t, paused, left, width, path, at}
  let viewerClick = null; // {at, scroll}: último clique dentro do post aberto
  app.debugRemount = () => ({ lastVid, viewerClick }); // depuração (inspecionar no console)
  // A lista de comentários (o que rola dentro do post).
  function commentsScroller(d) {
    let best = null;
    for (const el of d.querySelectorAll('ul, div')) {
      if (el.scrollHeight <= el.clientHeight + 20 || el.clientHeight < 150) continue;
      const oy = getComputedStyle(el).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && (!best || el.clientHeight > best.clientHeight)) best = el;
    }
    return best;
  }
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!app.viewerActive || app.viewerBusy) return;
      const d = viewerDialog();
      if (!d || !(d.contains(e.target) || (e.target.closest && e.target.closest('#iba-vctl')))) return;
      const sc = commentsScroller(d);
      viewerClick = { at: Date.now(), scroll: sc ? sc.scrollTop : 0, paused: false };
    },
    true
  );
  // Clique pra pausar: no Firefox o Instagram pausa o vídeo e o troca antes de o evento "pause" chegar.
  // Por isso a pausa é anotada no momento em que é pedida ao vídeo atual, logo depois do clique.
  {
    const originalPause = HTMLMediaElement.prototype.pause;
    HTMLMediaElement.prototype.pause = function (...args) {
      if (viewerClick && lastVid && this === lastVid.v && Date.now() - viewerClick.at < 800) {
        viewerClick.paused = true;
        lastVid.t = this.currentTime;
        lastVid.paused = true;
        lastVid.at = Date.now();
      }
      return originalPause.apply(this, args);
    };
  }
  // pausa, avanço e salto do vídeo atual: anotados na hora (os quadros de animação podem atrasar)
  for (const ev of ['pause', 'play', 'timeupdate', 'seeked']) {
    document.addEventListener(
      ev,
      (e) => {
        const s = lastVid;
        if (!s || e.target !== s.v || !s.v.isConnected) return;
        s.t = s.v.currentTime;
        s.paused = s.v.paused;
        s.at = Date.now();
      },
      true
    );
  }
  function trackViewerVideo(v) {
    const prev = lastVid;
    const r = v.getBoundingClientRect();
    if (prev && prev.v !== v && !prev.v.isConnected && !app.viewerBusy) {
      const now = Date.now();
      const sameSpot = Math.abs(r.left - prev.left) < 3 && Math.abs(r.width - prev.width) < 3;
      // (os controles podem sumir por um instante na troca e só voltar no ciclo seguinte: até 2,5 s)
      if (viewerClick && now - viewerClick.at < 3000 && now - prev.at < 2500 && prev.path === location.pathname && sameSpot && prev.t > 0.3) {
        restoreAfterRemount(v, { ...prev, paused: prev.paused || viewerClick.paused }, viewerClick.scroll);
      }
    }
    lastVid = { v, t: v.currentTime, paused: v.paused, left: r.left, width: r.width, path: location.pathname, at: Date.now() };
  }
  function restoreAfterRemount(v, s, scroll) {
    log('Post remontado pelo Instagram depois do clique; devolvendo o vídeo pra', s.t.toFixed(1), 's', s.paused ? '(pausado)' : '');
    // o Instagram zera o tempo ao montar e dá play logo depois: corrige a cada um desses passos. O ponto,
    // por 2 s; a pausa (se o clique foi pra pausar), por até 6 s ou até o próximo clique no post
    const restoredAt = Date.now();
    const holdPause = () => s.paused && Date.now() - restoredAt < 6000 && !(viewerClick && viewerClick.at > restoredAt);
    let placed = false; // o vídeo já chegou ao ponto devolvido: daí em diante, não mexe mais no tempo
    const apply = () => {
      if (!v.isConnected) return;
      // só quando o vídeo está atrás do ponto (o Instagram zerou o tempo): à frente é ele tocando a partir
      // do ponto devolvido, e devolver de novo faria o mesmo trecho repetir (ou, num vídeo curto que deu a
      // volta, voltar pro ponto de novo)
      if (!placed && v.readyState >= 1 && v.currentTime >= s.t - 0.5) placed = true;
      if (!placed && Date.now() - restoredAt < 2000 && v.readyState >= 1) v.currentTime = s.t;
      if (holdPause() && !v.paused) v.pause();
    };
    const events = ['loadedmetadata', 'canplay', 'play', 'playing', 'timeupdate'];
    for (const ev of events) v.addEventListener(ev, apply);
    apply();
    setTimeout(() => {
      for (const ev of events) v.removeEventListener(ev, apply);
    }, 6000);
    // comentários: a lista nova chega vazia e vai crescendo; volta pra mesma altura assim que der
    if (scroll > 0) {
      const t0 = Date.now();
      const fix = () => {
        const d = viewerDialog();
        const sc = d && commentsScroller(d);
        if (sc && Math.abs(sc.scrollTop - scroll) > 2) sc.scrollTop = scroll;
        if ((!sc || Math.abs(sc.scrollTop - scroll) > 2) && Date.now() - t0 < 2000) setTimeout(fix, 100);
      };
      setTimeout(fix, 50);
    }
  }
  // A cada quadro: acompanha o vídeo (posição na tela, progresso) e mantém a velocidade escolhida
  // (o Instagram volta pra 1× quando troca de vídeo).
  function videoFrame() {
    if (!vctl) return;
    vctl.raf = requestAnimationFrame(videoFrame);
    // no feed de reels do celular o vídeo atual muda ao deslizar; no visualizador, quando ele troca ou
    // quando o carrossel passa pra outro slide (conferido a cada ~10 quadros)
    let v = vctl.video;
    vctl.frames = (vctl.frames || 0) + 1;
    if (!app.viewerActive || !v || !v.isConnected || vctl.moving || vctl.frames % 10 === 0) v = vctl.video = currentVideo();
    if (!v) return removeVideoControls();
    if (app.viewerActive) trackViewerVideo(v);
    // carrossel passando de slide: o vídeo desliza de lado. Os controles somem enquanto ele se mexe
    // (ou está mais da metade fora do quadro), em vez de "voar" junto, e voltam quando o slide assenta.
    if (app.viewerActive) {
      const d = viewerDialog();
      const vr = v.getBoundingClientRect();
      // (vídeo que acabou de virar o atual conta como em movimento até a posição dele se repetir)
      const slid = vctl.lastVideo !== v || vctl.lastLeft == null || Math.abs(vr.left - vctl.lastLeft) > 0.5;
      vctl.lastLeft = vr.left;
      vctl.lastVideo = v;
      vctl.moving = !!(slid || (d && vr.width && shownRect(v, d).width < vr.width * 0.5));
      vctl.el.style.visibility = vctl.moving ? 'hidden' : '';
      if (vctl.moving) return;
    }
    if (Math.abs(v.playbackRate - wantedRate()) > 0.01) v.playbackRate = wantedRate();
    const r = v.getBoundingClientRect();
    const st = vctl.el.style;
    const phone = !app.viewerActive;
    vctl.el.classList.toggle('iba-vc-phone', phone);
    setCovered(phone && !!playerSheet());
    if (phone) {
      // compacto, logo acima da caixa "Responda a…" do player (abaixo da linha do áudio)
      const reply = playerReplyBox();
      const bottom = reply ? reply.getBoundingClientRect().top : r.bottom;
      st.left = `${r.left}px`;
      st.top = `${bottom - 22}px`;
      st.width = `${r.width}px`;
      st.height = '22px';
    } else {
      const h64 = 64;
      st.left = `${r.left}px`;
      st.top = `${r.bottom - h64}px`;
      st.width = `${r.width}px`;
      st.height = `${h64}px`;
    }
    paintVideoControls(false);
  }

  /* ---------- véu de carregamento do visualizador ----------
   * Enquanto o script fecha o modal, age na DM e reabre, cobre a tela com um véu escuro que mantém
   * o quadro atual da mídia congelado no lugar (num <canvas>), com um indicador por cima. */
  function largestMedia(container) {
    let best = null;
    let area = 0;
    for (const m of container.querySelectorAll('video, img')) {
      const r = m.getBoundingClientRect();
      if (r.width * r.height > area) (area = r.width * r.height), (best = m);
    }
    return best;
  }
  // O "cartão" do visualizador: primeiro ancestral da mídia bem mais largo que ela (inclui os comentários).
  function findCard(dialog) {
    const media = largestMedia(dialog);
    if (!media) return { media: null, card: null };
    const mr = media.getBoundingClientRect();
    for (let n = media.parentElement; n && n !== dialog; n = n.parentElement) {
      const r = n.getBoundingClientRect();
      if (r.width >= mr.width + 150 && r.height <= window.innerHeight + 2) return { media, card: n };
    }
    return { media, card: null };
  }
  // Retângulo visível do cartão: o contêiner pode ser mais largo que as colunas (centralizadas com
  // espaço vazio), então é a união dos filhos.
  function cardRect(dialog) {
    const { media, card } = findCard(dialog);
    if (!card) return media ? media.getBoundingClientRect() : null;
    let l = Infinity;
    let t = Infinity;
    let r = -Infinity;
    let b = -Infinity;
    for (const ch of card.children) {
      const rr = ch.getBoundingClientRect();
      if (!rr.width || !rr.height) continue;
      l = Math.min(l, rr.left);
      t = Math.min(t, rr.top);
      r = Math.max(r, rr.right);
      b = Math.max(b, rr.bottom);
    }
    return isFinite(l) ? { left: l, top: t, width: r - l, height: b - t } : card.getBoundingClientRect();
  }
  // "Print" da página feito com DOM: copia os elementos do body no estado atual (rolagens incluídas),
  // com os vídeos trocados pelo quadro atual. Fica idêntico à tela e cobre tudo enquanto o script age.
  const SNAP_SKIP = /^(SCRIPT|STYLE|LINK|NOSCRIPT|TEMPLATE|IFRAME|AUDIO|OBJECT|EMBED)$/;
  // Contêiner das "linhas" da conversa (um filho por mensagem, centenas deles): é o que torna a cópia
  // cara depois que o Instagram monta a lista inteira (dezenas de milhares de nós).
  function rowsContainer() {
    const sc = scroller();
    const first = sc && visibleMessages(sc)[0];
    for (let a = first; a && a !== document.body; a = a.parentElement) if (a.parentElement && a.parentElement.children.length > 40) return a.parentElement;
    return null;
  }
  function snapshotPage() {
    const ours = (el) => el.id === 'iba-root' || el.id === 'iba-busy' || el.id === 'iba-style' || el.id === 'iba-vctl';
    const pathOf = (el) => {
      const p = [];
      for (let n = el; n && n !== document.body; n = n.parentElement) p.unshift(Array.prototype.indexOf.call(n.parentElement.children, n));
      return p;
    };
    const rc = rowsContainer();
    // linhas da conversa fora da tela viram caixas vazias com a mesma altura (a cópia só precisa
    // mostrar o que está na tela; as alturas mantêm a posição de rolagem igual à original)
    const vh = window.innerHeight;
    const cloneLite = (el) => {
      if (!rc || !el.contains(rc)) return el.cloneNode(true);
      const c = el.cloneNode(false);
      if (el === rc) {
        for (const row of el.children) {
          const r = row.getBoundingClientRect();
          if (r.bottom > -vh && r.top < vh * 2) c.appendChild(row.cloneNode(true));
          else {
            const cs = getComputedStyle(row);
            const ph = document.createElement('div');
            ph.style.cssText = `height:${r.height}px;margin:${cs.marginTop} ${cs.marginRight} ${cs.marginBottom} ${cs.marginLeft};flex:none`;
            c.appendChild(ph);
          }
        }
      } else for (const ch of el.childNodes) c.appendChild(cloneLite(ch));
      return c;
    };
    // quem rola (com a posição), ignorando o painel, o véu e o miolo da lista de mensagens
    const scrolled = [];
    const scan = (el) => {
      if (ours(el) || el === rc) return;
      if (el.scrollTop || el.scrollLeft) scrolled.push({ path: pathOf(el), top: el.scrollTop, left: el.scrollLeft });
      for (const ch of el.children) scan(ch);
    };
    for (const ch of document.body.children) scan(ch);
    // os vídeos são marcados pra achar a cópia de cada um (parte deles não entra na cópia)
    const videos = [...document.body.querySelectorAll('video')].filter((v) => !v.closest('#iba-root, #iba-busy') && !(rc && rc.contains(v) && v.getBoundingClientRect().bottom < -vh));
    videos.forEach((v, i) => v.setAttribute('data-iba-vi', String(i)));
    const snap = h('div', { id: 'iba-snap', 'aria-hidden': 'true' });
    snap.inert = true;
    // placeholders mantêm os índices dos filhos, usados pra reaplicar as rolagens
    for (const ch of document.body.children) snap.appendChild(ours(ch) || SNAP_SKIP.test(ch.tagName) ? document.createElement('i') : cloneLite(ch));
    for (const v of videos) v.removeAttribute('data-iba-vi');
    const copies = [];
    for (const c of snap.querySelectorAll('video[data-iba-vi]')) copies[+c.getAttribute('data-iba-vi')] = c;
    videos.forEach((v, i) => {
      const copy = copies[i];
      if (!copy) return;
      copy.removeAttribute('data-iba-vi');
      const f = isShown(v) && frozenFrame(v, false);
      if (f) {
        f.canvas.className = copy.className;
        f.canvas.style.cssText = copy.style.cssText + `;width:${f.rect.width}px;height:${f.rect.height}px;display:block`;
        copy.replaceWith(f.canvas);
      } else copy.replaceWith(document.createElement('i'));
    });
    for (const el of snap.querySelectorAll('script, iframe, audio, object, embed')) el.replaceWith(document.createElement('i'));
    for (const el of snap.querySelectorAll('[id]')) el.removeAttribute('id');
    snap.style.background = getComputedStyle(document.body).backgroundColor || getComputedStyle(document.documentElement).backgroundColor;
    return {
      snap,
      restoreScroll() {
        for (const s of scrolled) {
          let n = snap;
          for (const i of s.path) n = n && n.children[i];
          if (n) {
            n.scrollTop = s.top;
            n.scrollLeft = s.left;
          }
        }
      },
    };
  }
  // Cópia estática só do cartão (alternativa se a cópia da página falhar).
  function frozenCard(dialog) {
    const { media, card } = findCard(dialog);
    if (!media) return null;
    if (!card) {
      const f = frozenFrame(media);
      return f && { el: f.canvas, rect: f.rect };
    }
    const cr = card.getBoundingClientRect();
    let clone;
    try {
      clone = card.cloneNode(true);
      const originals = [...card.querySelectorAll('video')];
      const copies = [...clone.querySelectorAll('video')];
      originals.forEach((v, i) => {
        const copy = copies[i];
        if (!copy) return;
        const f = frozenFrame(v, false);
        if (f) {
          f.canvas.className = copy.className;
          f.canvas.style.cssText = copy.style.cssText + `;width:${f.rect.width}px;height:${f.rect.height}px;display:block`;
          copy.replaceWith(f.canvas);
        } else {
          copy.removeAttribute('src');
          copy.removeAttribute('autoplay');
        }
      });
      for (const el of clone.querySelectorAll('[id]')) el.removeAttribute('id');
    } catch (e) {
      return null;
    }
    clone.classList.add('iba-busy-card');
    clone.style.cssText += `;position:fixed;left:${cr.left}px;top:${cr.top}px;width:${cr.width}px;height:${cr.height}px;margin:0;box-sizing:border-box;overflow:hidden;pointer-events:none`;
    // o contêiner pode ser mais largo que as colunas (centralizadas com espaço vazio): o "quadrado"
    // visível é a união dos filhos, e é nele que o indicador fica centralizado
    let l = Infinity;
    let t = Infinity;
    let r = -Infinity;
    let b = -Infinity;
    for (const ch of card.children) {
      const rr = ch.getBoundingClientRect();
      if (!rr.width || !rr.height) continue;
      l = Math.min(l, rr.left);
      t = Math.min(t, rr.top);
      r = Math.max(r, rr.right);
      b = Math.max(b, rr.bottom);
    }
    const rect = isFinite(l) ? { left: l, top: t, width: r - l, height: b - t } : cr;
    return { el: clone, rect };
  }
  function frozenFrame(media, positioned = true) {
    const r = media.getBoundingClientRect();
    const sw = media.videoWidth || media.naturalWidth;
    const sh = media.videoHeight || media.naturalHeight;
    if (!r.width || !r.height || !sw || !sh) return null;
    const dpr = window.devicePixelRatio || 1;
    const c = document.createElement('canvas');
    c.width = Math.round(r.width * dpr);
    c.height = Math.round(r.height * dpr);
    // mesmo enquadramento do Instagram (object-fit: cover)
    const scale = Math.max(r.width / sw, r.height / sh);
    const cw = r.width / scale;
    const ch = r.height / scale;
    try {
      c.getContext('2d').drawImage(media, (sw - cw) / 2, (sh - ch) / 2, cw, ch, 0, 0, c.width, c.height);
    } catch (e) {
      return null;
    }
    if (positioned) {
      c.className = 'iba-busy-frame';
      c.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px`;
    }
    return { canvas: c, rect: r };
  }
  // area: retângulo que ganha a sombra e o indicador no centro (padrão: o cartão do visualizador)
  function showBusy(label, area) {
    hideBusy(true);
    const ov = h('div', { id: 'iba-busy' });
    for (const type of ['mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup', 'wheel']) ov.addEventListener(type, (e) => (e.preventDefault(), e.stopPropagation()));
    const d = area ? null : viewerDialog();
    const rect = area || (d && cardRect(d));
    let snapshot = null;
    try {
      snapshot = snapshotPage();
    } catch (e) {
      log('Cópia da página falhou; usando o véu escuro', e);
    }
    if (snapshot) {
      // a cópia é idêntica à tela: aparece na hora, e só o cartão ganha uma sombra com o indicador
      ov.append(snapshot.snap);
      if (rect) ov.append(h('div', { class: 'iba-busy-shade', style: `left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px` }));
    } else {
      ov.classList.add('dark');
      const frozen = d && frozenCard(d);
      if (frozen) ov.append(frozen.el);
    }
    const box = h('div', { class: 'iba-busy-box' }, h('div', { class: 'iba-spin' }), h('div', { class: 'iba-busy-label' }, label || 'Um instante…'));
    // indicador no centro do cartão
    const cx = rect ? rect.left + rect.width / 2 : window.innerWidth / 2;
    const cy = rect ? rect.top + rect.height / 2 : window.innerHeight / 2;
    box.style.cssText = `left:${cx}px;top:${cy}px`;
    ov.append(box);
    document.body.appendChild(ov);
    if (snapshot) snapshot.restoreScroll();
    void ov.offsetHeight; // força o layout da cópia antes de o modal real fechar
    app.busyEl = ov;
    app.busyLabel = box.querySelector('.iba-busy-label');
    if (reduceMotion() || !ov.animate) return Promise.resolve();
    if (snapshot) {
      // a cópia entra instantânea; só a sombra e o indicador esmaecem
      for (const el of ov.querySelectorAll('.iba-busy-shade, .iba-busy-box')) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
      return Promise.resolve();
    }
    // véu escuro: só depois de opaco o modal pode fechar (senão as DMs aparecem por um instante)
    return ov.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 90, easing: 'ease-out' }).finished.catch(() => {});
  }
  function setBusyLabel(text) {
    if (app.busyLabel && app.busyLabel.isConnected) app.busyLabel.textContent = text;
  }
  async function hideBusy(instant) {
    const ov = app.busyEl;
    app.busyEl = null;
    app.busyLabel = null;
    if (!ov || !ov.isConnected) return;
    if (instant || reduceMotion() || !ov.animate) {
      ov.remove();
      return;
    }
    // espera a mídia do visualizador reaberto ter imagem, pra não revelar um quadro vazio
    const d = viewerDialog();
    for (let i = 0; i < 15 && d; i++) {
      const m = largestMedia(d);
      if (m && ((m.tagName === 'VIDEO' && m.readyState >= 2) || (m.tagName === 'IMG' && m.complete && m.naturalWidth))) break;
      await sleep(100);
    }
    await ov.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: 'ease-in', fill: 'forwards' }).finished.catch(() => {});
    ov.remove();
  }

  // Moldura de toda operação do visualizador: véu por cima, fecha o modal, faz o trabalho, tira o véu.
  // (Clicar em qualquer coisa da DM com o modal aberto faz o Instagram fechá-lo, então ele é fechado direito antes.)
  async function viewerTask(label, work) {
    if (app.viewerBusy) return undefined;
    app.viewerBusy = true;
    removeVideoControls(); // volta sozinho com o próximo vídeo
    await showBusy(label);
    try {
      await closeViewer();
      return await work();
    } finally {
      app.viewerBusy = false;
      hideBusy();
      render();
    }
  }
  // Reabre o visualizador num item; se ele não abre no visualizador, destaca na conversa.
  // Às vezes o Instagram deixa de desenhar a mensagem do item na conversa (não há onde clicar pra abrir):
  // o item fica como atual e o aviso sugere recarregar a página, que faz a mensagem voltar.
  const MISSING_MSG = 'O Instagram não está mostrando a mensagem deste item na conversa. Recarregue a página (F5) pra ela voltar.';
  async function reopenOn(item) {
    app.st.currentId = item.id;
    saveState();
    if (!canOpen(item)) {
      await jumpTo(item);
      setStatus('Este item não abre no visualizador; ele está destacado na conversa.', null, 5000);
      return false;
    }
    const r = await openViewer(item);
    if (r === 'missing') {
      setStatus(MISSING_MSG, null, 12000);
      return false;
    }
    return r;
  }
  // Troca o item mostrado no visualizador.
  function viewerGo(item) {
    if (!item) return;
    return viewerTask(item.type === 'reel' ? 'Abrindo o reel…' : 'Abrindo…', () => reopenOn(item));
  }
  const viewerItem = () => app.items.get(app.viewerItemId) || currentItem();

  // Reagir/responder a partir do visualizador: age na DM e reabre no mesmo item, ou no próximo pendente
  // se "Avançar sozinho" estiver ligado (ou forceAdvance, usado pelo "Enviar + Feito ▶").
  async function viewerAct(kind, payload, opts = {}) {
    const it = viewerItem();
    if (!it || app.viewerBusy) return false;
    // antes de tudo: o item aberto vira o atual da fila, e é dele que ela continua
    if (app.st.currentId !== it.id) {
      app.st.currentId = it.id;
      saveState();
    }
    const mode = kind === 'react' ? reactionMode(it, payload) : 'reply';
    // envio direto: o visualizador fica aberto (nada de fechar, mexer na conversa e reabrir)
    if (dryRun() || canDirect(kind)) {
      const fast = await viewerActDirect(it, kind, payload, mode, opts);
      if (fast !== null) return fast;
    }
    const label = mode === 'reply' ? 'Enviando resposta…' : mode === 'remove' ? 'Removendo a reação…' : mode === 'swap' ? `Trocando pra ${payload}…` : `Reagindo ${payload}…`;
    const r = await viewerTask(label, async () => {
      const res = kind === 'react' ? await sendReaction(it, payload, mode) : await sendReply(it, payload);
      // remover uma reação não conta como "tratar" o item: não avança
      const advance = !!res && (opts.forceAdvance || app.st.settings.autoAdvance) && mode !== 'remove';
      if (res) setBusyLabel(advance ? (res === 'dry' ? '🧪 Ensaio feito · abrindo o próximo…' : '✓ Feito · abrindo o próximo…') : res === 'dry' ? '🧪 Ensaio feito · voltando…' : '✓ Pronto · voltando…');
      let target = it;
      if (advance) {
        if (res !== 'dry' && !isDone(it)) {
          pushUndo(it.id);
          app.st.manual[it.id] = 'd';
        }
        target = nextPendingFrom(it);
        if (!target) setStatus('🎉 Não há mais pendentes depois deste.', null, 5000);
      }
      if (target) await reopenOn(target);
      else saveState();
      return res;
    });
    return r || false;
  }
  // viewerAct pelo envio direto. Devolve null se o envio direto não está disponível (usa o caminho antigo).
  async function viewerActDirect(it, kind, payload, mode, opts) {
    if (app.viewerBusy) return false;
    app.viewerBusy = true;
    render();
    let res;
    try {
      if (dryRun()) res = 'dry';
      else {
        holdForNewMessage();
        const sentAt = Date.now();
        res = kind === 'react' ? await directReact(it.id, payload, mode === 'remove') : await directReply(it.id, lineText(payload));
        if (res) {
          // espera o store confirmar (o item vira "respondido/reagido")
          if (kind === 'react') await waitReaction(it, mode === 'remove' ? '' : payload, 8000);
          else await waitHandled(it, 'reply', sentAt, 8000);
          if (!app.loading) refreshFrom(readThread());
        }
      }
    } finally {
      app.viewerBusy = false;
    }
    if (res === null) return null;
    if (!res) {
      setStatus(kind === 'react' ? 'A reação não foi enviada.' : 'A resposta não foi enviada; o texto continua na caixa.', null, 5000);
      render();
      return false;
    }
    const dry = res === 'dry' ? '🧪 Ensaio: ' : '✓ ';
    const what = mode === 'reply' ? 'Resposta enviada' : mode === 'remove' ? 'Reação removida' : mode === 'swap' ? `Reação trocada pra ${payload}` : `Reação ${payload} enviada`;
    // remover uma reação não conta como "tratar" o item: não avança
    const advance = (opts.forceAdvance || app.st.settings.autoAdvance) && mode !== 'remove';
    if (advance) {
      if (res !== 'dry' && !isDone(it)) {
        pushUndo(it.id);
        app.st.manual[it.id] = 'd';
      }
      const target = nextPendingFrom(it);
      if (target) {
        setStatus(`${dry}${what} · abrindo o próximo…`, null, 3000);
        await viewerGo(target);
      } else {
        saveState();
        render();
        setStatus('🎉 Não há mais pendentes depois deste.', null, 5000);
      }
    } else {
      saveState();
      render();
      setStatus(`${dry}${what}.`, null, 3500);
    }
    return res;
  }
  app.debugBusy = { show: showBusy, hide: hideBusy }; // depuração (inspecionar o véu no console)
  const viewerReact = (emoji) => viewerAct('react', emoji);
  const viewerReply = (text) => (normText(text) ? viewerAct('reply', text) : false);
  async function actOpen() {
    if (resumeFirst()) return;
    const cur = currentItem();
    if (cur && (await openViewer(cur)) === 'missing') setStatus(MISSING_MSG, null, 12000);
  }

  /* ---------- player de reels do celular ----------
   * No celular o reel abre num player de tela cheia por cima da conversa (sem modal nem URL nova); ele
   * já tem resposta e reações do Instagram pra mensagem. Aqui entra uma mini-barra da fila no topo
   * (◀ / Feito ▶ / Pular ▶ / ↶): trocar de item fecha o player, pula na conversa e reabre no próximo,
   * por baixo do véu. Posts no celular abrem numa página separada, então neles o player não reabre:
   * o item fica destacado na conversa. */
  const PLAYER_TYPES = new Set(['reel', 'video']);
  // (a cópia da tela usada no véu também tem essa caixa: não conta)
  const playerReplyBox = () => realOnes('[placeholder^="Responda a"], [placeholder^="Reply to"]').find((x) => x.getBoundingClientRect().height > 0) || null;
  const phonePlayerOpen = () => isPhone() && !!phoneReelVideo() && !!playerReplyBox();
  // Folha do Instagram por cima do player (comentários, compartilhar, "mais"): o fundo dela cobre também a
  // caixa "Responda a…". Devolve esse fundo, ou null.
  function playerSheet() {
    const box = playerReplyBox();
    if (!box) return null;
    const r = box.getBoundingClientRect();
    const top = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2).find((e) => !e.closest('#iba-root, #iba-vctl, #iba-busy, #iba-confirm'));
    if (!top || top.contains(box) || box.contains(top)) return null;
    for (let e = top; e && e !== document.body && !e.contains(box); e = e.parentElement) {
      if (getComputedStyle(e).position === 'fixed' && e.offsetHeight >= window.innerHeight * 0.9) return e;
    }
    return null;
  }
  // No primeiro vídeo aberto depois de carregar a página, o Instagram dá foco na caixa de mensagem da DM,
  // que está atrás do player: o teclado abre à toa e o que se digita cai nela. Tira na hora se o último
  // toque foi na mídia de uma mensagem (o foco chega antes do player) ou se o player já está na tela.
  // O mesmo acontece ao abrir uma conversa pela caixa de entrada: tira se ainda não houve toque dentro dela.
  let mediaTapAt = 0; // último toque na tela, se foi na mídia de uma mensagem (senão, 0)
  let tapPath = ''; // endereço em que foi o último toque
  window.addEventListener(
    'pointerdown',
    (e) => {
      tapPath = location.pathname;
      const b = e.target && e.target.closest && e.target.closest(SEL.message) && e.target.closest('[role="button"]');
      mediaTapAt = b && b.getBoundingClientRect().height > 80 ? Date.now() : 0;
    },
    true
  );
  function dropComposerFocus() {
    const a = document.activeElement;
    if (!a || !isPhone() || !a.closest || a.closest('#iba-root')) return;
    const box = a.closest(SEL.composer);
    if (box && (tapPath !== location.pathname || Date.now() - mediaTapAt < 3000 || playerReplyBox())) {
      log('Foco na caixa da DM sem toque nela: removido');
      a.blur();
    }
  }
  document.addEventListener('focusin', dropComposerFocus, true);
  // a mensagem tocada por último é a que o player abre
  window.addEventListener(
    'pointerdown',
    (e) => {
      const a = e.target && e.target.closest && e.target.closest(SEL.message);
      const id = a && !a.closest('#iba-root') && msgIdOfEl(a);
      if (id) app.lastTap = { id, at: Date.now() };
      // toque no × do player: a pílula já começa a sumir, junto com a animação de fechar do Instagram
      if (app.phonePlayer && !app.playerBusy) {
        const b = playerBackButton();
        if (b && (b === e.target || b.contains(e.target))) startPillClose();
      }
      // o player pode abrir (toque numa mensagem) ou fechar (toque com ele aberto): confere a cada 60 ms
      // por uns segundos, em vez de esperar o ciclo de 1 s (só o player, sem reler a conversa)
      if (isPhone() && (id || app.phonePlayer)) watchPlayer();
    },
    true
  );
  let watchTimer = 0;
  function watchPlayer() {
    clearTimeout(watchTimer);
    let n = 0;
    const run = () => {
      // (checkPhonePlayer também reposiciona a pílula conforme o cabeçalho do player assenta)
      if (app.pathId) checkPhonePlayer();
      dropComposerFocus(); // o foco pode ter vindo pouco antes de o player surgir
      if (++n < 45) watchTimer = setTimeout(run, 60);
    };
    watchTimer = setTimeout(run, 60);
  }
  // Toque sintético completo (o Instagram móvel reage a eventos de ponteiro, não só ao click).
  function tapEl(el) {
    const r = el.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, pointerId: 1, pointerType: 'touch', isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointerdown', o));
    el.dispatchEvent(new MouseEvent('mousedown', o));
    el.dispatchEvent(new PointerEvent('pointerup', o));
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.dispatchEvent(new MouseEvent('click', o));
  }
  // Botão "Fechar" (×) do player: o do canto superior esquerdo que está por cima de tudo (o "Voltar" da
  // conversa fica no mesmo canto, só que por baixo do player).
  function playerBackButton() {
    for (const s of document.querySelectorAll('svg[aria-label="Fechar"], svg[aria-label="Close"]')) {
      const r = s.getBoundingClientRect();
      if (!r.width || r.top > 80 || inSnap(s)) continue;
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (top && (top === s || s.contains(top))) return s.closest('[role="button"], button, a') || s;
    }
    return null;
  }
  // b: o × achado antes do véu cobrir a tela (com o véu, "o que está por cima" seria ele)
  async function closePhonePlayer(b = playerBackButton()) {
    if (b) tapEl(b);
    for (let i = 0; i < 30 && phonePlayerOpen(); i++) await sleep(100);
    return !phonePlayerOpen();
  }
  // Botão de som (mudo/com som) no cabeçalho do player: o que está por cima, no canto superior direito.
  function playerMuteRect() {
    for (const s of document.querySelectorAll('svg[aria-label]')) {
      if (!/áudio|audio|som\b|sound/i.test(s.getAttribute('aria-label') || '') || inSnap(s)) continue;
      const r = s.getBoundingClientRect();
      if (!r.width || r.top > 90 || r.left < window.innerWidth / 2) continue;
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!top || !(top === s || s.contains(top) || top.contains(s))) continue;
      return (s.closest('[role="button"], button') || s).getBoundingClientRect();
    }
    return null;
  }
  // O botão de som só quando parado: o player entra deslizando da direita, e medir no meio do
  // caminho deixaria a pílula em cima dele. Parado = mesma posição há pelo menos 50 ms.
  let muteSeen = null;
  function settledMuteRect() {
    const r = playerMuteRect();
    if (!r || r.right > window.innerWidth) {
      muteSeen = null;
      return null;
    }
    const now = Date.now();
    if (!muteSeen || Math.abs(muteSeen.left - r.left) >= 1 || Math.abs(muteSeen.top - r.top) >= 1) {
      muteSeen = { left: r.left, top: r.top, since: now };
      return null;
    }
    return now - muteSeen.since >= 50 ? r : null;
  }
  function enterPlayer(id) {
    const it = app.items.get(id);
    app.phonePlayer = true;
    app.playerItemId = id;
    app.playerHandled = !!(it && it.handled);
    watchPlayer(); // o player entra deslizando: acompanha até assentar (vale também pro Feito/Pular)
  }
  // Toque no × do player: esconde a pílula já; ela reaparece na barra da conversa quando o player
  // terminar de fechar (render) ou, se ele não fechar, de volta no cabeçalho do player (applyPos).
  function startPillClose() {
    const root = document.getElementById('iba-root');
    const pill = root && !app.playerExpanded && root.querySelector(':scope > .iba-pill:not(.iba-ghost)');
    if (!pill) return;
    root.dataset.spot = 'closing';
    root.dataset.pendingAt = String(Date.now());
    hidePill(pill, true);
  }
  async function openPhonePlayer(item) {
    const el = await ensureRendered(item);
    // a mídia tem dois botões do mesmo tamanho, um dentro do outro: o de fora é a bolha da mensagem
    // (toque, toque duplo = curtir); o de dentro é o que abre o player
    const big = el ? [...el.querySelectorAll('[role="button"]')].filter((b) => b.getBoundingClientRect().height > 80) : [];
    const media = big.find((b) => !big.some((o) => o !== b && b.contains(o)));
    if (!media) return false;
    app.lastTap = { id: item.id, at: Date.now() };
    media.click();
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if (phonePlayerOpen()) {
        enterPlayer(item.id);
        return true;
      }
    }
    return false;
  }
  // Troca o item do player (fecha, pula na conversa, reabre), por baixo do véu.
  async function playerGo(item) {
    if (!item || app.playerBusy) return;
    app.playerBusy = true;
    const close = playerBackButton();
    render();
    await showBusy(PLAYER_TYPES.has(item.type) && !item.unav ? 'Abrindo…' : 'Voltando à conversa…', { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight });
    try {
      await closePhonePlayer(close);
      app.phonePlayer = false;
      app.st.currentId = item.id;
      saveState();
      if (PLAYER_TYPES.has(item.type) && !item.unav) {
        if (!(await openPhonePlayer(item))) {
          await jumpTo(item);
          setStatus('O reel não abriu; ele está destacado na conversa.', null, 4000);
        }
      } else await jumpTo(item);
    } finally {
      app.playerBusy = false;
      hideBusy();
      render();
    }
  }
  // O player já está entrando, mas o vídeo dele ainda carrega (até ~1 s): a pílula da conversa some já,
  // sem esperar o vídeo. Se o player sumir ou o vídeo não vier, ela volta.
  function earlyPillOut(open) {
    if (open || app.phonePlayer) return void (app.pillEarly = 0);
    const root = document.getElementById('iba-root');
    const pill = root && root.querySelector(':scope > .iba-pill:not(.iba-ghost)');
    if (app.pillEarly) {
      if (playerReplyBox() && Date.now() - app.pillEarly < 5000) return;
      app.pillEarly = 0;
      if (pill && pill.dataset.ibaHidden) revealPill(root, pill, root.style.left, root.style.right, root.style.top);
      return;
    }
    const tap = app.lastTap;
    if (!pill || !isPhone() || app.view !== 'main' || root.dataset.spot !== 'slot' || !tap || tap.early || Date.now() - tap.at > 3000) return;
    if (!queue().includes(app.msgToItem.get(tap.id)) || !playerReplyBox()) return;
    tap.early = true; // uma vez por toque
    app.pillEarly = Date.now();
    hidePill(pill, true);
  }
  // A cada ciclo: percebe o player abrindo/fechando, e o item virando "respondido/reagido" pelos
  // controles do próprio player (com "Avançar sozinho", marca como feito e abre o próximo).
  function checkPhonePlayer() {
    if (app.playerBusy || app.viewerActive) return;
    const open = !!(app.st && app.st.startConfirmed && app.view === 'main' && phonePlayerOpen());
    earlyPillOut(open);
    if (open && !app.phonePlayer) {
      const tap = app.lastTap && Date.now() - app.lastTap.at < 8000 ? app.lastTap : null;
      const it = tap && app.msgToItem.get(tap.id);
      // (abrir um item tocando nele não muda o item atual da fila: a barra age no item aberto)
      if (it && queue().includes(it)) {
        app.playerExpanded = false; // aberto pelo usuário: a barra começa recolhida
        enterPlayer(it.id);
        render();
      }
    } else if (!open && app.phonePlayer) {
      app.phonePlayer = false;
      render();
      ensureHighlight();
    }
    if (!app.phonePlayer) return;
    // mantém a pílula no lugar certo do cabeçalho do player (ele pode ter entrado deslizando)
    const root = document.getElementById('iba-root');
    if (root && root.firstElementChild) applyPos(root);
    const it = app.items.get(app.playerItemId);
    if (!it || !it.handled || app.playerHandled) return;
    app.playerHandled = true;
    if (!app.st.settings.autoAdvance) return render();
    if (!isDone(it)) {
      pushUndo(it.id);
      app.st.manual[it.id] = 'd';
    }
    const q = queue();
    const next = nextPendingAfter(q, q.indexOf(it));
    if (next) playerGo(next);
    else {
      saveState();
      setStatus('🎉 Não há mais pendentes depois deste.', null, 5000);
      render();
    }
  }
  // Mini-barra da fila no topo do player (e na página de um post da fila, ver checkPostPage).
  function playerBar() {
    const q = queue();
    const onPost = app.view === 'post';
    const it = actingItem(q);
    const i = it ? q.indexOf(it) : -1;
    const T = it && TYPES[it.type];
    const who = it && it.author ? '@' + it.author.replace(/^@/, '') : '';
    const busy = app.playerBusy || app.postBusy;
    const toggle = () => {
      app.playerExpanded = !app.playerExpanded;
      render();
    };
    // recolhida (sempre, ao abrir o player): só uma pílula no cabeçalho, pra não cobrir o vídeo
    if (!app.playerExpanded) {
      app.statusEl = null;
      return h('button', { class: 'iba-pill iba-ppill' + (onPost ? '' : ' iba-glass') + (it && isDone(it) ? ' done' : ''), title: 'Mostrar a barra da fila', onclick: toggle }, h('span', null, it && isDone(it) ? '✓' : '📥'), h('span', null, `${i + 1}/${q.length}`));
    }
    const mid = it && isDone(it) ? doneButton(busy) : h('button', { class: 'iba-btn primary iba-done-next' + (it && it.handled ? ' pulse' : ''), disabled: busy || !it, onclick: actDone }, 'Feito ▶');
    app.statusEl = h('div', { class: 'iba-status' });
    const bar = h(
      'div',
      { class: 'iba-pbar' },
      h(
        'div',
        { class: 'iba-pbar-info' },
        T ? `${T.icon} ${i + 1} de ${q.length}` : '📥',
        it && it.by ? avatar(it.by) : '',
        who ? h('span', { class: 'iba-pbar-who' }, who) : '',
        testBadge(),
        h('button', { class: 'iba-ib iba-pbar-min', title: onPost ? 'Recolher' : 'Recolher (pra ver o vídeo inteiro)', onclick: toggle }, '–')
      ),
      h(
        'div',
        { class: 'iba-pbar-row' },
        h('button', { class: 'iba-btn', title: 'Item anterior', onclick: actPrev, disabled: busy || i <= 0 }, '◀'),
        mid,
        // item já feito: não há o que "pular", é só ir pro próximo
        h('button', { class: 'iba-btn', title: 'Vai pro próximo pendente', onclick: actNext, disabled: busy || !it || !nextPendingAfter(q, i) }, it && isDone(it) ? 'Próximo ▶' : 'Pular ▶'),
        h('button', { class: 'iba-btn', title: 'Desfazer', onclick: actUndo, disabled: busy || !app.st.undo.length }, '↶')
      ),
      app.statusEl
    );
    paintStatus();
    return bar;
  }

  /* ---------- celular: página do post (/p/…) ----------
   * No celular, tocar num post da conversa troca de página (a conversa sai da tela). Se o post é um
   * item da fila, a mesma mini-barra do player aparece ali (recolhida no cabeçalho). Feito, Pular,
   * ◀ e ↶ salvam o estado e voltam pra conversa (history.back); na volta, resume() abre o item
   * escolhido (reel no player, post na página dele) ou, pelo "‹" do Instagram, destaca o post. */
  const postCodeFromPath = () => {
    const m = location.pathname.match(/\/(?:p|reel|reels|tv)\/([^/?#]+)/);
    return m ? m[1] : null;
  };
  // Chamado pelo tick fora da conversa. true = está na página de um post da fila (barra mostrada).
  function checkPostPage() {
    if (!isPhone()) return false;
    const code = postCodeFromPath();
    if (!code) return false;
    // acabou de sair da conversa pra cá: descobre o item pelo código do post
    if (app.pathId && app.st && app.st.startConfirmed) {
      const it = queue().find((x) => x.code === code);
      if (!it) return false;
      // (o post aberto não vira o item atual da fila: a barra age nele)
      app.postVisit = { pathId: app.pathId, itemId: it.id, target: null };
      app.pathId = null;
      app.threadFbid = null;
      app.cancelLoad = true;
      if (app.picking) stopPicking();
      app.phonePlayer = false;
      if (!app.playerBusy) app.playerExpanded = false; // aberto pela barra (Feito/Pular/◀): fica como estava
      app.postBusy = false;
      app.view = 'post';
      render();
      return true;
    }
    // voltou pra página do post (ex.: foi ao perfil de quem postou e voltou)
    const pv = app.postVisit;
    const it = pv && app.items.get(pv.itemId);
    if (!it || it.code !== code) return false;
    if (app.view !== 'post') {
      app.view = 'post';
      app.playerExpanded = false;
      app.postBusy = false;
      render();
    } else {
      const root = document.getElementById('iba-root');
      if (root && root.firstElementChild) applyPos(root); // acompanha o cabeçalho da página
    }
    return true;
  }
  // Ação da mini-barra na página do post: o mesmo post fica; outro item = volta à conversa e abre ele.
  async function postGo(item) {
    const pv = app.postVisit;
    if (!pv || app.postBusy) return;
    if (!item || item.id === pv.itemId) {
      refreshCurrent();
      return;
    }
    pv.target = item.id;
    app.st.currentId = item.id;
    saveState();
    app.postBusy = true;
    render();
    // o véu entra já (cópia desta página) e só sai com o item novo aberto (openFromConversation)
    // ou destacado na conversa (resume): a conversa não aparece no meio do caminho
    const opens = !item.unav && (PLAYER_TYPES.has(item.type) || !!item.code);
    await showBusy(opens ? 'Abrindo…' : 'Voltando à conversa…', { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight });
    const veil = app.busyEl;
    setTimeout(() => app.busyEl === veil && hideBusy(), 12000); // não voltou à conversa: não fica preso
    history.back();
  }
  // Abre um post da conversa na página dele (o link do post dentro da mensagem).
  async function openPostPage(item) {
    const el = await ensureRendered(item);
    const link = el && item.code && [...el.querySelectorAll('a[href]')].find((a) => (a.getAttribute('href') || '').includes(`/${item.code}`));
    if (!link) return false;
    app.lastTap = { id: item.id, at: Date.now() };
    link.click();
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if (postCodeFromPath() === item.code) return true;
    }
    return false;
  }
  // De volta à conversa pela mini-barra do post: abre o item escolhido, por baixo do véu.
  async function openFromConversation(item) {
    app.playerBusy = true;
    // o véu do postGo ainda está na tela: continua ele (outro showBusy copiaria a conversa)
    if (app.busyEl && app.busyEl.isConnected) setBusyLabel('Abrindo…');
    else await showBusy('Abrindo…', { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight });
    let ok = false;
    try {
      ok = PLAYER_TYPES.has(item.type) ? await openPhonePlayer(item) : item.code ? await openPostPage(item) : false;
      if (!ok) await jumpTo(item);
    } finally {
      app.playerBusy = false;
      hideBusy();
      render();
    }
    if (!ok && (PLAYER_TYPES.has(item.type) || item.code)) setStatus('O item não abriu; ele está destacado na conversa.', null, 4000);
  }
  // Cabeçalho da página do post ("‹ Post") e barra de navegação de baixo, pra posicionar a barra.
  function postHeaderRect() {
    for (const s of document.querySelectorAll('svg[aria-label="Voltar"], svg[aria-label="Back"]')) {
      if (inSnap(s)) continue;
      const r = s.getBoundingClientRect();
      if (r.width && r.top >= 0 && r.top < 60) return r;
    }
    return null;
  }
  function bottomNavTop() {
    let top = window.innerHeight;
    for (const a of document.querySelectorAll('a[href="/direct/inbox/"], a[href="/explore/"], a[href="/reels/"]')) {
      const r = a.getBoundingClientRect();
      if (r.height && r.top > window.innerHeight * 0.75) top = Math.min(top, r.top);
    }
    return top;
  }
  // Quando o visualizador abre (pelo script ou por clique do usuário), descobre qual item é.
  function onViewerOpened() {
    const m = location.pathname.match(SEL.viewerPath);
    const code = m && m[1];
    const sameCode = (x) => !!(x && code && x.code === code);
    const byScript = app.viewerFlag ? app.items.get(app.viewerItemId) : null;
    // aberto por clique: a mensagem clicada diz o item até sem código na URL, ou com o mesmo post enviado
    // mais de uma vez (em conversas longas, o visualizador pode levar segundos pra abrir)
    const tap = !byScript && app.lastTap && Date.now() - app.lastTap.at < 15000 ? app.msgToItem.get(app.lastTap.id) : null;
    const it = [byScript, tap].find(sameCode) || app.sorted.find(sameCode) || byScript || tap;
    app.viewerItemId = it ? it.id : app.st && app.st.currentId;
    // (aberto por clique, o item só vira o atual da fila ao responder ou reagir: ver viewerAct)
  }

  /* ---------- definição do início ---------- */
  function openSetup() {
    if (!app.st) app.st = normalizeState(storage.get('state:' + app.pathId, null));
    app.view = 'setup';
    app.setupImport = false;
    app.previewItem = null;
    render();
  }
  async function previewFromDate(dayStr) {
    const ts = parseDay(dayStr);
    if (!isFinite(ts)) {
      setStatus('Data inválida.', null, 3000);
      return;
    }
    await loadHistory(ts - 1, 'Carregando histórico');
    const it = app.sorted.find((x) => x.ts >= ts && eligible(x));
    if (!it) {
      setStatus('Nenhum item recebido a partir dessa data.', null, 4000);
      return;
    }
    showPreview(it, `Primeiro item a partir de ${fmtDay.format(ts)}.`);
  }
  async function previewSuggestion() {
    const yearAgo = Date.now() - 365 * 864e5;
    const handledEligible = () => app.sorted.filter((x) => x.handled && eligible(x));
    await loadHistory(yearAgo, 'Procurando o último item que você já tratou', () => handledEligible().length > 0);
    const handled = handledEligible();
    if (!handled.length) {
      setStatus('Nenhuma reação ou resposta sua encontrada. Use a data ou o clique.', null, 5000);
      return;
    }
    const last = handled[handled.length - 1];
    const it = app.sorted.find((x) => x.ts > last.ts && eligible(x) && !x.handled);
    if (!it) {
      setStatus('Você já tratou tudo depois do último item respondido.', null, 4000);
      return;
    }
    showPreview(it, `Logo depois do último item que você tratou (${fmtShort.format(last.ts)}).`);
  }
  function showPreview(it, note) {
    app.previewItem = it;
    app.previewNote = note || '';
    app.view = 'preview';
    render();
    jumpTo(it);
  }
  function confirmStart() {
    const it = app.previewItem;
    if (!it) return;
    app.st.startTs = it.ts;
    app.st.startConfirmed = true;
    app.st.currentId = null;
    app.previewItem = null;
    app.view = 'main';
    // conversa recém-configurada abre o painel no estado padrão: aberto, seções recolhidas, sem lista
    app.prefs.collapsed = false;
    app.prefs.list = false;
    for (const key of Object.keys(app.prefs.open)) app.prefs.open[key] = false;
    savePrefs();
    const q = queue();
    const first = q.find((x) => !isDone(x)) || q[0];
    if (first) app.st.currentId = first.id;
    go(first);
  }

  /* ---------- escolher início clicando ---------- */
  function startPicking() {
    app.picking = true;
    document.body.classList.add('iba-picking');
    setStatus('Clique na mensagem que será o início da fila. Esc cancela.');
    render();
  }
  function stopPicking() {
    app.picking = false;
    document.body.classList.remove('iba-picking');
    setStatus('');
    render();
  }
  function pickHandler(e) {
    if (!app.picking) return;
    if (e.target.closest && e.target.closest('#iba-root')) return;
    const art = e.target.closest && e.target.closest(SEL.message);
    if (!art) return;
    // impede que o Instagram abra o reel/post ao clicar
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type !== 'click') return;
    const id = msgIdOfEl(art);
    const src = relaySource();
    const rec = id && src && src.get(RELAY.messagePrefix + id);
    let it = id && app.msgToItem.get(id);
    if (!it && rec) it = app.sorted.find((x) => x.ts >= +rec.timestamp_ms && eligible(x));
    stopPicking();
    if (!it) {
      setStatus('Nenhum item recebido a partir dessa mensagem.', null, 4000);
      return;
    }
    showPreview(it, 'Mensagem escolhida por clique.');
  }
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) window.addEventListener(type, pickHandler, true);

  /* ---------- backup ---------- */
  async function copyBackup() {
    const data = JSON.stringify({ v: 1, pathId: app.pathId, state: app.st, items: app.sorted });
    try {
      await navigator.clipboard.writeText(data);
      setStatus('Backup copiado para a área de transferência.', null, 3500);
    } catch (e) {
      setStatus('Não foi possível copiar o backup.', null, 3500);
    }
  }
  function restoreBackup() {
    const txt = window.prompt('Cole aqui o backup copiado antes:');
    if (!txt) return;
    try {
      const d = JSON.parse(txt);
      if (!d || !d.state) throw new Error('formato');
      app.st = normalizeState(d.state);
      app.items = new Map();
      for (const it of d.items || []) app.items.set(it.id, it);
      app.sorted = [...app.items.values()].sort((a, b) => a.ts - b.ts);
      app.msgToItem = new Map();
      for (const it of app.sorted) for (const m of it.mids) app.msgToItem.set(m, it);
      saveState();
      saveItems();
      app.view = app.st.startConfirmed ? 'main' : 'setup';
      setStatus('Backup restaurado.', null, 3000);
      resume();
    } catch (e) {
      setStatus('Backup inválido.', null, 3500);
    }
  }
  let resetArmed = 0;
  function resetAll(btn) {
    if (Date.now() - resetArmed > 4000) {
      resetArmed = Date.now();
      btn.textContent = 'Clique de novo para zerar';
      setTimeout(() => btn.isConnected && (btn.textContent = 'Zerar progresso'), 4000);
      return;
    }
    resetArmed = 0;
    // guarda a hora do "zerar" (em vez de apagar o estado): assim ele também vale nos outros aparelhos
    app.st = normalizeState(null);
    app.st.resetAt = Date.now();
    saveState();
    app.view = 'setup';
    setStatus('Progresso zerado.', null, 3000);
    render();
  }

  /* =====================================================================
   * CICLO DE VIDA
   * ===================================================================== */
  function refreshFrom(t) {
    if (!t || !t.nodes.length) return false;
    if (storage.get('itemRule:' + app.pathId, 0) !== ITEM_RULE) {
      // fila lida com uma regra antiga de separar pessoas e textos: relê (o que foi marcado não se perde)
      app.items = new Map();
      app.sorted = [];
      app.msgToItem = new Map();
      storage.del('items:' + app.pathId);
      storage.del('cover:' + app.pathId);
      storage.set('itemRule:' + app.pathId, ITEM_RULE);
    }
    const changed = mergeIndex(buildItems(t), t);
    if (changed) saveItems();
    noteCover(t);
    return changed;
  }
  // Trecho da conversa já lido neste aparelho, sem buracos: {from, to}. A sincronização traz só o
  // progresso; a lista de itens vem das mensagens carregadas aqui. Num aparelho novo (ou depois de muitas
  // mensagens novas) só as recentes estão lidas, e o primeiro pendente delas não é o da fila.
  const coverOf = () => storage.get('cover:' + app.pathId, null);
  function noteCover(t) {
    if (!app.pathId) return;
    rememberName();
    const from = t.hasMore ? t.oldestTs : 0;
    const to = +t.nodes[t.nodes.length - 1].timestamp_ms;
    const c = coverOf();
    app.coverGap = !!(c && from > c.to); // buraco entre o que já foi lido e o que está carregado
    if (app.coverGap) return;
    const next = c ? { from: Math.min(c.from, from), to: Math.max(c.to, to) } : { from, to };
    if (!c || c.from !== next.from || c.to !== next.to) storage.set('cover:' + app.pathId, next);
  }
  // Até onde falta carregar pra fila estar completa: o início dela ou, se já foi lida, o fim do trecho lido.
  // A fila ainda não foi toda lida neste aparelho: as contagens e o primeiro pendente seriam parciais.
  function queuePartial() {
    if (!app.pathId || !app.st || !app.st.startConfirmed) return false;
    const c = coverOf();
    return !c || c.from > app.st.startTs || !!app.coverGap;
  }
  function coverTarget() {
    const c = coverOf();
    return c && c.from <= app.st.startTs ? c.to : app.st.startTs;
  }

  function initThread(pathId, threadFbid) {
    // voltando da página de um post desta conversa (celular): resume() decide onde parar
    app.returnVisit = app.postVisit && app.postVisit.pathId === pathId ? app.postVisit : null;
    app.postVisit = null;
    app.postBusy = false;
    app.pathId = pathId;
    app.threadFbid = threadFbid;
    app.partnerName = '';
    app.isGroup = false;
    app.people = storage.get('people:' + pathId, {});
    app.sc = null;
    app.located = null;
    app.coverGap = false;
    app.previewItem = null;
    app.items = new Map();
    for (const it of storage.get('items:' + pathId, [])) app.items.set(it.id, it);
    app.sorted = [...app.items.values()].sort((a, b) => a.ts - b.ts);
    app.msgToItem = new Map();
    for (const it of app.sorted) for (const m of it.mids) app.msgToItem.set(m, it);
    const saved = storage.get('state:' + pathId, null);
    app.st = saved ? normalizeState(saved) : null;
    stSnap = app.st ? snapOf(app.st) : null;
    app.view = app.st && app.st.startConfirmed ? 'main' : 'pill';
    // a conversa não sai do lugar sozinha: espera o "Retomar de onde parou" (menos na volta de um post)
    app.awaiting = app.view === 'main' && !app.returnVisit;
    app.resuming = false;
    app.resumeId++;
    scheduleSync(300); // traz o que foi feito nesta conversa em outro aparelho
    refreshFrom(readThread());
    log('Conversa', pathId, '→ thread', threadFbid, '·', app.sorted.length, 'itens indexados');
    render();
    if (app.view === 'main') {
      if (!app.awaiting) resume();
    } else if (TEST_N) autoStartTest();
  }

  // Modo de teste: começa sozinho nos últimos TEST_N compartilhamentos, carregando só o necessário.
  async function autoStartTest() {
    app.st = normalizeState(null);
    app.view = 'setup';
    render();
    const recent = () => app.sorted.filter(eligible);
    if (recent().length < TEST_N) await loadHistory(0, `Teste: carregando os últimos ${TEST_N} itens`, () => recent().length >= TEST_N);
    const list = recent();
    const it = list[Math.max(0, list.length - TEST_N)];
    if (!it) {
      setStatus('Teste: nenhum item encontrado nesta conversa.', null, 5000);
      return;
    }
    app.previewItem = it;
    log(`Modo de teste: fila com os últimos ${list.length - list.indexOf(it)} itens`);
    confirmStart();
  }

  // Ao abrir a conversa: carrega o histórico até o item atual e pula pra ele.
  // Abre sempre no primeiro item pendente da fila (não no último que estava selecionado);
  // com tudo feito, fica no item atual.
  // Há o que retomar: a fila tem pendentes, ou ainda não foi toda lida neste aparelho.
  const waitingResume = () => !!(app.awaiting && app.st && app.st.startConfirmed && (queuePartial() || queue().some((x) => !isDone(x))));
  // Nunca lida até o início neste aparelho: nem as contagens nem o próximo item são confiáveis.
  const queueUnread = () => queuePartial() && !app.coverGap;
  // Ação sobre o item atual na conversa antes de retomar: retoma, em vez de agir num item fora da tela.
  function resumeFirst() {
    if (app.view !== 'main' || app.viewerActive || app.phonePlayer) return false;
    if (app.resuming) return true;
    if (!waitingResume()) return false;
    resume();
    return true;
  }
  async function resume() {
    if (!app.st || !app.st.startConfirmed || app.resuming) return;
    const id = ++app.resumeId;
    const pathId = app.pathId;
    app.awaiting = false;
    app.resuming = true;
    try {
      // desenha depois de começar: o painel já nasce no estado de carregamento
      const work = resumeNow(() => app.pathId !== pathId || app.resumeId !== id || !app.st || !app.st.startConfirmed);
      render();
      await work;
    } finally {
      if (app.pathId === pathId) app.resuming = false;
      render();
    }
  }
  // changed: a conversa mudou, ou o usuário pediu outro item enquanto o histórico carregava.
  async function resumeNow(changed) {
    const canceled = () => {
      app.awaiting = true; // leitura cancelada: o botão volta
    };
    const firstPending = () => queue().find((x) => !isDone(x));
    const select = (it) => {
      if (it && app.st.currentId !== it.id) {
        app.st.currentId = it.id;
        saveState();
      }
    };
    // de volta da página de um post (celular): pelo "‹" do Instagram, a conversa volta pra onde estava
    // (o post), sem mudar o item atual; pela mini-barra, vai pro item escolhido nela
    const rv = app.returnVisit;
    app.returnVisit = null;
    const picked = rv && rv.target && app.items.get(rv.target);
    const fromPost = !!(picked && queue().includes(picked));
    const backTo = rv && !rv.target ? app.items.get(rv.itemId) : null;
    // antes de escolher o primeiro pendente, completa a leitura da fila neste aparelho
    if (!fromPost && !backTo) {
      if (app.loading) await app.loading;
      if (changed()) return;
      const t0 = readThread();
      const need = coverTarget();
      const loaded = !!(t0 && t0.hasMore && t0.oldestTs > need);
      if (loaded) await loadHistory(need, 'Lendo a fila neste aparelho');
      if (changed()) return;
      if (loaded && app.cancelLoad) return canceled();
      // backlog em dia: a conversa fica no fim, sem pular pro último item
      if (!firstPending()) {
        const sc = loaded && scroller();
        if (sc) sc.scrollTop = isReversed(sc) ? 0 : sc.scrollHeight;
        render();
        return;
      }
    }
    if (fromPost) select(picked);
    else if (!backTo) select(firstPending());
    const cur = backTo || currentItem();
    let target = cur ? cur.ts : app.st.startTs;
    if (!app.sorted.length) target = app.st.startTs;
    const t = readThread();
    if (t && t.hasMore && t.oldestTs > target) {
      await loadHistory(target - 1, 'Retomando de onde você parou');
      if (changed()) return;
      if (app.cancelLoad && !fromPost && !backTo) return canceled();
    }
    app.resuming = false;
    if (!fromPost && !backTo) select(firstPending()); // o histórico carregado pode ter atualizado o que já foi respondido
    render();
    if (backTo) {
      await jumpTo(backTo, true, false);
      return;
    }
    const c2 = currentItem();
    if (!c2) return;
    // Feito/Pular/◀ na página do post: abre o item escolhido (reel no player, post na página dele)
    if (fromPost && rv.target && c2.id === rv.target && !c2.unav && isPhone()) openFromConversation(c2);
    else if (app.busyEl) {
      // véu do postGo (ex.: ↶ ou item que não abre fora da conversa): tira depois de chegar no item
      await jumpTo(c2);
      hideBusy();
    } else jumpTo(c2);
  }

  // "Avançar sozinho" na conversa: quando o item atual passa a respondido/reagido (pelo Responder sem
  // pular, pelas teclas ou pelos botões do próprio Instagram), marca como feito e vai pro próximo
  // pendente. O visualizador e o player do celular fazem isso por conta própria (viewerAct, checkPhonePlayer).
  let curWatch = null; // {id, handled} do item atual no ciclo anterior
  function checkCurrentHandled() {
    if (!app.st || !app.st.startConfirmed || app.view !== 'main' || app.loading || app.awaiting || app.resuming) return (curWatch = null);
    const cur = currentItem();
    if (!cur) return (curWatch = null);
    const was = curWatch;
    curWatch = { id: cur.id, handled: cur.handled };
    if (!was || was.id !== cur.id || was.handled || !cur.handled) return;
    if (!app.st.settings.autoAdvanceDm || app.viewerActive || app.viewerBusy || app.phonePlayer || app.playerBusy) return;
    if (!isDone(cur)) {
      pushUndo(cur.id);
      app.st.manual[cur.id] = 'd';
    }
    const q = queue();
    const next = nextPendingAfter(q, q.indexOf(cur));
    if (next) {
      setStatus(`✓ ${cur.handled} · indo pro próximo`, null, 3000);
      showItem(next);
    } else {
      refreshCurrent();
      setStatus('🎉 Não há mais pendentes depois deste.', null, 5000);
    }
  }

  let tickBusy = false;
  async function tick() {
    if (tickBusy) return;
    tickBusy = true;
    try {
      const m = location.pathname.match(SEL.threadPath);
      const pathId = m ? m[1] : null;
      // saiu da conversa: a barra "Respondendo a…" do Responder sem pular não vai junto
      if (app.ownReply && pathId !== app.pathId && !app.ownSending) {
        app.ownReply = null;
        document.getElementById('iba-replybar')?.remove();
      }
      if (remountGuard && pathId !== app.pathId) disarmRemountGuard();
      // pílula na barra do topo: acompanha o lugar dos ícones (barra carregando, painel ⓘ aberto…)
      const pillRoot = isPillView() && !collapseAnimating && document.getElementById('iba-root');
      if (pillRoot && pillRoot.firstElementChild) applyPos(pillRoot);
      // visualizador do Instagram aberto por cima da conversa: mostra o painel de resposta rápida
      if (app.viewerBusy) return; // trocando de item no visualizador (fecha e reabre)
      const viewerNow = !!(app.pathId && app.st && app.st.startConfirmed && isViewerOpen());
      if (viewerNow !== !!app.viewerActive) {
        app.viewerActive = viewerNow;
        if (viewerNow) onViewerOpened();
        else app.viewerFlag = false;
        render();
        if (!viewerNow) ensureHighlight();
      }
      if (viewerNow) {
        if (!app.loading) refreshFrom(readThread()); // ex.: "Você respondeu/reagiu" aparece no cartão
        ensureVideoControls();
        render(true);
        return;
      }
      ensureVideoControls(); // no celular, o feed de reels por cima da conversa (sem visualizador: nada)
      // URL de post/reel com a conversa ainda montada por baixo: o modal está abrindo/fechando, espera
      if (!pathId && app.pathId && SEL.viewerPath.test(location.pathname) && realOnes(SEL.message).length) return;
      // celular: página de um post da fila (a conversa saiu da tela): mini-barra da fila
      if (!pathId && checkPostPage()) return;
      if (!pathId) {
        if (app.view !== 'hidden') {
          app.view = 'hidden';
          app.pathId = null;
          app.threadFbid = null;
          app.cancelLoad = true;
          if (app.picking) stopPicking();
          render();
        }
        return;
      }
      if (pathId !== app.pathId) {
        if (app.pathChangedAt === 0 || app.pendingPath !== pathId) {
          app.pendingPath = pathId;
          app.pathChangedAt = Date.now();
          app.cancelLoad = true;
          if (app.picking) stopPicking();
          if (app.view !== 'hidden') {
            app.view = 'hidden';
            render();
          }
          ENV = null;
          app.sc = null;
          return;
        }
        const waited = Date.now() - app.pathChangedAt;
        if (waited < 900) return; // espera a conversa nova renderizar
        const fb = threadFbidFromDom();
        if (!fb) return;
        // o DOM ainda pode estar mostrando a conversa anterior por um instante
        const known = storage.get('fbByPath', {});
        if (waited < 5000 && Object.entries(known).some(([p, f]) => f === fb && p !== pathId)) return;
        if (known[pathId] !== fb) storage.set('fbByPath', Object.assign(known, { [pathId]: fb }));
        app.pathChangedAt = 0;
        initThread(pathId, fb);
        return;
      }
      observeScroller();
      if (!app.loading) refreshFrom(readThread());
      checkPhonePlayer();
      checkCurrentHandled();
      ensureHighlight();
      ensureHoverButtons();
      ensureReplyBar();
      render(true);
    } catch (e) {
      log('Erro no ciclo', e);
    } finally {
      tickBusy = false;
    }
  }

  /* =====================================================================
   * TECLADO
   * ===================================================================== */
  // Atalhos: uma tabela só, usada pelo teclado e pelo rodapé dos dois painéis (o que aparece é o que funciona).
  // [tecla mostrada, rótulo, ação]; ação null = só informativo (tratado à parte ou pelo próprio Instagram).
  function focusReply() {
    if (app.viewerInput) app.viewerInput.focus();
  }
  const SHORTCUTS = {
    shared: [
      ['F', 'feito', actDone],
      ['N', 'pular', actNext],
      ['P', 'anterior', actPrev],
      ['U', 'desfazer', actUndo],
    ],
    dm: [
      ['C', 'ir ao item', actCenter],
      ['R', 'responder', actReply],
      ['O', 'abrir', actOpen],
      ['L', 'lista', toggleList],
      ['H', 'recolher', toggleCollapse],
    ],
    viewer: [
      ['1–6', 'reagir', null],
      ['R', 'responder', focusReply],
      ['←→', '±5 s no vídeo', null],
      ['Esc', 'fechar', null],
    ],
  };
  const shortcutsFor = (viewer) => [...SHORTCUTS.shared, ...(viewer ? SHORTCUTS.viewer : SHORTCUTS.dm)];
  function keysFooter(viewer) {
    return h('div', { class: 'iba-keys' }, shortcutsFor(viewer).flatMap(([key, label]) => [h('kbd', null, key), ` ${label}  `]));
  }

  let lastKeyAt = 0;
  let pendingShortcut = 0;
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (app.picking) {
        stopPicking();
        e.preventDefault();
      } else if (app.loading) app.cancelLoad = true;
      return;
    }
    if (app.view !== 'main' || !app.st || !app.st.startConfirmed) return;
    if (e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
    if (document.getElementById('iba-confirm')) return; // diálogo de "sair da conversa" aberto
    const t = e.target;
    if (t && t.closest && t.closest(SEL.typing)) return;
    // no visualizador, ←/→ voltam/avançam 5 s no vídeo
    if (app.viewerActive && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      if (seekVideoBy(e.key === 'ArrowLeft' ? -5 : 5)) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    // Proteção contra digitação fora de um campo de texto: tecla logo depois de outra é digitação,
    // e um atalho só roda se nenhuma outra tecla vier em seguida (senão "comum" desfaria, "4" reagiria…).
    const now = Date.now();
    const burst = now - lastKeyAt < CONFIG.TYPING_GAP_MS;
    if (e.key.length === 1) lastKeyAt = now;
    if (pendingShortcut) {
      clearTimeout(pendingShortcut);
      pendingShortcut = 0;
    }
    const k = e.key.toLowerCase();
    // no visualizador, 1–6 reagem; o resto vem da tabela de atalhos do painel atual
    const ri = app.viewerActive && k.length === 1 ? '123456'.indexOf(k) : -1;
    let action = ri >= 0 ? () => viewerReact(QUICK_REACTIONS[ri]) : (shortcutsFor(app.viewerActive).find(([key, , fn]) => fn && key.toLowerCase() === k) || [])[2];
    // painel recolhido: só o H (expandir) funciona
    if (action && !app.viewerActive && app.prefs.collapsed && k !== 'h') action = null;
    if (!action || burst) return;
    e.preventDefault();
    e.stopPropagation();
    pendingShortcut = setTimeout(() => {
      pendingShortcut = 0;
      action();
    }, CONFIG.SHORTCUT_DELAY_MS);
  });

  /* =====================================================================
   * INTERFACE
   * ===================================================================== */
  const CSS = `
#iba-root{position:fixed;z-index:2147483000;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#f5f5f5;user-select:none;-webkit-font-smoothing:antialiased}
#iba-root *{box-sizing:border-box}
#iba-root button{font:inherit}
.iba-panel{width:330px;max-height:calc(100vh - 16px);overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#48484b transparent;background:#1c1c1e;border:1px solid #3a3a3c;border-radius:16px;box-shadow:0 12px 36px rgba(0,0,0,.5)}
.iba-head{position:sticky;top:0;z-index:3;display:flex;align-items:center;gap:6px;padding:9px 8px 9px 14px;cursor:grab;background:#242426;border-bottom:1px solid #313134}
.iba-head:active{cursor:grabbing}
.iba-title{font-weight:700;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.iba-title small{font-weight:500;color:#a8a8a8}
.iba-test.live{background:#b91c1c}
.iba-test{background:#c2410c;color:#fff;border-radius:6px;padding:1px 6px;font-size:10px;font-weight:800;letter-spacing:.5px;margin-left:8px;vertical-align:1px}
.iba-ib{background:none;border:0;color:#a8a8a8;cursor:pointer;font-size:15px;line-height:1;padding:5px 7px;border-radius:7px}
.iba-ib:hover{background:#38383b;color:#fff}
.iba-body{padding:12px 14px 6px}
.iba-prog{display:flex;justify-content:space-between;align-items:baseline;font-size:12px;color:#a8a8a8;margin-bottom:6px}
.iba-prog b{color:#f5f5f5;font-size:15px}
.iba-bar{height:6px;background:#333336;border-radius:3px;overflow:hidden;margin-bottom:12px}
.iba-bar>i{display:block;height:100%;background:linear-gradient(90deg,#0095f6,#58c322);border-radius:3px}
.iba-reading{display:flex;align-items:center;gap:7px;font-size:13px;font-weight:600;color:#f5f5f5;margin-bottom:6px}
.iba-mini-spin{display:inline-block;flex:none;box-sizing:border-box;width:13px;height:13px;border-radius:50%;border:2px solid rgba(255,255,255,.25);border-top-color:#fff;animation:iba-spin .9s linear infinite}
.iba-partial{opacity:.5}
.iba-partial .iba-bar>i{background:#8e8e93}
.iba-card{background:#2a2a2d;border-radius:12px;padding:10px 12px;margin-bottom:10px;border:1px solid #2a2a2d}
.iba-card.done{border-color:#2d6a1c}
.iba-card.start{border-color:#58c322}
.iba-type{font-weight:700;font-size:15px;display:flex;gap:6px;align-items:baseline;flex-wrap:wrap}
.iba-author{font-weight:500;color:#c7c7c7;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:200px}
.iba-meta{color:#a8a8a8;font-size:12px;margin-top:2px}
.iba-att{margin-top:6px;font-size:12.5px;color:#dcdcdc;user-select:text;word-break:break-word;white-space:pre-line}
.iba-att.iba-mine{color:#8ec8ff}
.iba-badges{margin-top:8px;display:flex;flex-wrap:wrap;gap:4px}
.iba-badge{display:inline-block;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600}
.b-done{background:#1d3a13;color:#7ee05a}
.b-pend{background:#3a3a3d;color:#ddd}
.b-unav{background:#46370d;color:#ffcf4a}
.b-hand{background:#10304a;color:#6cc0ff}
.b-note{background:#3a2a4a;color:#d6b0ff}
.iba-row{display:flex;gap:6px;margin-bottom:6px}
.iba-btn{flex:1;min-width:0;background:#36363a;border:0;color:#f5f5f5;padding:9px 6px;border-radius:9px;cursor:pointer;font-weight:600;line-height:1.25;text-wrap:balance;overflow-wrap:anywhere}
.iba-btn:hover:not(:disabled){background:#46464a}
.iba-btn:disabled{opacity:.35;cursor:default}
.iba-btn.primary{background:#0095f6;flex:1.5}
.iba-btn.primary:hover{background:#1aa1ff}
.iba-btn.done-btn{background:#2e7d32;flex:1.5}
.iba-btn.done-btn .hover{display:none}
.iba-btn.done-btn:hover:not(:disabled){background:#8a5a00;color:#ffe3a3}
.iba-btn.done-btn:hover:not(:disabled) .is{display:none}
.iba-btn.done-btn:hover:not(:disabled) .hover{display:inline}
.iba-btn.ok{background:#2e7d32}
.iba-btn.ok:hover{background:#38963c}
.iba-btn.sm{font-weight:500;font-size:12px;padding:7px 6px}
.iba-btn.pulse{animation:iba-pulse 1.4s ease-in-out infinite}
@keyframes iba-pulse{0%,100%{box-shadow:0 0 0 0 rgba(0,149,246,.0)}50%{box-shadow:0 0 0 5px rgba(0,149,246,.35)}}
.iba-sec{border-top:1px solid #313134;margin-top:6px;padding:8px 0 2px}
.iba-sechead{cursor:pointer;color:#a8a8a8;font-size:12px;font-weight:600;display:flex;justify-content:space-between;align-items:center;padding:2px 0}
.iba-sechead:hover{color:#ddd}
.iba-chips{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 4px}
.iba-chip{border:1px solid #48484b;background:none;color:#a8a8a8;border-radius:14px;padding:3px 9px;font-size:12px;cursor:pointer}
.iba-chip.on{background:#0c3657;border-color:#0095f6;color:#fff}
.iba-chip small{opacity:.75}
.iba-opt{display:flex;align-items:flex-start;gap:8px;font-size:12.5px;margin:8px 0;cursor:pointer;color:#ddd}
.iba-opt input{margin-top:2px;accent-color:#0095f6}
.iba-opt small{color:#999;display:block}
.iba-sync{margin:12px 0 4px;padding-top:10px;border-top:1px solid #333336}
.iba-sync-t{font-size:12.5px;font-weight:700;color:#ddd;margin-bottom:4px}
.iba-sync small{display:block;color:#999;font-size:11.5px;line-height:1.4;margin-bottom:4px;user-select:text}
.iba-sync small a{color:#4cb5f9}
.iba-sync .iba-sync-st{color:#c7c7c7}
.iba-sync-in{flex:1;min-width:0;background:#121214;border:1px solid #3a3a3c;border-radius:8px;color:#f5f5f5;padding:6px 8px;font:12px/1.3 inherit;outline:none}
.iba-sync-in:focus{border-color:#0095f6}
.iba-status{font-size:12px;color:#bdbdbd;padding:0 14px 8px;min-height:6px}
.iba-status .iba-mini-spin{width:11px;height:11px;margin-right:6px;vertical-align:-1px}
.iba-status .sb{height:3px;background:#333;border-radius:2px;margin-top:5px;overflow:hidden}
.iba-status .sb i{display:block;height:100%;background:#0095f6}
.iba-status a{color:#4cb5f9;cursor:pointer;margin-left:6px}
.iba-keys{font-size:11px;color:#8a8a8a;padding:8px 14px 10px;border-top:1px solid #2a2a2d;line-height:1.8}
.iba-keys kbd{background:#333336;border-radius:4px;padding:1px 5px;color:#ddd;font-family:inherit;font-size:10.5px}
.iba-pill{background:#1c1c1e;border:1px solid #3a3a3c;border-radius:22px;padding:9px 15px;cursor:pointer;font-weight:700;box-shadow:0 6px 20px rgba(0,0,0,.45);display:flex;gap:8px;align-items:center;color:#f5f5f5}
.iba-pill:hover{background:#28282b}
.iba-pill small{color:#a8a8a8;font-weight:500}
.iba-pill.iba-alldone{border-color:rgba(126,224,90,.45)}
.iba-alldone-t{color:#7ee05a;white-space:nowrap}
.iba-pct{font-variant-numeric:tabular-nums;min-width:2.6em;text-align:right}
/* pílula "começar" ainda não clicada: borda em gradiente girando, onda que se espalha e o 📥 dando um pulinho */
.iba-start-ic{display:inline-block;margin-right:-3px}
@property --iba-a{syntax:'<angle>';inherits:false;initial-value:0deg}
.iba-pill.iba-start{border:1.5px solid transparent;--iba-ring:conic-gradient(from var(--iba-a),#feda75,#fa7e1e,#d62976,#962fbf,#4f5bd5,#feda75);background:linear-gradient(#1c1c1e,#1c1c1e) padding-box,var(--iba-ring) border-box;animation:iba-ring-spin 3s linear infinite,iba-call 2.8s ease-out infinite}
.iba-pill.iba-start:hover{background:linear-gradient(#28282b,#28282b) padding-box,var(--iba-ring) border-box}
.iba-pill.iba-start .iba-start-ic{transform-origin:50% 85%;animation:iba-nudge 2.8s ease-in-out infinite}
@keyframes iba-ring-spin{to{--iba-a:360deg}}
@keyframes iba-call{0%{box-shadow:0 6px 20px rgba(0,0,0,.45),0 0 0 0 rgba(214,41,118,.55)}75%,100%{box-shadow:0 6px 20px rgba(0,0,0,.45),0 0 0 24px rgba(214,41,118,0)}}
@keyframes iba-nudge{0%,60%,100%{transform:none}66%{transform:translateY(-4px) rotate(-10deg)}73%{transform:translateY(0) rotate(7deg)}80%{transform:rotate(-3deg)}87%{transform:none}}
@media (prefers-reduced-motion:reduce){.iba-pill.iba-start,.iba-pill.iba-start .iba-start-ic{animation:none}}
.iba-input{background:#2a2a2d;border:1px solid #48484b;color:#fff;border-radius:9px;padding:7px 8px;flex:1;color-scheme:dark;font:inherit}
.iba-h{font-weight:700;font-size:14px;margin-bottom:4px}
.iba-p{font-size:12px;color:#a8a8a8;margin:0 0 10px}
/* grupos: foto e nome de quem mandou */
.iba-av{position:relative;display:inline-flex;flex:none;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;overflow:hidden;background:#5b5bd6;color:#fff;font-size:10px;font-weight:700;line-height:1}
.iba-av img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.iba-by{display:flex;align-items:center;gap:6px;margin-top:4px;font-size:12.5px;color:#c7c7c7}
.iba-by b{color:#f5f5f5}
.iba-chip-p{display:inline-flex;align-items:center;gap:5px;padding-left:4px}
.iba-link{color:#4cb5f9}
.iba-import{display:flex;align-items:center;gap:10px;background:#2a2a2d;border-radius:10px;padding:8px 8px 8px 12px;margin:14px 0 4px;font-size:12.5px;line-height:1.35;color:#ddd;min-height:32px}
.iba-import>span:not(.iba-mini-spin){flex:1}
.iba-import .iba-btn{flex:none;padding:7px 12px}
.iba-or{font-size:11px;color:#777;text-align:center;margin:8px 0}
.iba-empty{text-align:center;padding:14px 6px;color:#ccc}
.iba-empty b{display:block;font-size:22px;margin-bottom:4px}
.iba-warn{font-size:12px;color:#ffcf4a;margin:-4px 0 8px}
.iba-warn a{color:#4cb5f9;cursor:pointer}
.iba-ib.on{background:#0c3657;color:#fff}
#iba-tip{position:fixed;z-index:2147482500;pointer-events:none;transform:translateX(-50%);background:#262626;color:#f5f5f5;border-radius:8px;padding:8.5px 12px;font:400 14px/18px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;white-space:pre;text-align:center;box-shadow:rgba(0,0,0,.098) 0 0 5px 1px}
#iba-tip .iba-tip-arrow{position:absolute;left:calc(50% - 7.5px);top:-10px;width:15px;height:20px;background:#262626;clip-path:path("M 8 0 C 8 4 0 7.819 0 10.5 C 0 13.1815 8 17 8 21 L 8 0 Z");transform:rotate(90deg)}
#iba-tip.above .iba-tip-arrow{top:auto;bottom:-10px;transform:rotate(-90deg)}
.iba-rsp{position:relative;opacity:1!important}
[data-iba-reply] [role="button"]{opacity:1!important}
.iba-rsp::after{content:'';position:absolute;top:2px;right:2px;width:6px;height:6px;border-radius:50%;background:#ffd60a;pointer-events:none}
/* controles de vídeo no visualizador: sobre a parte de baixo do vídeo, à esquerda do botão de volume */
#iba-vctl{position:fixed;z-index:2147482400;pointer-events:none;font:600 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#fff;user-select:none}
#iba-vctl.iba-vc-phone,#iba-root.iba-phone{transition:opacity .15s,visibility .15s}
#iba-vctl.iba-covered,#iba-root.iba-covered{opacity:0;visibility:hidden}
#iba-vctl .iba-vc-shade{position:absolute;inset:0;background:linear-gradient(rgba(0,0,0,0),rgba(0,0,0,.45))}
#iba-vctl .iba-vc-bar{position:absolute;left:12px;right:52px;bottom:12px;height:28px;display:flex;align-items:center;gap:10px;pointer-events:auto;text-shadow:0 1px 3px rgba(0,0,0,.6)}
#iba-vctl .iba-vc-time{font-variant-numeric:tabular-nums;white-space:nowrap}
#iba-vctl .iba-vc-track{flex:1;height:28px;display:flex;align-items:center;cursor:pointer;touch-action:none}
#iba-vctl .iba-vc-rail{position:relative;flex:1;height:4px;border-radius:2px;background:rgba(255,255,255,.35);transition:height .12s}
#iba-vctl .iba-vc-track:hover .iba-vc-rail,#iba-vctl .iba-vc-track.drag .iba-vc-rail{height:6px}
#iba-vctl .iba-vc-fill{position:absolute;left:0;top:0;bottom:0;background:#fff;border-radius:inherit}
#iba-vctl .iba-vc-knob{position:absolute;top:50%;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.5);transform:scale(0);transition:transform .12s}
#iba-vctl .iba-vc-track:hover .iba-vc-knob,#iba-vctl .iba-vc-track.drag .iba-vc-knob{transform:scale(1)}
#iba-vctl .iba-vc-ratewrap{position:relative}
#iba-vctl .iba-vc-rate{min-width:40px;padding:6px 9px;border:0;border-radius:12px;background:rgba(0,0,0,.45);color:#fff;font:700 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;cursor:pointer;text-shadow:none}
#iba-vctl .iba-vc-rate:hover{background:rgba(0,0,0,.7)}
#iba-vctl .iba-vc-menu{position:absolute;right:0;bottom:34px;display:flex;flex-direction:column;min-width:76px;padding:4px;border-radius:10px;background:#262626;box-shadow:0 6px 20px rgba(0,0,0,.5);text-shadow:none}
#iba-vctl .iba-vc-menu[hidden]{display:none}
#iba-vctl .iba-vc-menu button{padding:8px 10px;border:0;border-radius:6px;background:none;color:#f5f5f5;font:600 13px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;text-align:left;cursor:pointer}
#iba-vctl .iba-vc-menu button:hover{background:#363636}
#iba-vctl .iba-vc-menu button.on{color:#4cb5f9}
#iba-vctl.iba-vc-phone .iba-vc-shade{display:none}
#iba-vctl.iba-vc-phone .iba-vc-bar{left:10px;right:10px;bottom:0;height:22px;gap:8px;font-size:11px}
#iba-vctl.iba-vc-phone .iba-vc-track{height:22px}
#iba-vctl.iba-vc-phone .iba-vc-rate{min-width:34px;padding:4px 7px;font-size:11px}
#iba-vctl.iba-vc-phone .iba-vc-knob{transform:scale(1)}
#iba-vctl.iba-vc-phone .iba-vc-menu{bottom:28px}
/* barra "Respondendo a…" do Responder sem pular: medidas copiadas da barra nativa do Instagram */
.iba-replybar{flex-shrink:0;align-self:stretch}
.iba-replybar .iba-rb{display:flex;justify-content:space-between;align-items:stretch;margin-top:8px;padding:16px 16px 4px;background:rgb(12,16,20);border-top:var(--iba-hair,1px) solid #262626;color:#f5f5f5;font:400 15px/18px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
.iba-replybar .iba-rb-txt{display:flex;flex-direction:column;height:32px;min-width:0;padding-right:12px}
.iba-replybar .iba-rb-l1{margin-top:-4px;font-size:14px;line-height:18px;white-space:nowrap}
.iba-replybar .iba-rb-l1 b{font-weight:600}
.iba-replybar .iba-rb-dot{display:inline-block;width:6px;height:6px;margin:0 0 2px 6px;border-radius:50%;background:#ffd60a;vertical-align:middle}
.iba-replybar .iba-rb-l2{margin-top:3px;font-size:13px;line-height:16px;color:rgb(176,179,184);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.iba-replybar .iba-rb-end{display:flex;align-items:flex-start;flex-shrink:0}
.iba-replybar .iba-rb-thumb{width:32px;height:32px;border-radius:4px;overflow:hidden}
.iba-replybar .iba-rb-thumb img{width:32px;height:32px;object-fit:cover;display:block}
.iba-replybar .iba-rb-x{display:flex;align-items:center;justify-content:center;width:28px;height:32px;box-sizing:border-box;padding:8px;margin-left:8px;cursor:pointer;color:#f5f5f5}
.iba-viewer{width:300px}
#iba-confirm{position:fixed;inset:0;z-index:2147483600;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#f5f5f5}
#iba-confirm *{box-sizing:border-box}
#iba-confirm .iba-confirm-box{width:360px;background:#1c1c1e;border:1px solid #3a3a3c;border-radius:16px;box-shadow:0 16px 48px rgba(0,0,0,.6);padding:18px 18px 12px}
#iba-confirm .iba-p b{color:#f5f5f5;font-weight:600}
#iba-confirm .iba-row{margin-top:14px}
#iba-confirm .iba-sync-sides{display:flex;gap:8px;margin-top:12px}
#iba-confirm .iba-sync-side{flex:1;background:#2a2a2d;border-radius:10px;padding:8px 10px;font-size:12px;line-height:1.5;color:#c7c7c7}
#iba-confirm .iba-sync-side b{display:block;color:#f5f5f5;font-size:13px;margin-bottom:2px}
#iba-busy{position:fixed;inset:0;z-index:2147482990;cursor:progress}
#iba-busy.dark{background:rgba(6,6,8,.95);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px)}
#iba-snap{position:fixed;inset:0;overflow:hidden;pointer-events:none}
#iba-snap,#iba-snap *{animation-delay:-60s!important;animation-play-state:paused!important;transition:none!important}
#iba-busy .iba-busy-shade{position:fixed;background:rgba(0,0,0,.45);border-radius:4px}
#iba-busy .iba-busy-frame{position:fixed;border-radius:6px;filter:brightness(.5) saturate(.9);box-shadow:0 0 40px rgba(0,0,0,.6)}
#iba-busy .iba-busy-card{filter:brightness(.42) saturate(.85);border-radius:4px;box-shadow:0 0 50px rgba(0,0,0,.7)}
#iba-busy .iba-busy-box{position:fixed;transform:translate(-50%,-50%);display:flex;flex-direction:column;align-items:center;gap:12px;color:#fff;font:600 14px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;text-shadow:0 1px 6px rgba(0,0,0,.8);white-space:nowrap}
#iba-busy .iba-spin{width:44px;height:44px;border-radius:50%;border:3px solid rgba(255,255,255,.22);border-top-color:#fff;animation:iba-spin .8s linear infinite}
@keyframes iba-spin{to{transform:rotate(360deg)}}
.iba-rx{display:flex;gap:5px;margin-bottom:8px}
.iba-rx-b{flex:1;background:#2a2a2d;border:0;border-radius:10px;padding:6px 0;font-size:20px;line-height:1.2;cursor:pointer;transition:transform .08s}
.iba-rx-b:hover:not(:disabled){background:#38383b;transform:scale(1.12)}
.iba-rx-b:disabled{opacity:.4;cursor:default}
.iba-rx-b.on{background:#0c3657;box-shadow:inset 0 0 0 2px #0095f6}
.iba-reply{field-sizing:content;width:100%;resize:none;overflow-y:auto;line-height:1.35;min-height:34px;max-height:132px;user-select:text}
.iba-seg{display:flex;background:#2a2a2d;border-radius:9px;padding:3px;gap:3px;margin-bottom:8px}
.iba-seg-b{flex:1;background:none;border:0;color:#a8a8a8;border-radius:7px;padding:5px 6px;font-size:12px;font-weight:600;cursor:pointer}
.iba-seg-b:hover{color:#fff}
.iba-seg-b.on{background:#46464a;color:#fff}
.iba-list{position:relative;max-height:min(50vh,440px);overflow-y:auto;margin:0 -14px 10px;border-top:1px solid #313134;border-bottom:1px solid #313134;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#48484b transparent}
.iba-day{position:sticky;top:0;z-index:1;background:#232326;color:#9a9a9e;font-size:11px;font-weight:700;padding:5px 14px 4px;border-bottom:1px solid #2c2c2f}
.iba-li{display:flex;align-items:center;gap:7px;padding:5px 12px 5px 11px;cursor:pointer;font-size:12.5px;border-left:3px solid transparent;white-space:nowrap}
.iba-li:hover{background:#2a2a2d}
.iba-li.cur{background:#3a3210;border-left-color:#ffd60a}
.iba-li.done>:not(.iba-chk){opacity:.42}
.iba-chk{width:17px;height:17px;flex:none;border-radius:50%;border:1.5px solid #66666b;display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:800;color:transparent}
.iba-chk:hover{border-color:#58c322;color:#58c322}
.iba-li.done .iba-chk{background:#2e7d32;border-color:#2e7d32;color:#fff}
.iba-li-ico{flex:none;width:18px;text-align:center}
.iba-li-time{flex:none;color:#a8a8a8;font-variant-numeric:tabular-nums}
.iba-li-who{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;color:#e4e4e4}
.iba-li-extra{flex:none;font-size:11px}
.iba-li-num{flex:none;color:#6f6f74;font-size:11px;font-variant-numeric:tabular-nums;min-width:30px;text-align:right}
[data-iba-hl="current"]{outline:3px solid #ffd60a!important;outline-offset:2px;border-radius:16px}
[data-iba-hl="attached"]{outline:2px dashed rgba(255,214,10,.7)!important;outline-offset:2px;border-radius:16px}
[data-iba-hl="current"][data-iba-done]{outline-color:#58c322!important}
[data-iba-hl="attached"][data-iba-done]{outline-color:rgba(88,195,34,.75)!important}
[data-iba-hl="start"]{outline:3px solid #58c322!important;outline-offset:2px;border-radius:16px}
[data-iba-flash]{animation:iba-flash 1.2s ease-out}
@keyframes iba-flash{0%{box-shadow:0 0 0 0 rgba(255,214,10,.85)}100%{box-shadow:0 0 0 22px rgba(255,214,10,0)}}
body.iba-picking ${SEL.message}{cursor:crosshair!important}
body.iba-picking ${SEL.message}:hover{outline:3px solid #58c322!important;outline-offset:2px;border-radius:16px}
/* celular: painel em barra, na largura toda, colado na caixa de mensagem; mais compacto e sem atalhos */
#iba-root.iba-phone > .iba-panel{width:100%;max-height:min(62vh,520px);border-radius:16px 16px 0 0;border-bottom:0;box-shadow:0 -8px 24px rgba(0,0,0,.45)}
#iba-root.iba-phone .iba-head{cursor:default;padding:6px 6px 6px 12px}
#iba-root.iba-phone .iba-ib{padding:8px 10px;font-size:16px}
#iba-root.iba-phone .iba-body{padding:8px 12px 2px}
#iba-root.iba-phone .iba-prog{margin-bottom:4px}
#iba-root.iba-phone .iba-bar{margin-bottom:8px}
#iba-root.iba-phone .iba-card{padding:7px 10px;margin-bottom:8px}
#iba-root.iba-phone .iba-type{font-size:14px}
#iba-root.iba-phone .iba-att{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
#iba-root.iba-phone .iba-btn{min-height:40px}
#iba-root.iba-phone .iba-btn.sm{min-height:34px}
#iba-root.iba-phone .iba-keys{display:none}
#iba-root.iba-phone:not(.iba-more) .iba-sec{display:none}
#iba-root.iba-phone .iba-prog{font-size:11.5px}
#iba-root.iba-phone .iba-prog b{font-size:13px}
#iba-root.iba-phone .iba-bar{height:4px}
#iba-root.iba-phone.iba-typing > .iba-panel{display:none}
#iba-root.iba-phone .iba-pill small{display:none}
#iba-root.iba-phone .iba-pill{padding:7px 11px;gap:6px}
#iba-root.iba-phone .iba-pill .iba-test{display:none}
/* celular: mini-barra da fila por cima do player de reels */
.iba-pbar{display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:14px;background:rgba(28,28,30,.86);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);border:1px solid rgba(255,255,255,.08);box-shadow:0 6px 20px rgba(0,0,0,.4)}
.iba-pbar-info{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;color:#f5f5f5;white-space:nowrap;overflow:hidden}
.iba-pbar-who{font-weight:500;color:#c7c7c7;overflow:hidden;text-overflow:ellipsis}
.iba-pbar-info .iba-test{margin-left:auto}
.iba-pbar-info .iba-pbar-min{margin:-6px -4px -6px auto;padding:4px 10px;font-size:18px;line-height:1}
.iba-pbar-info .iba-test + .iba-pbar-min{margin-left:2px}
.iba-ppill{padding:6px 11px;gap:5px;font-size:12px;background:rgba(28,28,30,.8);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px)}
.iba-ppill.done{color:#7ee05a}
/* no player: mesmo visual do botão de som do Instagram, ao lado (32 px, branco translúcido, sem borda) */
.iba-ppill.iba-glass,.iba-ppill.iba-glass:hover{box-sizing:border-box;height:32px;padding:0 12px;border:0;border-radius:16px;background:rgba(219,219,219,.2);box-shadow:none;-webkit-backdrop-filter:none;backdrop-filter:none;font-weight:600}
.iba-ppill.iba-glass:not(.done){color:#fff}
.iba-pbar-row{display:flex;gap:6px}
.iba-pbar-row .iba-btn{min-height:38px;flex:0 0 auto;padding:0 12px}
.iba-pbar-row .iba-btn.primary,.iba-pbar-row .done-btn{flex:1}
.iba-pbar .iba-status{padding:0 2px}
.iba-pbar .iba-status:empty{display:none}
`;

  function ensureRoot() {
    let root = document.getElementById('iba-root');
    if (!root) {
      const style = document.createElement('style');
      style.id = 'iba-style';
      style.textContent = CSS;
      document.head.appendChild(style);
      root = h('div', { id: 'iba-root' });
      root.addEventListener('keydown', (e) => e.stopPropagation());
      // cliques no painel não podem chegar ao Instagram (o modal do visualizador fecharia com "clique fora")
      for (const type of ['mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup', 'focusin']) root.addEventListener(type, (e) => e.stopPropagation());
      document.body.appendChild(root);
    }
    return root;
  }

  // Celular (tela estreita): o painel vira uma barra presa embaixo, na largura toda, logo acima da
  // caixa de mensagem; some enquanto você digita (o teclado já ocupa metade da tela).
  const isPhone = () => window.matchMedia('(max-width: 600px)').matches;
  const isTouch = () => window.matchMedia('(hover: none)').matches;
  const typingIn = (e) => {
    const t = e.target;
    return !!(t && t.closest && t.closest(SEL.composer) && outsideDialog(t) && !t.closest('#iba-root'));
  };
  // (o foco pode já ter sido tirado por dropComposerFocus, no mesmo evento: aí não conta como digitando)
  document.addEventListener('focusin', (e) => typingIn(e) && e.target.contains(document.activeElement) && document.getElementById('iba-root')?.classList.add('iba-typing'), true);
  document.addEventListener('focusout', (e) => typingIn(e) && document.getElementById('iba-root')?.classList.remove('iba-typing'), true);
  // Pílula que mudou de lugar (ex.: da barra da conversa pro cabeçalho do player e de volta):
  // a cópia antiga esmaece onde estava e a nova aparece esmaecendo no lugar novo.
  function crossfadePill(root, oldEl, oldRect, pill) {
    if (!oldRect || !oldRect.width || reduceMotion() || typeof pill.animate !== 'function') return;
    // ajuste de posição no meio de um fade (o cabeçalho do player ainda assentando): só acompanha
    if (pill.getAnimations().some((a) => a.id === 'iba-fade' && a.playState === 'running')) return;
    const nr = pill.getBoundingClientRect();
    if (Math.abs(oldRect.left - nr.left) + Math.abs(oldRect.top - nr.top) <= 2) return;
    ghostOut(root, oldEl === pill ? pill.cloneNode(true) : oldEl, oldRect);
    // mesmo esmaecer da troca de painel (ver render): só opacidade, sem subir
    pill.animate([{ opacity: 0 }, { opacity: 1 }], { id: 'iba-fade', duration: 200, easing: 'ease-out' });
  }
  // A pílula antiga (ghost) esmaece parada onde estava, com o visual que tinha, e sai da página.
  // at: ms já corridos, se ela estava no meio do fade.
  function ghostOut(root, ghost, oldRect, at = 0) {
    if (!oldRect || !oldRect.width || reduceMotion() || typeof ghost.animate !== 'function') return;
    ghost.classList.add('iba-ghost');
    ghost.style.cssText += `;position:fixed;left:${oldRect.left}px;top:${oldRect.top}px;width:${oldRect.width}px;height:${oldRect.height}px;margin:0;pointer-events:none`;
    root.appendChild(ghost);
    const out = ghost.animate([{ opacity: 1 }, { opacity: 0, transform: 'scale(.98)' }], { duration: 150, easing: 'ease-in', fill: 'forwards' });
    if (at) out.currentTime = at;
    out.finished
      .catch(() => {})
      .then(() => ghost.remove());
  }
  // Esconde a pílula enquanto o lugar novo dela ainda não existe (animado = esmaece como no crossfade).
  function hidePill(pill, animated) {
    if (pill.dataset.ibaHidden) return; // já escondida (ou sumindo): animar de novo partiria dela visível
    pill.style.pointerEvents = 'none';
    pill.dataset.ibaHidden = '1';
    if (pill.getAnimations().some((a) => a.id === 'iba-out')) return;
    if (!animated || reduceMotion() || typeof pill.animate !== 'function') {
      pill.style.opacity = '0';
      return;
    }
    pill.animate([{ opacity: 1 }, { opacity: 0, transform: 'scale(.98)' }], { id: 'iba-out', duration: 150, easing: 'ease-in', fill: 'forwards' });
  }
  // Mostra a pílula escondida (hidePill) já no lugar novo, aparecendo como no crossfade.
  function revealPill(root, pill, left, right, top) {
    root.style.left = left;
    root.style.right = right;
    root.style.top = top;
    if (!pill) return;
    pill.getAnimations().forEach((a) => a.cancel());
    pill.style.opacity = '';
    pill.style.pointerEvents = '';
    delete pill.dataset.ibaHidden;
    fadeInPill(pill);
  }
  function fadeInPill(pill) {
    if (reduceMotion() || typeof pill.animate !== 'function') return;
    pill.animate([{ opacity: 0 }, { opacity: 1 }], { id: 'iba-fade', duration: 200, easing: 'ease-out' });
  }
  // Muda a pílula de lugar com fade (ver crossfadePill). No meio de um redesenho só posiciona: a pílula
  // já é outra (talvez com outro visual), e quem esmaece é a antiga (ver render).
  let rendering = false;
  function placePill(root, left, right, top) {
    const s = root.style;
    if (s.left === left && s.right === right && s.top === top) return;
    const pill = root.querySelector(':scope > .iba-pill:not(.iba-ghost)');
    const before = pill && pill.getBoundingClientRect();
    s.left = left;
    s.right = right;
    s.top = top;
    if (pill && !rendering) crossfadePill(root, pill, before, pill);
  }
  function applyPos(root) {
    root.classList.toggle('iba-phone', isPhone());
    root.classList.toggle('iba-more', !!app.prefs.phoneMore);
    if (app.view === 'post') {
      root.dataset.spot = '';
      if (!app.playerExpanded) {
        // recolhida: pílula no cabeçalho da página ("‹ Post"), à direita
        const hb = postHeaderRect();
        const pill = root.querySelector(':scope > .iba-pill:not(.iba-ghost)');
        const ph = pill ? pill.offsetHeight || 30 : 30;
        root.style.left = root.style.bottom = 'auto';
        root.style.right = '12px';
        root.style.top = `${Math.max(4, Math.round((hb ? hb.top + hb.height / 2 : 22) - ph / 2))}px`;
      } else {
        // aberta: embaixo, logo acima da barra de navegação do Instagram (não cobre quem postou)
        root.style.left = root.style.right = '8px';
        root.style.top = 'auto';
        root.style.bottom = `${Math.max(8, Math.round(window.innerHeight - bottomNavTop() + 8))}px`;
      }
      return;
    }
    if (app.phonePlayer && app.view === 'main') {
      root.style.bottom = 'auto';
      // recolhida: pílula no cabeçalho do player, entre o nome da pessoa e o botão de som
      const pill = root.querySelector(':scope > .iba-pill:not(.iba-ghost)');
      const spot = root.dataset.spot;
      if (spot === 'closing') {
        // tocou no × (startPillClose): escondida até o player fechar; se ele não fechar, volta
        if (Date.now() - Number(root.dataset.pendingAt || 0) < 1500) {
          if (pill) hidePill(pill, false);
          return;
        }
        root.dataset.spot = 'player';
        revealPill(root, pill, root.style.left, root.style.right, root.style.top);
        return;
      }
      const mute = !app.playerExpanded && settledMuteRect();
      // vinda da conversa: primeiro termina de sumir (150 ms), só depois aparece no lugar novo
      const leaving = spot === 'slot' || (spot === 'pending' && Date.now() - Number(root.dataset.pendingAt || 0) < 160);
      if (mute && !leaving) {
        const ph = pill ? pill.offsetHeight || 30 : 30;
        const right = `${Math.round(document.documentElement.clientWidth - mute.left + 6)}px`;
        const top = `${Math.round(mute.top + mute.height / 2 - ph / 2)}px`;
        if (spot === 'pending') revealPill(root, pill, 'auto', right, top);
        else placePill(root, 'auto', right, top);
        root.dataset.spot = 'player';
        return;
      }
      if (!app.playerExpanded) {
        if (spot === 'player') return; // botão de som em movimento ou sumido por um instante: fica onde está
        // o player abriu mas o cabeçalho dele ainda está entrando: a pílula some já, junto com a
        // abertura do player, e reaparece no lugar novo quando o botão de som surgir
        if (spot === 'slot') {
          if (!pill) return; // redesenho em andamento: decide quando a pílula nova existir
          root.dataset.spot = 'pending';
          root.dataset.pendingAt = String(Date.now());
          // a pílula já com o visual do player nasce invisível; quem esmaece é a da conversa (ver render)
          hidePill(pill, !pill.classList.contains('iba-ppill'));
          return;
        }
        if (spot === 'pending') {
          if (Date.now() - Number(root.dataset.pendingAt || 0) < 1500) {
            if (pill) hidePill(pill, false);
            return;
          }
          // o botão de som não apareceu: reaparece na posição reserva, logo abaixo do cabeçalho
          revealPill(root, pill, 'auto', '8px', '60px');
          root.dataset.spot = '';
          return;
        }
      }
      // aberta: mini-barra logo abaixo do cabeçalho do player
      root.style.left = app.playerExpanded ? '8px' : 'auto';
      root.style.right = '8px';
      root.style.top = '60px';
      root.dataset.spot = '';
      return;
    }
    root.dataset.spot = '';
    if (isPhone() && !isPillView() && !app.viewerActive) {
      root.style.left = root.style.right = '0';
      root.style.top = 'auto';
      root.style.bottom = Math.max(0, Math.round(window.innerHeight - bottomLimit())) + 'px';
      return;
    }
    if (app.viewerActive) {
      // no visualizador: coluna da direita, fora do modal do Instagram
      root.style.left = root.style.bottom = 'auto';
      root.style.right = '20px';
      root.style.top = '64px';
      return;
    }
    // As pílulas (painel recolhido e "começar" de conversa sem backlog) ficam na barra do topo da
    // conversa, à esquerda dos ícones de ligação, onde não cobrem mensagem nenhuma.
    const isPill = isPillView();
    const slot = isPill ? headerSlot() : null;
    if (slot) {
      const pill = root.querySelector(':scope > .iba-pill');
      const ph = pill ? pill.offsetHeight || 39 : 39;
      root.style.bottom = 'auto';
      // right conta a partir da área visível, sem a barra de rolagem da página (clientWidth)
      placePill(root, 'auto', Math.max(8, Math.round(document.documentElement.clientWidth - slot.left + (isPhone() ? 4 : 12))) + 'px', Math.max(4, Math.round(slot.cy - ph / 2)) + 'px');
      root.dataset.spot = 'slot';
      if (app.pillEarly && pill) hidePill(pill, false); // player entrando (earlyPillOut): continua escondida
      return;
    }
    // posição arrastada: presa pela borda de cima (cresce pra baixo) ou de baixo (cresce pra cima),
    // conforme anchoredPos(). Pílula sem barra do topo na tela: canto padrão (inferior direito).
    const p = isPill ? null : app.prefs.pos;
    if (p && isFinite(p.left) && (isFinite(p.bottom) || isFinite(p.top))) {
      root.style.left = Math.max(0, Math.min(window.innerWidth - 60, p.left)) + 'px';
      root.style.right = 'auto';
      if (isFinite(p.bottom)) {
        root.style.bottom = Math.max(0, Math.min(window.innerHeight - 40, p.bottom)) + 'px';
        root.style.top = 'auto';
      } else {
        root.style.top = Math.max(0, Math.min(window.innerHeight - 40, p.top)) + 'px';
        root.style.bottom = 'auto';
      }
    } else {
      // posição padrão (e a pílula recolhida): canto inferior direito, logo acima da caixa de mensagem
      root.style.left = root.style.top = 'auto';
      root.style.right = '24px';
      root.style.bottom = Math.max(16, Math.round(window.innerHeight - bottomLimit() + 12)) + 'px';
    }
  }
  const isPillView = () => app.view === 'pill' || (app.view === 'main' && !app.viewerActive && app.prefs.collapsed);
  // Lugar da pílula na barra do topo: borda esquerda do primeiro ícone (ligação…) e o centro vertical dele.
  function headerSlot() {
    let best = null;
    for (const svg of document.querySelectorAll(SEL.headerIcon)) {
      if (inSnap(svg)) continue;
      const r = (svg.closest('[role="button"]') || svg).getBoundingClientRect();
      if (!r.width || r.top < 0 || r.bottom > 140) continue;
      if (!best || r.left < best.left) best = { left: r.left, cy: r.top + r.height / 2 };
    }
    return best;
  }
  // Limite de baixo do painel: o topo da caixa de mensagem da DM (a "pílula" arredondada; acompanha a
  // caixa crescendo ou a barra "Respondendo a…"). Sem caixa na tela, o rodapé da janela.
  function bottomLimit() {
    if (app.viewerActive) return window.innerHeight;
    // a barra "Respondendo a…" do Responder sem pular fica acima da caixa: o painel não a cobre
    const rb = document.getElementById('iba-replybar');
    if (rb && rb.isConnected && rb.getBoundingClientRect().height) return rb.getBoundingClientRect().top;
    const box = composerBox();
    if (!box) return window.innerHeight;
    let n = box;
    for (let i = 0; i < 8 && n; i++, n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (parseFloat(cs.borderTopWidth) > 0 && parseFloat(cs.borderTopLeftRadius) >= 10) return n.getBoundingClientRect().top;
    }
    return box.getBoundingClientRect().top - 12;
  }
  // Borda de cima mais perto do topo da página do que a de baixo está do topo da caixa de mensagem
  // → preso por cima (expande pra baixo); senão → preso por baixo (expande pra cima).
  // "a" marca que a regra já foi aplicada.
  function anchoredPos(rect, left) {
    const topGap = rect.top;
    const bottomGap = bottomLimit() - rect.bottom;
    return topGap < bottomGap ? { left, top: Math.max(0, rect.top), a: 'top' } : { left, bottom: Math.max(0, window.innerHeight - rect.bottom), a: 'bottom' };
  }
  function makeDraggable(handle, root) {
    handle.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target.closest('button') || isPhone()) return; // no celular o painel é fixo
      e.preventDefault();
      const r = root.getBoundingClientRect();
      const dx = e.clientX - r.left;
      const dy = e.clientY - r.top;
      let moved = false;
      const move = (ev) => {
        moved = true;
        const top = ev.clientY - dy;
        app.prefs.pos = { left: ev.clientX - dx, bottom: window.innerHeight - (top + root.offsetHeight) };
        applyPos(root);
      };
      const up = () => {
        window.removeEventListener('mousemove', move, true);
        window.removeEventListener('mouseup', up, true);
        if (moved) {
          // decide pra que lado o painel cresce, conforme a borda mais próxima da página
          app.prefs.pos = anchoredPos(root.getBoundingClientRect(), app.prefs.pos.left);
          savePrefs();
          applyPos(root);
        }
      };
      // captura: o painel barra a propagação do mouseup, então ouvimos antes dele
      window.addEventListener('mousemove', move, true);
      window.addEventListener('mouseup', up, true);
    });
  }

  function setStatus(text, pct = null, autoClearMs = 0) {
    app.statusText = text || '';
    app.statusPct = pct;
    clearTimeout(app.statusTimer);
    app.statusTimer = 0;
    if (autoClearMs) {
      app.statusTimer = setTimeout(() => {
        app.statusTimer = 0;
        setStatus('');
      }, autoClearMs);
    }
    paintStatus();
  }
  const pctText = () => `${Math.round((app.statusPct || 0) * 100)}%`;
  function paintStatus() {
    // sem exigir que já esteja na página: os painéis chamam isto antes de serem montados, e a linha
    // nasceria vazia a cada redesenho (piscava durante a leitura da fila)
    if (app.pillPct) app.pillPct.textContent = pctText();
    const el = app.statusEl;
    if (!el) return;
    el.textContent = '';
    if (!app.statusText) return;
    // na leitura da fila, o indicador já aparece no topo do painel ("Lendo a fila…")
    if (app.loading && !queuePartial()) el.append(miniSpin());
    el.append(app.statusText);
    if (app.loading) el.append(h('a', { onclick: () => (app.cancelLoad = true) }, 'cancelar'));
    if (app.statusPct != null) el.append(h('div', { class: 'sb' }, h('i', { style: `width:${Math.round(app.statusPct * 100)}%` })));
  }

  // Recolher: o painel encolhe até a pílula na barra do topo. Expandir: cresce da pílula
  // de volta pra posição onde estava. Sem animação se o sistema pedir "reduzir movimento".
  let collapseAnimating = false;
  async function toggleCollapse() {
    if (collapseAnimating) return;
    const root = ensureRoot();
    const reduce = reduceMotion();
    const fromEl = root.firstElementChild;
    const from = fromEl && fromEl.getBoundingClientRect();
    const canAnimate = !reduce && from && from.width > 0 && typeof fromEl.animate === 'function';
    collapseAnimating = true;
    try {
      if (!app.prefs.collapsed) {
        // recolher
        const ghost = canAnimate ? fromEl.cloneNode(true) : null;
        app.prefs.collapsed = true;
        savePrefs();
        render();
        const pill = root.firstElementChild;
        if (ghost && pill) {
          const to = pill.getBoundingClientRect();
          ghost.style.cssText += `;position:fixed;left:${from.left}px;top:${from.top}px;width:${from.width}px;height:${from.height}px;margin:0;pointer-events:none;transform-origin:0 0;z-index:1`;
          root.appendChild(ghost);
          pill.style.opacity = '0';
          const s = Math.max(0.12, Math.min(to.width / from.width, to.height / from.height));
          await ghost
            .animate(
              [
                { transform: 'none', opacity: 1, borderRadius: '16px' },
                { transform: `translate(${to.left - from.left}px, ${to.top - from.top}px) scale(${s})`, opacity: 0.15, borderRadius: '40px' },
              ],
              { duration: 260, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'forwards' }
            )
            .finished.catch(() => {});
          ghost.remove();
          if (pill.isConnected) {
            pill.style.opacity = '';
            pill.animate([{ transform: 'scale(.7)', opacity: 0 }, { transform: 'scale(1)', opacity: 1 }], { duration: 160, easing: 'ease-out' });
          }
        }
      } else {
        // expandir
        app.prefs.collapsed = false;
        savePrefs();
        render();
        ensureHighlight();
        const panel = root.firstElementChild;
        if (canAnimate && panel) {
          const to = panel.getBoundingClientRect();
          const s = Math.max(0.12, Math.min(from.width / to.width, from.height / to.height));
          panel.style.transformOrigin = '0 0';
          await panel
            .animate(
              [
                { transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${s})`, opacity: 0.15, borderRadius: '40px' },
                { transform: 'none', opacity: 1, borderRadius: '16px' },
              ],
              { duration: 280, easing: 'cubic-bezier(.2,.8,.2,1)' }
            )
            .finished.catch(() => {});
          panel.style.transformOrigin = '';
        }
      }
    } finally {
      collapseAnimating = false;
    }
  }

  function itemTitle(it) {
    const T = TYPES[it.type];
    const who = it.author ? (it.type === 'link' ? it.author : '@' + it.author.replace(/^@/, '')) : '';
    return h('div', { class: 'iba-type' }, `${T.icon} ${T.label}`, who ? h('span', { class: 'iba-author', title: who }, who) : '');
  }
  // Botão do meio quando o item já está feito: verde "✓ Feito"; no hover, "↶ Desmarcar" (o clique desmarca).
  function doneButton(disabled) {
    return h(
      'button',
      { class: 'iba-btn done-btn', title: 'Desmarca o feito e continua neste item (U desfaz). F vai pro próximo pendente.', disabled, onclick: actToggle },
      h('span', { class: 'is' }, '✓ Feito'),
      h('span', { class: 'hover' }, '↶ Desmarcar')
    );
  }
  // Botão do meio quando o item está pendente. Com texto no campo de resposta do visualizador, envia antes.
  function setDoneNextLabel(btn, hasDraft) {
    btn.textContent = hasDraft ? 'Enviar + Feito ▶' : 'Feito ▶';
    btn.title = hasDraft ? 'Envia a resposta escrita, marca como feito e vai pro próximo (F)' : 'Marca como feito e vai pro próximo (F)';
  }
  // Linha ◀ / Feito / Pular, a mesma nos dois painéis (as ações sabem em qual painel estão).
  function navRow(q, cur, busy = false) {
    const i = cur ? q.indexOf(cur) : -1;
    let mid;
    if (cur && isDone(cur)) mid = doneButton(busy);
    else {
      // pisca quando você já reagiu/respondeu mas o item ainda não foi marcado
      mid = h('button', { class: 'iba-btn primary iba-done-next' + (cur && cur.handled ? ' pulse' : ''), disabled: busy || !cur, onclick: actDone });
      setDoneNextLabel(mid, !!(app.viewerActive && normText(app.viewerDraft)));
    }
    return h(
      'div',
      { class: 'iba-row' },
      h('button', { class: 'iba-btn', title: 'Item anterior da fila (P)', onclick: actPrev, disabled: busy || i <= 0 }, '◀'),
      mid,
      // item já feito: não há o que "pular", é só ir pro próximo
      cur && isDone(cur)
        ? h('button', { class: 'iba-btn', title: 'Vai pro próximo pendente (N)', onclick: actNext, disabled: busy || !nextPendingAfter(q, i) }, 'Próximo ▶')
        : h('button', { class: 'iba-btn', title: 'Pula pro próximo pendente sem marcar (N)', onclick: actNext, disabled: busy || !cur || !nextPendingAfter(q, i) }, 'Pular ▶')
    );
  }
  // Estrutura comum dos painéis: cabeçalho, corpo, linha de status e rodapé de atalhos.
  function panelShell(cls, head, body, keys) {
    const panel = h('div', { class: cls }, head, body);
    app.statusEl = h('div', { class: 'iba-status' });
    panel.append(app.statusEl);
    paintStatus();
    if (keys) panel.append(keys);
    return panel;
  }

  function itemCard(it, q, extraClass) {
    const done = isDone(it);
    const pos = q ? q.indexOf(it) : -1;
    const card = h('div', { class: 'iba-card' + (done && !extraClass ? ' done' : '') + (extraClass ? ' ' + extraClass : '') });
    card.append(itemTitle(it));
    if (it.by) card.append(h('div', { class: 'iba-by' }, avatar(it.by), h('span', null, 'de ', h('b', null, personName(it.by)))));
    card.append(h('div', { class: 'iba-meta' }, cap(fmtFull.format(it.ts)), pos >= 0 ? ` · item ${pos + 1} de ${q.length}` : ''));
    if (it.text) card.append(h('div', { class: 'iba-att' }, `“${trunc(it.text, 110)}”`));
    const shown = it.att.slice(0, 3);
    // (by: em grupo, comentário de outra pessoa no item)
    for (const [k, t, by] of shown) card.append(h('div', { class: 'iba-att' }, k === 'audio' ? `🎤 Áudio ${by ? 'de ' + personName(by) : 'junto'}` : `💬 ${by ? personName(by) + ': ' : ''}“${trunc(t, 110)}”`));
    if (it.att.length > shown.length) card.append(h('div', { class: 'iba-att' }, `+ ${it.att.length - shown.length} mensagem(ns) junto`));
    // minhas respostas, com o ícone de resposta
    const replies = it.replies || [];
    for (const t of replies.slice(-2)) card.append(h('div', { class: 'iba-att iba-mine', title: 'Sua resposta' }, t ? `↩ “${trunc(t, 110)}”` : '↩ Você respondeu'));
    if (replies.length > 2) card.append(h('div', { class: 'iba-att iba-mine' }, `↩ + ${replies.length - 2} resposta(s) sua(s)`));
    // feito/pendente é indicado pelo botão do meio; aqui só a reação (ou "respondeu" sem texto conhecido)
    const badges = h('div', { class: 'iba-badges' });
    // ️: mostra como emoji colorido (o Instagram guarda "❤" sem o seletor de variação)
    if (it.react) badges.append(h('span', { class: 'iba-badge b-hand' }, `Você reagiu ${it.react.includes('️') ? it.react : it.react + '️'}`));
    else if (it.handled && !replies.length) badges.append(h('span', { class: 'iba-badge b-hand' }, it.handled));
    if (it.unav) badges.append(h('span', { class: 'iba-badge b-unav' }, (it.note || 'Indisponível') + ' — pode marcar sem ver'));
    else if (it.note) badges.append(h('span', { class: 'iba-badge b-note' }, it.note));
    if (badges.childNodes.length) card.append(badges);
    return card;
  }

  function header(root, { collapse, close }) {
    const name = app.partnerName ? h('small', null, ' · ' + app.partnerName) : '';
    const head = h(
      'div',
      { class: 'iba-head', title: `Backlog Assistant v${SCRIPT_VERSION} · arraste para mover` },
      h('div', { class: 'iba-title' }, '📥 Backlog', name, testBadge()),
      collapse
        ? h('button', { class: 'iba-ib' + (app.prefs.list ? ' on' : ''), title: app.prefs.list ? 'Voltar ao item (L)' : 'Ver todos os itens em lista (L)', onclick: toggleList }, '☰')
        : '',
      // no celular, Filtros e Opções ficam atrás deste botão (o painel em barra precisa ser baixo)
      collapse && isPhone()
        ? h(
            'button',
            {
              class: 'iba-ib' + (app.prefs.phoneMore ? ' on' : ''),
              title: 'Filtros e opções',
              onclick: () => {
                app.prefs.phoneMore = !app.prefs.phoneMore;
                savePrefs();
                render();
              },
            },
            '⚙'
          )
        : '',
      collapse ? h('button', { class: 'iba-ib', title: 'Recolher (H)', onclick: toggleCollapse }, '–') : '',
      close ? h('button', { class: 'iba-ib', title: 'Fechar', onclick: close }, '✕') : ''
    );
    makeDraggable(head, root);
    return head;
  }

  function section(key, title, buildBody) {
    const open = !!app.prefs.open[key];
    const sec = h('div', { class: 'iba-sec' });
    sec.append(
      h(
        'div',
        {
          class: 'iba-sechead',
          onclick: () => {
            app.prefs.open[key] = !open;
            savePrefs();
            render();
          },
        },
        h('span', null, title),
        h('span', null, open ? '▾' : '▸')
      )
    );
    if (open) sec.append(buildBody());
    return sec;
  }

  /* ---------- modo lista ---------- */
  function toggleList() {
    app.prefs.list = !app.prefs.list;
    app.listFollow = true; // ao abrir, rola a lista até o item atual
    savePrefs();
    render();
  }
  function toggleItemDone(it) {
    pushUndo(it.id);
    app.st.manual[it.id] = isDone(it) ? 'p' : 'd';
    saveState();
    render();
    ensureHighlight();
  }
  function listRow(it, i, cur) {
    const T = TYPES[it.type];
    const done = isDone(it);
    const who = it.author
      ? it.type === 'link'
        ? it.author
        : '@' + it.author.replace(/^@/, '')
      : it.text
        ? `“${trunc(it.text, 48)}”`
        : it.note || T.label;
    const extras = [];
    const nText = it.att.filter((a) => a[0] === 'texto').length;
    const nAudio = it.att.filter((a) => a[0] === 'audio').length;
    if (nText) extras.push(nText > 1 ? `💬${nText}` : '💬');
    if (nAudio) extras.push('🎤');
    if (it.handled) extras.push(it.handled.startsWith('Você reagiu') ? it.handled.replace('Você reagiu ', '') : '↩');
    const tip = [
      `${T.label}${it.author ? ' · ' + who : ''} — ${cap(fmtFull.format(it.ts))}`,
      it.text ? `“${it.text}”` : '',
      it.by ? `de ${personName(it.by)}` : '',
      ...it.att.map(([k, t, by]) => (by ? personName(by) + ': ' : '') + (k === 'audio' ? '🎤 Áudio' : `💬 “${t}”`)),
      it.handled,
      it.unav ? it.note || 'Indisponível' : '',
      'Clique para ir até o item',
    ]
      .filter(Boolean)
      .join('\n');
    return h(
      'div',
      {
        class: 'iba-li' + (it === cur ? ' cur' : '') + (done ? ' done' : ''),
        'data-id': it.id,
        title: tip,
        onclick: () => {
          app.st.currentId = it.id;
          go();
        },
      },
      h(
        'span',
        {
          class: 'iba-chk',
          title: done ? 'Marcar como pendente' : 'Marcar como feito',
          onclick: (e) => {
            e.stopPropagation();
            toggleItemDone(it);
          },
        },
        '✓'
      ),
      h('span', { class: 'iba-li-ico' }, it.unav ? '⚠️' : T.icon),
      h('span', { class: 'iba-li-time' }, fmtTime.format(it.ts)),
      it.by ? avatar(it.by) : '',
      h('span', { class: 'iba-li-who' }, who),
      extras.length ? h('span', { class: 'iba-li-extra' }, extras.join(' ')) : '',
      h('span', { class: 'iba-li-num' }, `#${i + 1}`)
    );
  }
  function listView(q, cur) {
    const wrap = h('div');
    const pendingOnly = !!app.prefs.listPendingOnly;
    const nPending = q.filter((x) => !isDone(x)).length;
    const seg = (label, on, value) =>
      h(
        'button',
        {
          class: 'iba-seg-b' + (on ? ' on' : ''),
          onclick: () => {
            app.prefs.listPendingOnly = value;
            app.listFollow = true;
            savePrefs();
            render();
          },
        },
        label
      );
    wrap.append(h('div', { class: 'iba-seg' }, seg(`Todos · ${q.length}`, !pendingOnly, false), seg(`Pendentes · ${nPending}`, pendingOnly, true)));
    const list = h('div', { class: 'iba-list' });
    let lastDay = '';
    q.forEach((it, i) => {
      if (pendingOnly && isDone(it) && it !== cur) return;
      const day = fmtDayHead.format(it.ts);
      if (day !== lastDay) {
        list.append(h('div', { class: 'iba-day' }, day));
        lastDay = day;
      }
      list.append(listRow(it, i, cur));
    });
    if (!list.children.length) list.append(h('div', { class: 'iba-empty' }, 'Nada pendente aqui. 🎉'));
    list.addEventListener('scroll', () => (app.listScroll = list.scrollTop), { passive: true });
    app.listEl = list;
    wrap.append(list);
    return wrap;
  }
  // Depois de redesenhar: mantém a rolagem da lista, ou rola até o item atual se ele mudou.
  function settleList(curId) {
    const list = app.listEl;
    if (!list || !list.isConnected) return;
    const row = curId && list.querySelector(`.iba-li[data-id="${window.CSS.escape(curId)}"]`);
    const follow = app.listFollow || curId !== app.listCurId;
    app.listFollow = false;
    app.listCurId = curId;
    list.scrollTop = app.listScroll || 0;
    if (follow && row) {
      const top = row.offsetTop;
      const visible = top >= list.scrollTop + 24 && top + row.offsetHeight <= list.scrollTop + list.clientHeight;
      if (!visible) list.scrollTop = Math.max(0, top - list.clientHeight / 2);
    }
    app.listScroll = list.scrollTop;
  }

  // Indicador giratório. O painel é redesenhado durante a leitura: o atraso negativo faz o giro continuar
  // de onde estava, em vez de recomeçar a cada redesenho.
  const miniSpin = () => h('span', { class: 'iba-mini-spin', style: `animation-delay:-${Date.now() % 900}ms` });
  function mainBody() {
    const body = h('div', { class: 'iba-body' });
    const q = queue();
    const cur = currentItem(q);
    const done = q.filter(isDone).length;
    const left = q.length - done;
    const partial = queuePartial();
    const reading = partial && !!app.loading;
    const waiting = waitingResume();
    const unread = waiting && queueUnread(); // sem contagens: seriam só das mensagens recentes

    if (unread) body.append(h('div', { class: 'iba-reading' }, 'Fila ainda não lida neste aparelho'));
    else if (reading) {
      // contagens crescendo: esmaecidas e com "até agora", pra não parecerem as finais
      body.append(h('div', { class: 'iba-reading' }, miniSpin(), 'Lendo a fila…'));
      body.append(
        h(
          'div',
          { class: 'iba-partial' },
          h('div', { class: 'iba-prog' }, h('span', null, h('b', null, `${done}`), ` de ${q.length} feitos até agora`), h('span', null, `${left} restantes`)),
          h('div', { class: 'iba-bar' }, h('i', { style: `width:${q.length ? (done / q.length) * 100 : 0}%` }))
        )
      );
    } else {
      body.append(
        h('div', { class: 'iba-prog' }, h('span', null, h('b', null, `${done}`), ` de ${q.length} feitos`), h('span', null, left ? `${left} restantes` : partial ? '' : 'tudo em dia'))
      );
      body.append(h('div', { class: 'iba-bar' }, h('i', { style: `width:${q.length ? (done / q.length) * 100 : 0}%` })));
      // leitura cancelada (Esc) ou interrompida
      if (waiting && partial) body.append(h('div', { class: 'iba-warn' }, 'Há mensagens novas que ainda não entraram na conta.'));
      else if (partial) body.append(h('div', { class: 'iba-warn' }, 'Contagem parcial: a fila não foi toda lida. ', h('a', { onclick: () => resume() }, 'Ler o resto')));
    }

    if (waiting || (app.resuming && !reading)) {
      // antes de chegar ao item, só o botão de retomar; o cartão mostra onde ele vai parar
      const next = q.find((x) => !isDone(x));
      if (unread) {
        // o próximo da fila ainda não é conhecido, mas os recentes já dá pra usar
        if (q.length) body.append(h('p', { class: 'iba-p' }, 'Só os itens recentes, por enquanto:'), listView(q, null));
      } else if (!reading) {
        if (app.prefs.list) body.append(listView(q, next));
        else if (next) body.append(itemCard(next, q));
      }
      body.append(
        h(
          'div',
          { class: 'iba-row' },
          h(
            'button',
            { class: 'iba-btn primary iba-resume', disabled: !waiting, title: unread ? 'Lê a fila desde o início e vai pro primeiro item pendente' : 'Carrega a conversa até o primeiro item pendente e vai pra ele', onclick: () => resume() },
            waiting ? (unread ? '▶ Ler a fila e retomar' : '▶ Retomar de onde parou') : 'Carregando a conversa…'
          )
        )
      );
    } else if (reading) {
      // sem item nem botões: o atual ainda pode não ser o primeiro pendente de verdade
    } else if (!q.length) {
      body.append(h('div', { class: 'iba-empty' }, h('b', null, '📭'), 'Nenhum item na fila com os filtros atuais.'));
    } else {
      if (!left && !partial) body.append(h('div', { class: 'iba-empty' }, h('b', null, '🎉'), 'Tudo em dia! Novos compartilhamentos entram no fim da fila sozinhos.'));
      if (cur && app.located === false)
        body.append(h('div', { class: 'iba-warn' }, 'Item não encontrado na conversa. ', h('a', { onclick: actCenter }, 'Tentar de novo')));
      if (app.prefs.list) body.append(listView(q, cur));
      else if (cur) body.append(itemCard(cur, q));
      body.append(navRow(q, cur));
      // marcar/desmarcar fica com o botão do meio (Feito ▶ / ✓ Feito → ↶ Desmarcar)
      if (!app.prefs.list)
        body.append(
          h(
            'div',
            { class: 'iba-row' },
            h('button', { class: 'iba-btn sm', title: 'Desfaz a última marcação (U)', onclick: actUndo, disabled: !app.st.undo.length }, '↶ Desfazer'),
            h('button', { class: 'iba-btn sm', title: 'Volta a mostrar o item atual (C)', onclick: actCenter, disabled: !cur }, '◎ Ir ao item'),
            // no celular não há hover nem tecla R: o Responder sem pular fica aqui
            isPhone() ? h('button', { class: 'iba-btn sm', title: 'Responder sem pular', onclick: actReply, disabled: !cur }, '↩ Responder') : ''
          )
        );
      const firstPending = q.find((x) => !isDone(x));
      if (firstPending && cur && firstPending.ts < cur.ts)
        body.append(h('div', { class: 'iba-warn' }, `Há ${q.filter((x) => !isDone(x) && x.ts < cur.ts).length} pendente(s) antes deste. `, h('a', { onclick: actFirstPending }, 'Ir ao primeiro')));
    }

    // Contagem por tipo ou por pessoa: mesmas regras da fila (início e stories expirados ocultos), só que
    // sem o próprio filtro, pra que o total dos ligados some exatamente o total do topo.
    const countBy = (keyOf, keep) => {
      const counts = {};
      for (const it of app.sorted) {
        if (app.st.startTs != null && it.ts < app.st.startTs) continue;
        if (app.st.settings.hideExpired && it.type === 'story' && it.unav) continue;
        if (!keep(it)) continue;
        const c = (counts[keyOf(it)] = counts[keyOf(it)] || { n: 0, p: 0 });
        c.n++;
        if (!isDone(it)) c.p++;
      }
      return counts;
    };
    const chipCount = (c) => (unread ? '' : h('small', reading ? { class: 'iba-partial' } : null, `${c.p}/${c.n}${reading ? '…' : ''}`));
    if (app.isGroup)
      body.append(
        section('people', 'Filtro por pessoa  ·  restantes/total', () => {
          const chips = h('div', { class: 'iba-chips' });
          const counts = countBy(
            (it) => it.by,
            (it) => app.st.settings.types[it.type]
          );
          const ids = [...new Set([...Object.keys(app.people), ...Object.keys(counts)])].sort((a, b) => (counts[b] || { n: 0 }).n - (counts[a] || { n: 0 }).n);
          for (const id of ids) {
            const off = app.st.settings.peopleOff || {};
            const c = counts[id] || { n: 0, p: 0 };
            chips.append(
              h(
                'button',
                {
                  class: 'iba-chip iba-chip-p' + (off[id] ? '' : ' on'),
                  title: `${c.p} restantes de ${c.n} no total`,
                  onclick: () => {
                    const next = { ...off };
                    if (next[id]) delete next[id];
                    else next[id] = true;
                    app.st.settings.peopleOff = next;
                    saveState();
                    render();
                    ensureHighlight();
                  },
                },
                avatar(id),
                `${personName(id)} `,
                chipCount(c)
              )
            );
          }
          return chips;
        })
      );
    body.append(
      section('filters', 'Filtros por tipo  ·  restantes/total', () => {
        const chips = h('div', { class: 'iba-chips' });
        const counts = countBy(
          (it) => it.type,
          (it) => !personOff(app.st.settings, it)
        );
        for (const [k, T] of Object.entries(TYPES)) {
          const on = !!app.st.settings.types[k];
          const c = counts[k] || { n: 0, p: 0 };
          chips.append(
            h(
              'button',
              {
                class: 'iba-chip' + (on ? ' on' : ''),
                title: `${c.p} restantes de ${c.n} no total` + (T.attach ? ' (só os isolados; os que acompanham um item já aparecem junto dele)' : ''),
                onclick: () => {
                  app.st.settings.types[k] = !on;
                  saveState();
                  render();
                  ensureHighlight();
                },
              },
              `${T.icon} ${T.plural} `,
              chipCount(c)
            )
          );
        }
        return chips;
      })
    );

    body.append(
      section('options', 'Opções', () => {
        const box = h('div');
        const nHandled = app.sorted.filter((x) => x.handled && app.st.startTs != null && x.ts >= app.st.startTs).length;
        const opt = (label, hint, key) =>
          h(
            'label',
            { class: 'iba-opt' },
            h('input', {
              type: 'checkbox',
              checked: !!app.st.settings[key],
              onchange: (e) => {
                app.st.settings[key] = e.target.checked;
                saveState();
                render();
              },
            }),
            h('span', null, label, hint ? h('small', null, hint) : '')
          );
        box.append(opt('Contar como feitos os itens que você já respondeu ou reagiu', `${nHandled} itens desde o início`, 'autoDone'));
        box.append(opt('Ocultar stories expirados', 'Não dá pra assistir mesmo', 'hideExpired'));
        box.append(opt('Não pular para o fim da conversa depois de enviar mensagem', 'Vale pra mensagens comuns. Nas respostas, decide o botão: o Responder do Instagram pula; o de ponto amarelo, não', 'holdOnSend'));
        box.append(opt('Avançar sozinho na conversa', 'Depois de reagir ou responder ao item atual na conversa, marca como feito e vai pro próximo', 'autoAdvanceDm'));
        box.append(opt('Avançar sozinho no visualizador', 'Depois de reagir ou responder por lá, marca como feito e abre o próximo', 'autoAdvance'));
        box.append(
          h(
            'div',
            { class: 'iba-row', style: 'margin-top:8px' },
            h('button', { class: 'iba-btn sm', title: 'Escolher outra data ou mensagem de início', onclick: openSetup }, `Início: ${app.st.startTs ? fmtDay.format(app.st.startTs) : '—'} ✎`),
            h(
              'button',
              { class: 'iba-btn sm', title: 'Rola até o início pra garantir que tudo foi lido', onclick: () => loadHistory(app.st.startTs - 1, 'Recarregando histórico').then(() => jumpTo(currentItem())) },
              '⟳ Histórico'
            )
          )
        );
        box.append(syncSection());
        box.append(
          h(
            'div',
            { class: 'iba-row' },
            h('button', { class: 'iba-btn sm', onclick: copyBackup }, 'Copiar backup'),
            h('button', { class: 'iba-btn sm', onclick: restoreBackup }, 'Restaurar backup')
          )
        );
        box.append(
          h(
            'div',
            { class: 'iba-row' },
            h('button', { class: 'iba-btn sm', title: 'Pede um segundo clique pra confirmar', onclick: (e) => resetAll(e.currentTarget) }, 'Zerar progresso')
          )
        );
        return box;
      })
    );
    return body;
  }

  // Aparelho novo, com a fila já na nuvem: tela só do token, separada da escolha da data.
  function importBody() {
    const body = h('div', { class: 'iba-body' });
    const input = h('input', { type: 'password', class: 'iba-input', placeholder: 'Cole o token aqui', autocomplete: 'off' });
    const go = h('button', { class: 'iba-btn primary', onclick: () => connect() }, 'Trazer fila');
    const connect = () => {
      if (!input.value.trim() || go.disabled) return;
      go.disabled = input.disabled = true;
      go.textContent = 'Conectando…';
      connectSync(input.value);
    };
    input.addEventListener('keydown', (e) => e.key === 'Enter' && connect());
    body.append(
      h('div', { class: 'iba-h' }, 'Trazer de outro aparelho'),
      h('p', { class: 'iba-p' }, 'Use um token da mesma conta do GitHub que você conectou lá.'),
      h('div', { class: 'iba-row' }, input),
      h('div', { class: 'iba-row' }, h('button', { class: 'iba-btn', onclick: () => ((app.setupImport = false), render()) }, '← Voltar'), go),
      h('p', { class: 'iba-p', style: 'margin:10px 0 4px' }, 'Não guardou o token? O GitHub não mostra de novo, mas outro serve. ', h('a', { class: 'iba-link', href: SYNC.tokenUrl, target: '_blank', rel: 'noopener' }, 'Criar token'))
    );
    return body;
  }
  function setupBody() {
    // sem fila nesta conversa: oferece trazer de outro aparelho ou, já conectado, diz se a nuvem tem uma
    const fresh = !!gmApi.xhr && !(app.st && app.st.startConfirmed);
    if (fresh && app.setupImport && !sync.token) return importBody();
    const body = h('div', { class: 'iba-body' });
    body.append(h('div', { class: 'iba-h' }, 'Onde começa o backlog?'));
    body.append(h('p', { class: 'iba-p' }, 'Tudo antes do início conta como resolvido. Você pode mudar isso depois.'));
    const dateVal = app.setupDate || (app.st && app.st.startTs ? isoDay(app.st.startTs) : CONFIG.DEFAULT_START_DATE || isoDay(Date.now() - 30 * 864e5));
    const input = h('input', { class: 'iba-input', type: 'date', value: dateVal, max: isoDay(Date.now()) });
    input.addEventListener('input', () => (app.setupDate = input.value));
    const busy = !!app.loading;
    input.addEventListener('keydown', (e) => e.key === 'Enter' && previewFromDate(input.value));
    body.append(h('div', { class: 'iba-row' }, input, h('button', { class: 'iba-btn primary', disabled: busy, onclick: () => previewFromDate(input.value) }, 'Ver início')));
    body.append(h('div', { class: 'iba-or' }, 'ou'));
    body.append(
      h(
        'div',
        { class: 'iba-row' },
        h('button', { class: 'iba-btn', style: 'flex:1.9', disabled: busy, onclick: app.picking ? stopPicking : startPicking }, app.picking ? 'Cancelar clique' : '🖱️ Clicar numa mensagem'),
        h('button', { class: 'iba-btn', disabled: busy, title: 'Acha o último item em que você reagiu ou respondeu', onclick: previewSuggestion }, '✨ Sugerir')
      )
    );
    if (fresh && !sync.token)
      body.append(
        h(
          'div',
          { class: 'iba-import' },
          h('span', null, 'Já usa em outro aparelho?'),
          h('button', { class: 'iba-btn sm', onclick: () => ((app.setupImport = true), render()) }, 'Trazer fila')
        )
      );
    else if (fresh) {
      sync.setupEl = h('div', { class: 'iba-import' });
      paintSync();
      body.append(sync.setupEl);
    }
    return body;
  }

  function previewBody() {
    const body = h('div', { class: 'iba-body' });
    const it = app.previewItem;
    body.append(h('div', { class: 'iba-h' }, 'Confirme o início'));
    body.append(h('p', { class: 'iba-p' }, app.previewNote + ' A mensagem está destacada em verde na conversa.'));
    body.append(itemCard(it, null, 'start'));
    const st = app.st;
    const elig = app.sorted.filter((x) => x.ts >= it.ts && eligible(x));
    const pre = elig.filter((x) => st.settings.autoDone && x.handled && st.manual[x.id] !== 'p').length;
    body.append(
      h(
        'p',
        { class: 'iba-p' },
        `${plural(elig.length, 'item', 'itens')} a partir daqui` + (pre ? `, ${pre} já com reação ou resposta sua (contam como feitos).` : '.')
      )
    );
    body.append(
      h(
        'div',
        { class: 'iba-row' },
        h('button', { class: 'iba-btn sm', onclick: () => ((app.view = 'setup'), (app.previewItem = null), render(), ensureHighlight()) }, '← Voltar'),
        h('button', { class: 'iba-btn sm', title: 'Mostrar de novo', onclick: () => jumpTo(it) }, '◎ Ver'),
        h('button', { class: 'iba-btn ok', onclick: confirmStart }, '✓ Começar daqui')
      )
    );
    return body;
  }

  /* ---------- painel do visualizador (resposta rápida + navegação) ---------- */
  function viewerPanel() {
    const q = queue();
    const it = viewerItem();
    const i = it ? q.indexOf(it) : -1;
    const done = q.filter(isDone).length;
    const busy = !!app.viewerBusy;
    const head = h(
      'div',
      { class: 'iba-head', style: 'cursor:default' },
      h('div', { class: 'iba-title' }, '📥 ', i >= 0 ? `${i + 1} de ${q.length}` : 'Backlog', h('small', null, ` · ${q.length - done} restantes`), testBadge())
    );
    const body = h('div', { class: 'iba-body' });
    if (it) body.append(itemCard(it, q));
    // barra de reações: a minha fica destacada (clicar remove); clicar em outra troca
    const rx = h('div', { class: 'iba-rx' });
    QUICK_REACTIONS.forEach((emoji, k) => {
      const mine = it && it.react && emojiKey(it.react) === emojiKey(emoji);
      const title = mine ? `Sua reação · clique pra remover (${k + 1})` : it && it.react ? `Trocar sua reação por ${emoji} (${k + 1})` : `Reagir ${emoji} na DM (${k + 1})`;
      rx.append(h('button', { class: 'iba-rx-b' + (mine ? ' on' : ''), title, disabled: busy || !it, onclick: () => viewerReact(emoji) }, emoji));
    });
    body.append(rx);
    // multilinha: Enter envia, Shift+Enter quebra linha; cresce até ~6 linhas
    const input = h('textarea', {
      class: 'iba-input iba-reply',
      rows: '1',
      placeholder: `Responder${it && it.by ? ' pra ' + personName(it.by) : app.partnerName ? ' pra ' + app.partnerName : ''} na DM… (Enter envia · Shift+Enter quebra linha)`,
      value: app.viewerDraft || '',
      disabled: busy || !it,
    });
    // devolve true se a altura da caixa mudou
    let lastH = 0;
    // com field-sizing (Chrome 123+) a própria caixa cresce sozinha, sem o vai-e-volta de medir a altura
    // por script (cada medida força o layout da página inteira, que com a conversa toda montada é lento)
    const nativeGrow = !!(window.CSS && CSS.supports && CSS.supports('field-sizing', 'content'));
    if (nativeGrow && window.ResizeObserver) new ResizeObserver(() => input.isConnected && fitToViewport()).observe(input);
    const grow = () => {
      if (nativeGrow) return false;
      input.style.height = 'auto';
      const hgt = Math.min(input.scrollHeight + 2, 132);
      input.style.height = hgt + 'px';
      const changed = hgt !== lastH;
      lastH = hgt;
      return changed;
    };
    let hasText = !!normText(input.value);
    input.addEventListener('input', () => {
      app.viewerDraft = input.value;
      // o resto só é refeito quando algo muda (altura da caixa, ou o texto passa a existir/sumir):
      // refazer o encaixe do painel a cada tecla força um recálculo de layout da página inteira
      const resized = grow();
      const nowText = !!normText(input.value);
      if (nowText !== hasText) {
        hasText = nowText;
        // com texto escrito, o "Feito ▶" vira "Enviar + Feito ▶" (envia a resposta antes de avançar)
        const b = body.querySelector('.iba-done-next');
        if (b) setDoneNextLabel(b, nowText);
      }
      if (resized) fitToViewport();
    });
    setTimeout(grow, 0);
    input.addEventListener('keydown', async (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (!normText(input.value)) return;
        const r = await viewerReply(input.value);
        if (r) app.viewerDraft = '';
        render();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        input.blur();
      }
    });
    app.viewerInput = input;
    body.append(h('div', { class: 'iba-row' }, input));
    body.append(navRow(q, it, busy));
    body.append(
      h(
        'label',
        { class: 'iba-opt' },
        h('input', {
          type: 'checkbox',
          checked: !!app.st.settings.autoAdvance,
          onchange: (e) => {
            app.st.settings.autoAdvance = e.target.checked;
            saveState();
            render();
          },
        }),
        h('span', null, 'Avançar sozinho', h('small', null, 'Depois de reagir ou responder, marca como feito e abre o próximo'))
      )
    );
    return panelShell('iba-panel iba-viewer', head, body, keysFooter(true));
  }

  function signature() {
    const q = queue();
    const cur = currentItem(q);
    return JSON.stringify([
      app.view,
      app.prefs.collapsed,
      app.prefs.open,
      app.prefs.list,
      app.prefs.listPendingOnly,
      app.viewerActive,
      app.viewerItemId,
      app.viewerBusy,
      q.length,
      q.filter(isDone).length,
      cur && cur.id,
      cur && cur.handled,
      cur && cur.att.length,
      cur && cur.react,
      cur && (cur.replies || []).length,
      app.located,
      app.st && app.st.settings,
      app.st && app.st.undo.length,
      app.sorted.length,
      app.partnerName,
      queuePartial(),
      !!app.loading,
      app.awaiting,
      app.resuming,
    ]);
  }

  // Redesenha o painel e anima a mudança de altura (lista, seções, avisos…).
  // soft = true: só redesenha se algo visível mudou (chamado pelo ciclo periódico)
  const reduceMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const panelKind = (el) => (el ? (el.classList.contains('iba-pill') ? 'pill' : el.classList.contains('iba-viewer') ? 'viewer' : 'main') : null);
  function render(soft) {
    const root = ensureRoot();
    const prev = root.querySelector(':scope > .iba-panel, :scope > .iba-pill');
    const prevRect = prev ? prev.getBoundingClientRect() : null;
    const prevH = prevRect ? prevRect.height : 0;
    const prevKind = panelKind(prev);
    // pílula aparecendo: outro redesenho logo em seguida continua o fade de onde estava
    const fade = prevKind === 'pill' && prev.getAnimations().find((a) => a.id === 'iba-fade' && a.playState === 'running');
    const fadeAt = fade ? fade.currentTime || 0 : null;
    // pílula sumindo: a antiga termina o fade mesmo que a nova já tenha sido criada
    const out = prevKind === 'pill' && prev.getAnimations().find((a) => a.id === 'iba-out' && a.playState === 'running');
    const outAt = out ? out.currentTime || 0 : null;
    rendering = true;
    try {
      renderNow(soft);
    } finally {
      rendering = false;
    }
    const panel = root.querySelector(':scope > .iba-panel, :scope > .iba-pill');
    if (!panel || panel === prev || collapseAnimating || reduceMotion() || typeof panel.animate !== 'function') return;
    const kind = panelKind(panel);
    if (kind !== prevKind) {
      // troca de painel (DMs ↔ visualizador…): o antigo esmaece onde estava, o novo aparece esmaecendo
      if (prev && prevRect && prevRect.width > 0) {
        prev.style.cssText += `;position:fixed;left:${prevRect.left}px;top:${prevRect.top}px;width:${prevRect.width}px;height:${prevRect.height}px;margin:0;pointer-events:none;z-index:0`;
        root.appendChild(prev);
        prev
          .animate([{ opacity: 1 }, { opacity: 0, transform: 'scale(.98)' }], { duration: 150, easing: 'ease-in', fill: 'forwards' })
          .finished.catch(() => {})
          .then(() => prev.remove());
      }
      panel.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'ease-out' });
      return;
    }
    if (kind === 'pill') {
      // pílula que muda de lugar (ex.: da conversa pro cabeçalho do player e de volta): fade
      // a antiga já tinha sumido (× do player, ou à espera do cabeçalho dele): a nova só aparece,
      // a não ser que ela também esteja à espera (applyPos a escondeu)
      if (prev && prev.dataset.ibaHidden) {
        if (outAt != null) ghostOut(root, prev, prevRect, outAt);
        if (!panel.dataset.ibaHidden) fadeInPill(panel);
      } else if (prev && panel.dataset.ibaHidden) ghostOut(root, prev, prevRect);
      else if (prev) {
        crossfadePill(root, prev, prevRect, panel);
        if (fadeAt != null && !panel.getAnimations().length) {
          fadeInPill(panel);
          for (const a of panel.getAnimations()) a.currentTime = fadeAt;
        }
      }
      return;
    }
    const newH = panel.getBoundingClientRect().height;
    if (!prevH || Math.abs(newH - prevH) < 3) return;
    panel.style.overflow = 'hidden';
    const anim = panel.animate([{ height: `${prevH}px` }, { height: `${newH}px` }], { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
    anim.finished
      .catch(() => {})
      .then(() => {
        if (panel.isConnected) panel.style.overflow = '';
      });
  }
  function renderNow(soft) {
    const root = ensureRoot();
    // (a assinatura percorre a fila toda: calculada uma vez só por redesenho)
    let sig = null;
    if (soft) {
      // o ciclo periódico só redesenha o painel principal, e só se algo visível mudou
      if (app.view !== 'main' || !app.st) return;
      sig = signature();
      if (sig === app.lastSig) return;
    }
    app.lastSig = app.view === 'main' && app.st ? sig || signature() : '';

    // preserva o foco da caixa de resposta do visualizador entre redesenhos
    const replyFocused = app.viewerInput && document.activeElement === app.viewerInput;
    app.viewerInput = null;
    root.textContent = '';
    app.statusEl = null;
    app.listEl = null;
    applyPos(root);
    if (app.view === 'hidden' || (!app.pathId && app.view !== 'post')) {
      root.style.display = 'none';
      return;
    }
    root.style.display = '';
    if (app.view === 'post') {
      // celular, página de um post da fila: a mesma mini-barra do player
      root.append(playerBar());
      applyPos(root);
      return;
    }

    if (app.view === 'pill') {
      // a animação de destaque só aparece até o primeiro clique (pra quem acabou de instalar)
      const onStart = () => {
        if (!app.prefs.seenStart) {
          app.prefs.seenStart = true;
          savePrefs();
        }
        openSetup();
      };
      const cls = 'iba-pill' + (app.prefs.seenStart ? '' : ' iba-start');
      root.append(h('button', { class: cls, title: 'Organizar os compartilhamentos desta conversa', onclick: onStart }, h('span', { class: 'iba-start-ic' }, '📥'), 'Backlog', h('small', null, 'começar')));
      applyPos(root); // centraliza na barra do topo com a altura real da pílula
      return;
    }
    if (app.view === 'main' && app.viewerActive && app.st) {
      root.append(viewerPanel());
      fitToViewport();
      if (replyFocused && app.viewerInput && !app.viewerInput.disabled) {
        app.viewerInput.focus();
        app.viewerInput.setSelectionRange(app.viewerInput.value.length, app.viewerInput.value.length);
      }
      return;
    }
    // celular, com o player de reels aberto: mini-barra da fila no topo (mesmo com o painel recolhido)
    if (app.view === 'main' && app.phonePlayer && app.st) {
      root.append(playerBar());
      applyPos(root);
      return;
    }
    if (app.view === 'main' && app.prefs.collapsed) {
      const q = queue();
      const done = q.filter(isDone).length;
      const reading = queuePartial() && app.loading;
      // (a pílula só abre o painel, sem mexer na conversa; o botão de retomar fica dentro dele)
      if (app.loading) {
        app.pillPct = h('span', { class: 'iba-pct' }, pctText());
        root.append(h('button', { class: 'iba-pill', title: 'Carregando a conversa. Abrir painel (H)', onclick: toggleCollapse }, miniSpin(), app.pillPct, h('small', null, reading ? 'lendo a fila' : 'retomando'), testBadge()));
        applyPos(root);
        return;
      }
      if (q.length && done === q.length && !queuePartial()) {
        // fila toda lida e toda feita: dá pra ver que não há nada a fazer sem abrir o painel
        root.append(
          h(
            'button',
            { class: 'iba-pill iba-alldone', title: `Tudo em dia: ${done} de ${q.length} feitos. Abrir painel (H)`, onclick: toggleCollapse },
            h('span', null, '📥'),
            h('span', { class: 'iba-alldone-t' }, 'Em dia ✓'),
            testBadge()
          )
        );
        applyPos(root);
        return;
      }
      const unread = waitingResume() && queueUnread(); // sem contagem: seria só das mensagens recentes
      root.append(
        h(
          'button',
          { class: 'iba-pill', title: 'Abrir painel (H)', onclick: toggleCollapse },
          // (cada parte num elemento: textos soltos vizinhos viram um só no flex, e o espaço entre eles some)
          h('span', null, '📥'),
          h('span', null, unread ? 'Backlog' : `${done}/${q.length}`),
          h('small', null, unread ? 'fila não lida' : `${q.length - done} restantes`),
          testBadge()
        )
      );
      applyPos(root);
      return;
    }

    const confirmed = app.st && app.st.startConfirmed;
    const head =
      app.view === 'main'
        ? header(root, { collapse: true })
        : header(root, {
            close: () => {
              if (app.picking) stopPicking();
              app.previewItem = null;
              app.view = confirmed ? 'main' : 'pill';
              render();
              ensureHighlight();
              if (confirmed) jumpTo(currentItem());
            },
          });
    const body = app.view === 'setup' ? setupBody() : app.view === 'preview' && app.previewItem ? previewBody() : mainBody();
    root.append(panelShell('iba-panel', head, body, app.view === 'main' ? keysFooter(false) : null));
    fitToViewport();
    if (app.listEl) settleList(app.st && app.st.currentId);
  }

  // Garante que o painel inteiro caiba na janela: encolhe a lista se preciso e empurra o painel pra dentro da tela.
  function fitToViewport() {
    const root = document.getElementById('iba-root');
    if (!root || root.style.display === 'none' || !root.firstChild) return;
    const margin = 8;
    const list = app.listEl && app.listEl.isConnected ? app.listEl : null;
    if (list) list.style.maxHeight = '';
    applyPos(root);
    // posição salva antes da regra de âncora: aplica a regra uma vez, sem mover o painel
    const p = app.prefs.pos;
    if (!app.viewerActive && !app.prefs.collapsed && p && !p.a && isFinite(p.left) && root.querySelector('.iba-panel')) {
      app.prefs.pos = anchoredPos(root.getBoundingClientRect(), p.left);
      savePrefs();
      applyPos(root);
    }
    // espaço disponível: preso por baixo, o que há acima da base; preso por cima, o que há abaixo do topo
    const px = (v) => (v && v !== 'auto' ? parseFloat(v) : null);
    const anchoredBottom = px(root.style.bottom);
    const anchoredTop = anchoredBottom == null ? px(root.style.top) : null;
    // preso por cima, cresce pra baixo só até o topo da caixa de mensagem
    const limit = bottomLimit();
    const avail =
      anchoredBottom != null
        ? window.innerHeight - anchoredBottom - margin
        : anchoredTop != null
          ? limit - anchoredTop - margin
          : window.innerHeight - margin * 2;
    // altura do conteúdo (o painel tem max-height e rolaria por dentro antes de a lista encolher)
    const panel = root.firstChild;
    const need = panel.scrollHeight + 2;
    if (list && need > avail) {
      const lh = list.getBoundingClientRect().height;
      list.style.maxHeight = Math.max(140, Math.floor(lh - (need - avail))) + 'px';
    }
    const r = root.getBoundingClientRect();
    // preso por cima: não passa do topo da caixa de mensagem; nos outros casos, da janela
    const maxBottom = anchoredTop != null ? limit - margin : window.innerHeight - margin;
    if (r.top < margin || r.bottom > maxBottom) {
      const top = Math.max(margin, Math.min(maxBottom - r.height, r.top));
      root.style.top = top + 'px';
      root.style.bottom = 'auto';
    }
  }
  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      fitToViewport();
      if (app.listEl) settleList(app.st && app.st.currentId);
    }, 120);
  });

  /* =====================================================================
   * INÍCIO
   * ===================================================================== */
  /* =====================================================================
   * PROTEÇÃO CONTRA SAIR DA CONVERSA
   * Numa conversa com backlog configurado, um clique em link que leva pra fora das DMs (barra lateral,
   * perfis, links dentro do visualizador…) pede confirmação: voltar exigiria carregar o histórico de novo.
   * Passam direto: outras conversas/caixa de entrada, o visualizador de post/reel, nova aba, links externos.
   * ===================================================================== */
  // (só com item pendente: com o backlog em dia, não há o que perder ao sair)
  // (nem antes de retomar: o histórico ainda não foi carregado)
  const guardActive = () => !!(app.pathId && app.st && app.st.startConfirmed && !app.awaiting && queue().some((x) => !isDone(x)));
  function leavesDirect(url) {
    let u;
    try {
      u = new URL(url, location.href);
    } catch (e) {
      return false;
    }
    if (u.origin !== location.origin) return false; // externos: o Instagram abre em outra aba
    return !(u.pathname.startsWith('/direct/') || SEL.viewerPath.test(u.pathname));
  }
  let leaveConfirmed = null; // link (ou conversa da lista) liberado pelo usuário no diálogo
  // Nome da conversa aberta (o título no topo dela).
  function openThreadTitle() {
    for (const a of document.querySelectorAll('a[aria-label^="Abrir a página de perfil de"], a[aria-label^="Open the profile page of"]')) {
      const hd = a.querySelector('h1, h2, h3, [role="heading"]');
      if (hd && !inSnap(hd)) return normText(hd.textContent);
    }
    return app.isGroup && app.pathId ? normText(app.partnerName) : ''; // em grupo, o topo não tem o link do perfil
  }
  // Outra conversa na lista da esquerda (lá elas são botões, não links). Devolve {el, name} ou null.
  function otherThreadRow(target) {
    const nav = target && target.closest && target.closest('[role="navigation"], nav');
    if (!nav || !/tópicos|thread/i.test(nav.getAttribute('aria-label') || '')) return null;
    const btn = target.closest('[role="button"], button');
    // fora: notas e o seletor de conta do topo da lista
    if (!btn || !nav.contains(btn) || btn.closest('[role="list"], [role="listitem"], ul, li') || btn.querySelector('h1, h2, h3, [role="heading"]')) return null;
    const r = btn.getBoundingClientRect();
    if (r.height < 50 || r.width < 200) return null;
    const name = normText((btn.innerText || '').split('\n')[0]);
    if (!name || name === openThreadTitle()) return null; // a própria conversa aberta passa direto
    return { el: btn, name };
  }
  window.addEventListener(
    'click',
    (e) => {
      if (!guardActive() || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const row = otherThreadRow(e.target);
      if (row) {
        if (leaveConfirmed === row.el) {
          leaveConfirmed = null;
          return; // segue pra outra conversa
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        confirmLeave(row.el, row.name);
        return;
      }
      const a = e.target && e.target.closest && e.target.closest('a[href]');
      if (!a || a.closest('#iba-root, #iba-confirm') || inSnap(a) || a.target === '_blank') return;
      const href = a.getAttribute('href') || '';
      if (!href || href.startsWith('#') || /^javascript:/i.test(href) || !leavesDirect(a.href)) return;
      if (leaveConfirmed === a) {
        leaveConfirmed = null;
        return; // segue o link
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      // celular: a seta "Voltar" do topo da conversa fica dentro do link do perfil, mas volta de tela
      const back = e.target.closest('[role="button"], button');
      if (back && a.contains(back) && back.querySelector('svg[aria-label="Voltar"], svg[aria-label="Back"]')) {
        confirmLeave(null, '', () => {
          leaveConfirmed = a;
          backAllowed = true; // se a seta usar o histórico, não pergunta de novo
          setTimeout(() => (backAllowed = false), 1200);
          back.click();
        });
        return;
      }
      confirmLeave(a);
    },
    true
  );
  // Diálogo próprio (o confirm() do navegador trava a página). "Ficar" é o padrão: Enter, Esc ou clique fora.
  // threadName: em vez de um link, o clique foi noutra conversa da lista (a = o botão dela).
  // onLeave: em vez de um clique, foi o "voltar" do celular (a = null); é o que faz a saída.
  let closeConfirm = null; // fecha o diálogo aberto (= ficar)
  function confirmLeave(a, threadName, onLeave) {
    if (closeConfirm) closeConfirm();
    document.getElementById('iba-confirm')?.remove();
    const path = threadName || !a ? '' : new URL(a.href).pathname;
    const where = path === '/' ? 'a página inicial' : `${path.replace(/\/$/, '')}`;
    const close = () => {
      closeConfirm = null;
      ov.remove();
      window.removeEventListener('keydown', onKey, true);
    };
    const stay = h('button', { class: 'iba-btn primary', onclick: close }, 'Ficar na conversa');
    const leave = h(
      'button',
      {
        class: 'iba-btn sm',
        onclick: () => {
          close();
          if (onLeave) return onLeave();
          leaveConfirmed = a;
          a.click();
        },
      },
      'Sair mesmo assim'
    );
    const ov = h(
      'div',
      { id: 'iba-confirm', onclick: (e) => e.target === ov && close() },
      h(
        'div',
        { class: 'iba-confirm-box', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Sair da conversa?' },
        h('div', { class: 'iba-h' }, 'Sair da conversa?'),
        onLeave
          ? h('p', { class: 'iba-p' }, 'O histórico será descarregado. Ao voltar, precisará ser carregado de novo.')
          : threadName
          ? h('p', { class: 'iba-p' }, 'Você vai abrir a conversa com ', h('b', null, threadName), '. O histórico da conversa atual será descarregado. Ao voltar, precisará ser carregado de novo.')
          : h('p', { class: 'iba-p' }, 'Esse link leva pra ', h('b', null, where), '. O histórico desta conversa será descarregado. Ao voltar, precisará ser carregado de novo.'),
        h('div', { class: 'iba-row' }, leave, stay)
      )
    );
    const onKey = (e) => {
      if (e.key === 'Escape' || e.key === 'Enter') {
        e.preventDefault();
        e.stopImmediatePropagation();
        close();
      }
    };
    window.addEventListener('keydown', onKey, true);
    for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup']) ov.addEventListener(type, (e) => e.stopPropagation());
    document.body.appendChild(ov);
    closeConfirm = close;
    stay.focus();
  }

  // Reage na hora a mudanças de URL do Instagram (abrir/fechar visualizador, trocar de conversa),
  // em vez de esperar o ciclo de 1 s: roda o ciclo a cada 50 ms por ~3 s.
  function fastTicks() {
    clearTimeout(app.fastTimer);
    let n = 0;
    const run = () => {
      tick();
      if (++n < 60) app.fastTimer = setTimeout(run, 50);
    };
    run();
  }
  function onUrlChange() {
    if (app.pathId && SEL.viewerPath.test(location.pathname)) app.viewerPendingUntil = Date.now() + 3000;
    else app.viewerPendingUntil = 0;
    fastTicks();
  }
  // O Instagram fecha o post/reel aberto com history.back(). Se o fechamento for acionado duas vezes
  // antes de o modal sumir (comum em conversas longas, onde ele demora a desmontar), o segundo "voltar"
  // tira da conversa e cai na página anterior (caixa de entrada, outra conversa…). Três proteções:
  // barra o "voltar" repetido, barra o "voltar" logo depois de fechar o visualizador e, se mesmo assim a
  // página sair da conversa nesse instante (por outro caminho), avança de volta na hora.
  let leftViewerAt = 0; // quando a URL saiu de um post/reel e voltou pra conversa da fila
  let backPendingAt = 0; // um "voltar" pedido e ainda não concluído (o popstate dele não chegou)
  let lastPath = location.pathname;
  const threadPathOf = () => (app.pathId ? `/direct/t/${app.pathId}` : null);
  function notePath() {
    const p = location.pathname;
    const t = threadPathOf();
    if (t && SEL.viewerPath.test(lastPath) && p.startsWith(t)) leftViewerAt = Date.now();
    lastPath = p;
  }
  const blockBack = () => {
    const t = threadPathOf();
    if (!t) return false;
    // dois cliques em "fechar" seguidos pedem dois "voltar" antes de o primeiro mudar a URL
    if (SEL.viewerPath.test(location.pathname) && Date.now() - backPendingAt < 1500) return true;
    // já de volta na conversa: o modal ainda na tela, ou acabou de fechar
    return location.pathname.startsWith(t) && (!!viewerDialog() || Date.now() - leftViewerAt < 4000);
  };
  /* ---------- "voltar" do celular (botão ou gesto do Android) ----------
   * O navegador não deixa impedir o "voltar": a URL já mudou quando o popstate chega. Então o evento é
   * escondido do Instagram (que segue mostrando a conversa), a página avança de volta pra URL dela e o
   * script pergunta. Com o player de reels aberto (ele não muda a URL), o "voltar" só fecha o player. */
  const nativePush = history.pushState;
  const nativeGo = history.go;
  let backReturning = 0; // avançando de volta pra conversa: o popstate disso também é escondido
  let backAllowed = false; // saída confirmada: o próximo popstate segue pro Instagram
  let enteredByApp = false; // a conversa foi aberta por dentro do Instagram (há uma tela dele pra voltar)
  let backStep = null; // conversa em que foi criado o passo extra no histórico
  const onThread = () => !!threadPathOf() && location.pathname.startsWith(threadPathOf());
  // Conversa aberta direto pelo endereço (página recarregada, aba restaurada): o "voltar" trocaria de
  // página sem popstate nenhum. Um passo extra no histórico, criado no primeiro toque (sem um toque o
  // navegador pula o passo), faz o "voltar" passar por aqui.
  window.addEventListener(
    'click',
    () => {
      if (enteredByApp || backStep || !isPhone() || !onThread() || !guardActive()) return;
      backStep = app.pathId;
      nativePush.call(history, Object.assign({}, history.state, { ibaStep: true }), '', location.href);
    },
    true
  );
  function leaveByBack() {
    backAllowed = true;
    const step = backStep === app.pathId;
    backStep = null;
    nativeGo.call(history, step ? -2 : -1);
    // sem nada antes da conversa no histórico: vai pra caixa de entrada
    setTimeout(() => {
      if (backAllowed && onThread()) location.assign('/direct/inbox/');
      backAllowed = false;
    }, 1200);
  }
  function onPhoneBack() {
    if (app.playerBusy) return; // trocando de item, por baixo do véu
    const sheet = phonePlayerOpen() && playerSheet();
    if (sheet) return void tapEl(sheet); // tocar no fundo fecha a folha
    if (phonePlayerOpen()) {
      startPillClose();
      watchPlayer();
      return void closePhonePlayer();
    }
    if (closeConfirm) return closeConfirm(); // "voltar" com a pergunta aberta = ficar
    if (!document.getElementById('iba-confirm')) confirmLeave(null, '', leaveByBack);
  }
  window.addEventListener(
    'popstate',
    (e) => {
      if (backReturning && onThread()) {
        clearTimeout(backReturning);
        backReturning = 0;
        e.stopImmediatePropagation();
        return;
      }
      if (backAllowed) {
        backAllowed = false;
        return;
      }
      const t = threadPathOf();
      if (!t || !isPhone() || !lastPath.startsWith(t) || !guardActive()) return;
      const left = !onThread() && !SEL.viewerPath.test(location.pathname);
      const fromStep = onThread() && backStep === app.pathId && !(history.state && history.state.ibaStep);
      if (!left && !fromStep) return;
      e.stopImmediatePropagation();
      backPendingAt = 0;
      backReturning = setTimeout(() => {
        backReturning = 0;
        // não deu pra avançar de volta: deixa o Instagram seguir pra URL atual
        if (!onThread()) window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
      }, 1200);
      nativeGo.call(history, 1);
      onPhoneBack();
    },
    true
  );
  /* ---------- "voltar" que cai na página de um post (computador) ----------
   * Ao fechar um post, o modal some antes de o "voltar" dele terminar. Se outro post abre nesse intervalo,
   * o histórico fica conversa → A → B, o "voltar" cai em A e o Instagram troca a conversa pela página de A.
   * O script espera a URL sair do post (closeViewer); aqui, o clique do usuário numa mídia da conversa
   * nesse intervalo fica guardado e é refeito quando o "voltar" termina. */
  let heldClick = null;
  window.addEventListener(
    'click',
    (e) => {
      if (isPhone() || !app.pathId || !backPendingAt || Date.now() - backPendingAt > 8000 || !SEL.viewerPath.test(location.pathname)) return;
      if (!e.target || !e.target.closest || !e.target.closest(SEL.message)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      heldClick = e.target;
    },
    true
  );
  window.addEventListener('popstate', () => {
    const el = heldClick;
    heldClick = null;
    if (el) setTimeout(() => el.isConnected && onThread() && el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })), 80);
  });
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method];
    history[method] = function (...args) {
      const before = location.pathname;
      const result = original.apply(this, args);
      if (method === 'pushState' && location.pathname !== before && location.pathname.startsWith('/direct/t/')) enteredByApp = true;
      notePath();
      setTimeout(onUrlChange, 0);
      return result;
    };
  }
  {
    const originalBack = history.back;
    history.back = function (...args) {
      if (blockBack()) {
        log('"Voltar" repetido ao fechar o visualizador ignorado (sairia da conversa)', new Error().stack);
        return undefined;
      }
      backPendingAt = Date.now();
      return originalBack.apply(this, args);
    };
    const originalGo = history.go;
    history.go = function (delta, ...rest) {
      if (delta < 0 && blockBack()) {
        log('"Voltar" (go) repetido ao fechar o visualizador ignorado', new Error().stack);
        return undefined;
      }
      if (delta < 0) backPendingAt = Date.now();
      return originalGo.call(this, delta, ...rest);
    };
  }
  window.addEventListener('popstate', () => {
    backPendingAt = 0;
    const from = lastPath;
    const t = threadPathOf();
    notePath();
    // rede de segurança: saiu da conversa da fila logo depois de fechar um post, sem ser pra outro post
    if (t && from.startsWith(t) && !location.pathname.startsWith(t) && !SEL.viewerPath.test(location.pathname) && Date.now() - leftViewerAt < 4000) {
      log('Saída da conversa logo depois de fechar o visualizador; voltando pra ela');
      leftViewerAt = 0;
      history.forward();
      return;
    }
    setTimeout(onUrlChange, 0);
  });

  setInterval(tick, CONFIG.TICK_MS);
  tick();
  log(`v${SCRIPT_VERSION} carregado. Abra uma conversa em instagram.com/direct.`);
})();
