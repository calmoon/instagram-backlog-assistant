// ==UserScript==
// @name         Instagram DM Backlog Assistant
// @namespace    ig-backlog-assistant
// @version      1.1.0
// @description  Fila dos compartilhamentos recebidos numa DM, do mais antigo pro mais novo, com pulo instantâneo, destaque e progresso salvo. Só lê e rola a página: nunca envia, reage ou clica em nada do Instagram.
// @homepageURL  https://github.com/calmoon/instagram-backlog-assistant
// @supportURL   https://github.com/calmoon/instagram-backlog-assistant/issues
// @updateURL    https://raw.githubusercontent.com/calmoon/instagram-backlog-assistant/main/instagram-backlog-assistant.user.js
// @downloadURL  https://raw.githubusercontent.com/calmoon/instagram-backlog-assistant/main/instagram-backlog-assistant.user.js
// @match        https://www.instagram.com/*
// @grant        none
// @inject-into  page
// @sandbox      raw
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';
  if (window.__IBA_LOADED__) return;
  window.__IBA_LOADED__ = true;

  /* =====================================================================
   * CONFIGURAÇÃO
   * ===================================================================== */
  const CONFIG = {
    DEFAULT_START_DATE: '', // data sugerida no primeiro uso (AAAA-MM-DD); vazio = 30 dias atrás
    GROUP_WINDOW_MS: 5 * 60 * 1000, // texto/áudio dela até 5 min depois de um item entra junto com ele
    HISTORY_STEP_MS: 700, // intervalo entre "rolar pro topo" ao carregar histórico
    HISTORY_STALL_TRIES: 14, // tentativas sem carregar nada antes de desistir (~10 s)
    TICK_MS: 1000, // varredura periódica (novas mensagens, troca de conversa)
    STORAGE_PREFIX: 'igBacklog:v1:',
    UNDO_LIMIT: 300,
  };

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
  };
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
    indisponivel: { label: 'Indisponível', plural: 'Indisponíveis', icon: '⚠️', def: true },
    texto: { label: 'Texto', plural: 'Textos', icon: '💬', def: false, attach: true },
    audio: { label: 'Áudio', plural: 'Áudios', icon: '🎤', def: false, attach: true },
  };

  /* =====================================================================
   * UTILITÁRIOS
   * ===================================================================== */
  const log = (...a) => console.log('%c[Backlog]', 'color:#0095f6;font-weight:bold', ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fmtFull = new Intl.DateTimeFormat('pt-BR', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const fmtDay = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const fmtShort = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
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
        const v = localStorage.getItem(CONFIG.STORAGE_PREFIX + key);
        return v == null ? fallback : JSON.parse(v);
      } catch (e) {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(CONFIG.STORAGE_PREFIX + key, JSON.stringify(value));
      } catch (e) {
        log('Falha ao salvar', key, e);
        setStatus('⚠️ Não consegui salvar o progresso (armazenamento cheio?)');
      }
    },
    del(key) {
      localStorage.removeItem(CONFIG.STORAGE_PREFIX + key);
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
  const visibleMessages = (root = document) => [...root.querySelectorAll(SEL.message)].filter(isShown);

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
    if (!me && app.pathId) {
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
    return { src, nodes, index, hasMore, me, oldestTs: nodes.length ? +nodes[0].timestamp_ms : Infinity };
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
        const seg = u.pathname.split('/').filter(Boolean)[0] || '';
        if (seg === 'reel' || seg === 'reels') return { kind: 'reel', author };
        if (seg === 'p' || seg === 'tv') return { kind: 'post', author };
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
        if (sender === me || sender.endsWith(':' + me)) return r.reaction || '❤';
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
      att: [],
      mids: [id],
      handled: '',
    };
  }

  // Monta os itens (compartilhamentos dela + o que vier grudado) a partir das mensagens carregadas.
  function buildItems(t) {
    const { src, nodes, me } = t;
    const items = [];
    const byMsg = new Map();
    const replied = new Set();
    for (const m of nodes) if (me && String(m.sender_fbid) === me && m.replied_to_message_id) replied.add(m.replied_to_message_id);

    let open = null;
    for (const m of nodes) {
      const id = msgIdOf(m);
      const ts = +m.timestamp_ms;
      if (!id || !ts) continue;
      const cl = classify(src, m);
      if (cl.kind === 'system') continue;
      if (me && String(m.sender_fbid) === me) {
        open = null; // resposta minha no meio fecha o grupo
        continue;
      }
      let item;
      if (!TYPES[cl.kind].attach) {
        item = newItem(id, ts, cl);
        items.push(item);
        open = item;
      } else {
        let target = null;
        const rt = m.replied_to_message_id && byMsg.get(m.replied_to_message_id);
        if (rt) {
          if (!TYPES[rt.type].attach) target = rt; // resposta dela a um compartilhamento dela
        } else if (!m.replied_to_message_id && open && ts - open.lastTs <= CONFIG.GROUP_WINDOW_MS) target = open;
        if (target) {
          target.att.push([cl.kind, String(cl.text || '').slice(0, 200)]);
          target.mids.push(id);
          if (target === open) open.lastTs = ts;
          item = target;
        } else {
          item = newItem(id, ts, cl);
          items.push(item);
          open = item;
        }
      }
      byMsg.set(id, item);
      const r = me ? myReaction(src, m, me) : '';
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
    partnerName: '',
    view: 'hidden', // hidden | pill | setup | preview | main
    previewItem: null,
    previewNote: '',
    picking: false,
    loading: null,
    cancelLoad: false,
    located: null,
    jumpToken: 0,
    userScrolledAt: 0,
    sc: null,
    prefs: storage.get('prefs', { pos: null, collapsed: false, open: { filters: false, options: false } }),
    statusEl: null,
    statusText: '',
    statusPct: null,
    statusTimer: 0,
    lastSig: '',
  };
  window.__IBA = app; // para depuração no console

  const saveState = () => app.pathId && app.st && storage.set('state:' + app.pathId, app.st);
  let saveItemsTimer = 0;
  const saveItems = () => {
    clearTimeout(saveItemsTimer);
    saveItemsTimer = setTimeout(() => app.pathId && storage.set('items:' + app.pathId, app.sorted), 400);
  };
  const savePrefs = () => storage.set('prefs', app.prefs);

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
    return true;
  }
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
    if (app.sc && app.sc.isConnected) return app.sc;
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

  // Rola pro topo até carregar mensagens anteriores a `untilTs` (ou até `stopWhen()` ser verdadeiro).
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
        const sc = scroller();
        if (!sc) break;
        if (stall && stall % 4 === 0) {
          // cutucão: desce um pouco e volta, pra disparar o carregamento
          sc.scrollTop = isReversed(sc) ? -(sc.scrollHeight - sc.clientHeight - 400) : 400;
          await sleep(150);
        }
        scrollToOldest(sc);
        const span = Math.max(1, Date.now() - untilTs);
        const pct = isFinite(t.oldestTs) ? Math.min(0.99, (Date.now() - t.oldestTs) / span) : 0;
        setStatus(`${label}… ${isFinite(t.oldestTs) ? fmtDay.format(t.oldestTs) : ''} · ${t.nodes.length} mensagens`, stopWhen ? null : pct);
        await sleep(CONFIG.HISTORY_STEP_MS);
      }
    })();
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
      const s = sc.getBoundingClientRect();
      const tooTall = r.height > s.height - 40;
      const drift = tooTall ? r.top - (s.top + 20) : r.top + r.height / 2 - (s.top + s.height / 2);
      if (Math.abs(drift) > 24) {
        stable = 0;
        e.scrollIntoView({ block: tooTall ? 'start' : 'center', behavior: 'instant' });
      } else stable++;
    }
  }
  // rolagem feita pelo usuário cancela o "segurar posição"
  for (const type of ['wheel', 'touchmove']) window.addEventListener(type, () => (app.userScrolledAt = Date.now()), { passive: true, capture: true });

  // Pulo instantâneo até um item (carrega histórico se precisar).
  async function jumpTo(item, flash = true) {
    if (!item) return false;
    const token = ++app.jumpToken;
    let t = readThread();
    if (!t) return false;
    let idx = t.index.get(item.id);
    if (idx == null && t.hasMore && item.ts < t.oldestTs + 1000) {
      await loadHistory(item.ts - 1, 'Carregando até o item');
      if (token !== app.jumpToken) return false;
      t = readThread();
      idx = t && t.index.get(item.id);
    }
    if (idx == null) {
      app.located = false;
      render();
      return false;
    }
    for (let attempt = 0; attempt < 12; attempt++) {
      if (token !== app.jumpToken) return false;
      const sc = scroller();
      if (!sc) {
        await sleep(200);
        continue;
      }
      const el = findRendered(sc, item.id);
      if (el) {
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        ensureHighlight();
        await holdPosition(sc, item, t, idx, token);
        if (token !== app.jumpToken) return false;
        const el2 = findRendered(sc, item.id) || el;
        ensureHighlight();
        if (flash) {
          el2.setAttribute('data-iba-flash', '');
          setTimeout(() => el2.removeAttribute('data-iba-flash'), 1300);
        }
        app.located = true;
        render();
        return true;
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
    app.located = false;
    render();
    return false;
  }

  /* =====================================================================
   * DESTAQUE DAS MENSAGENS
   * ===================================================================== */
  function ensureHighlight() {
    const sc = scroller();
    if (!sc) return;
    const want = new Map();
    if (app.view === 'preview' && app.previewItem) {
      app.previewItem.mids.forEach((m) => want.set(m, 'start'));
    } else if (app.view === 'main' && app.st && app.st.startConfirmed) {
      const cur = currentItem();
      if (cur) cur.mids.forEach((m, i) => want.set(m, i === 0 ? 'current' : 'attached'));
    }
    for (const a of sc.querySelectorAll(SEL.message)) {
      const k = want.size ? want.get(msgIdOfEl(a)) : undefined;
      if (k) {
        if (a.getAttribute('data-iba-hl') !== k) a.setAttribute('data-iba-hl', k);
      } else if (a.hasAttribute('data-iba-hl')) a.removeAttribute('data-iba-hl');
    }
  }
  let hlScheduled = false;
  const scheduleHighlight = () => {
    if (hlScheduled) return;
    hlScheduled = true;
    setTimeout(() => {
      hlScheduled = false;
      ensureHighlight();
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
  function actDone() {
    const q = queue();
    const cur = currentItem(q);
    if (!cur) return;
    if (!isDone(cur)) {
      pushUndo(cur.id);
      app.st.manual[cur.id] = 'd';
    }
    const i = q.indexOf(cur);
    const nx = nextPendingAfter(q, i);
    if (nx) app.st.currentId = nx.id;
    else {
      const first = q.find((x) => !isDone(x));
      if (first) {
        app.st.currentId = first.id;
        setStatus('Fim da fila. Voltando aos itens que você pulou.', null, 4000);
      } else setStatus('🎉 Tudo em dia!', null, 4000);
    }
    go();
  }
  function actNext() {
    const q = queue();
    const cur = currentItem(q);
    if (!cur) return;
    const nx = nextPendingAfter(q, q.indexOf(cur));
    if (!nx) {
      setStatus('Não há pendentes depois deste.', null, 3000);
      return;
    }
    app.st.currentId = nx.id;
    go();
  }
  function actPrev() {
    const q = queue();
    const cur = currentItem(q);
    const i = q.indexOf(cur);
    if (i <= 0) {
      setStatus('Este é o primeiro item da fila.', null, 3000);
      return;
    }
    app.st.currentId = q[i - 1].id;
    go();
  }
  function actUndo() {
    const u = app.st.undo.pop();
    if (!u) {
      setStatus('Nada para desfazer.', null, 2500);
      return;
    }
    if (u.prev == null) delete app.st.manual[u.id];
    else app.st.manual[u.id] = u.prev;
    app.st.currentId = u.id;
    const it = app.items.get(u.id);
    if (it && !eligible(it)) setStatus('O item desfeito está oculto pelos filtros.', null, 4000);
    go();
  }
  function actToggle() {
    const cur = currentItem();
    if (!cur) return;
    pushUndo(cur.id);
    app.st.manual[cur.id] = isDone(cur) ? 'p' : 'd';
    saveState();
    render();
  }
  function actCenter() {
    jumpTo(currentItem());
  }
  function actFirstPending() {
    const q = queue();
    const first = q.find((x) => !isDone(x));
    if (first) {
      app.st.currentId = first.id;
      go();
    }
  }

  /* ---------- definição do início ---------- */
  function openSetup() {
    if (!app.st) app.st = normalizeState(storage.get('state:' + app.pathId, null));
    app.view = 'setup';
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
      setStatus('Nenhum item dela a partir dessa data.', null, 4000);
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
      setStatus('Não achei nenhuma reação ou resposta sua. Use a data ou o clique.', null, 5000);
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
      setStatus('Não há itens dela a partir dessa mensagem.', null, 4000);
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
      setStatus('Não consegui copiar o backup.', null, 3500);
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
    storage.del('state:' + app.pathId);
    app.st = normalizeState(null);
    app.view = 'setup';
    setStatus('Progresso zerado.', null, 3000);
    render();
  }

  /* =====================================================================
   * CICLO DE VIDA
   * ===================================================================== */
  function refreshFrom(t) {
    if (!t || !t.nodes.length) return false;
    const changed = mergeIndex(buildItems(t), t);
    if (changed) saveItems();
    return changed;
  }

  function initThread(pathId, threadFbid) {
    app.pathId = pathId;
    app.threadFbid = threadFbid;
    app.partnerName = '';
    app.sc = null;
    app.located = null;
    app.previewItem = null;
    app.items = new Map();
    for (const it of storage.get('items:' + pathId, [])) app.items.set(it.id, it);
    app.sorted = [...app.items.values()].sort((a, b) => a.ts - b.ts);
    app.msgToItem = new Map();
    for (const it of app.sorted) for (const m of it.mids) app.msgToItem.set(m, it);
    const saved = storage.get('state:' + pathId, null);
    app.st = saved ? normalizeState(saved) : null;
    app.view = app.st && app.st.startConfirmed ? 'main' : 'pill';
    refreshFrom(readThread());
    log('Conversa', pathId, '→ thread', threadFbid, '·', app.sorted.length, 'itens indexados');
    render();
    if (app.view === 'main') resume();
  }

  // Ao abrir a conversa: carrega o histórico até o item atual e pula pra ele.
  async function resume() {
    if (!app.st || !app.st.startConfirmed) return;
    const q = queue();
    const cur = currentItem(q);
    let target = cur ? cur.ts : app.st.startTs;
    if (!app.sorted.length) target = app.st.startTs;
    const t = readThread();
    if (t && t.hasMore && t.oldestTs > target) await loadHistory(target - 1, 'Retomando de onde você parou');
    render();
    const c2 = currentItem();
    if (c2) jumpTo(c2);
  }

  let tickBusy = false;
  async function tick() {
    if (tickBusy) return;
    tickBusy = true;
    try {
      const m = location.pathname.match(SEL.threadPath);
      const pathId = m ? m[1] : null;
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
      ensureHighlight();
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
    const t = e.target;
    if (t && t.closest && t.closest(SEL.typing)) return;
    const k = e.key.toLowerCase();
    const map = { f: actDone, n: actNext, p: actPrev, u: actUndo, c: actCenter, h: toggleCollapse };
    if (map[k]) {
      e.preventDefault();
      e.stopPropagation();
      if (app.prefs.collapsed && k !== 'h') return;
      map[k]();
    }
  });

  /* =====================================================================
   * INTERFACE
   * ===================================================================== */
  const CSS = `
#iba-root{position:fixed;z-index:2147483000;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#f5f5f5;user-select:none;-webkit-font-smoothing:antialiased}
#iba-root *{box-sizing:border-box}
#iba-root button{font:inherit}
.iba-panel{width:330px;background:#1c1c1e;border:1px solid #3a3a3c;border-radius:16px;box-shadow:0 12px 36px rgba(0,0,0,.5);overflow:hidden}
.iba-head{display:flex;align-items:center;gap:6px;padding:9px 8px 9px 14px;cursor:grab;background:#242426;border-bottom:1px solid #313134}
.iba-head:active{cursor:grabbing}
.iba-title{font-weight:700;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.iba-title small{font-weight:500;color:#a8a8a8}
.iba-ib{background:none;border:0;color:#a8a8a8;cursor:pointer;font-size:15px;line-height:1;padding:5px 7px;border-radius:7px}
.iba-ib:hover{background:#38383b;color:#fff}
.iba-body{padding:12px 14px 6px}
.iba-prog{display:flex;justify-content:space-between;align-items:baseline;font-size:12px;color:#a8a8a8;margin-bottom:6px}
.iba-prog b{color:#f5f5f5;font-size:15px}
.iba-bar{height:6px;background:#333336;border-radius:3px;overflow:hidden;margin-bottom:12px}
.iba-bar>i{display:block;height:100%;background:linear-gradient(90deg,#0095f6,#58c322);border-radius:3px}
.iba-card{background:#2a2a2d;border-radius:12px;padding:10px 12px;margin-bottom:10px;border:1px solid #2a2a2d}
.iba-card.done{border-color:#2d6a1c}
.iba-card.start{border-color:#58c322}
.iba-type{font-weight:700;font-size:15px;display:flex;gap:6px;align-items:baseline;flex-wrap:wrap}
.iba-author{font-weight:500;color:#c7c7c7;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:200px}
.iba-meta{color:#a8a8a8;font-size:12px;margin-top:2px}
.iba-att{margin-top:6px;font-size:12.5px;color:#dcdcdc;user-select:text;word-break:break-word}
.iba-badges{margin-top:8px;display:flex;flex-wrap:wrap;gap:4px}
.iba-badge{display:inline-block;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600}
.b-done{background:#1d3a13;color:#7ee05a}
.b-pend{background:#3a3a3d;color:#ddd}
.b-unav{background:#46370d;color:#ffcf4a}
.b-hand{background:#10304a;color:#6cc0ff}
.b-note{background:#3a2a4a;color:#d6b0ff}
.iba-row{display:flex;gap:6px;margin-bottom:6px}
.iba-btn{flex:1;background:#36363a;border:0;color:#f5f5f5;padding:9px 6px;border-radius:9px;cursor:pointer;font-weight:600;white-space:nowrap}
.iba-btn:hover:not(:disabled){background:#46464a}
.iba-btn:disabled{opacity:.35;cursor:default}
.iba-btn.primary{background:#0095f6;flex:1.5}
.iba-btn.primary:hover{background:#1aa1ff}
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
.iba-status{font-size:12px;color:#bdbdbd;padding:0 14px 8px;min-height:6px}
.iba-status .sb{height:3px;background:#333;border-radius:2px;margin-top:5px;overflow:hidden}
.iba-status .sb i{display:block;height:100%;background:#0095f6}
.iba-status a{color:#4cb5f9;cursor:pointer;margin-left:6px}
.iba-keys{font-size:11px;color:#8a8a8a;padding:8px 14px 10px;border-top:1px solid #2a2a2d;line-height:1.8}
.iba-keys kbd{background:#333336;border-radius:4px;padding:1px 5px;color:#ddd;font-family:inherit;font-size:10.5px}
.iba-pill{background:#1c1c1e;border:1px solid #3a3a3c;border-radius:22px;padding:9px 15px;cursor:pointer;font-weight:700;box-shadow:0 6px 20px rgba(0,0,0,.45);display:flex;gap:8px;align-items:center;color:#f5f5f5}
.iba-pill:hover{background:#28282b}
.iba-pill small{color:#a8a8a8;font-weight:500}
.iba-input{background:#2a2a2d;border:1px solid #48484b;color:#fff;border-radius:9px;padding:7px 8px;flex:1;color-scheme:dark;font:inherit}
.iba-h{font-weight:700;font-size:14px;margin-bottom:4px}
.iba-p{font-size:12px;color:#a8a8a8;margin:0 0 10px}
.iba-or{font-size:11px;color:#777;text-align:center;margin:8px 0}
.iba-empty{text-align:center;padding:14px 6px;color:#ccc}
.iba-empty b{display:block;font-size:22px;margin-bottom:4px}
.iba-warn{font-size:12px;color:#ffcf4a;margin:-4px 0 8px}
.iba-warn a{color:#4cb5f9;cursor:pointer}
[data-iba-hl="current"]{outline:3px solid #ffd60a!important;outline-offset:2px;border-radius:16px}
[data-iba-hl="attached"]{outline:2px dashed rgba(255,214,10,.7)!important;outline-offset:2px;border-radius:16px}
[data-iba-hl="start"]{outline:3px solid #58c322!important;outline-offset:2px;border-radius:16px}
[data-iba-flash]{animation:iba-flash 1.2s ease-out}
@keyframes iba-flash{0%{box-shadow:0 0 0 0 rgba(255,214,10,.85)}100%{box-shadow:0 0 0 22px rgba(255,214,10,0)}}
body.iba-picking ${SEL.message}{cursor:crosshair!important}
body.iba-picking ${SEL.message}:hover{outline:3px solid #58c322!important;outline-offset:2px;border-radius:16px}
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
      document.body.appendChild(root);
    }
    return root;
  }

  function applyPos(root) {
    const p = app.prefs.pos;
    if (p && isFinite(p.left) && isFinite(p.top)) {
      root.style.left = Math.max(0, Math.min(window.innerWidth - 60, p.left)) + 'px';
      root.style.top = Math.max(0, Math.min(window.innerHeight - 40, p.top)) + 'px';
      root.style.right = root.style.bottom = 'auto';
    } else {
      root.style.left = root.style.top = 'auto';
      root.style.right = '24px';
      root.style.bottom = '96px';
    }
  }
  function makeDraggable(handle, root) {
    handle.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      e.preventDefault();
      const r = root.getBoundingClientRect();
      const dx = e.clientX - r.left;
      const dy = e.clientY - r.top;
      let moved = false;
      const move = (ev) => {
        moved = true;
        app.prefs.pos = { left: ev.clientX - dx, top: ev.clientY - dy };
        applyPos(root);
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        if (moved) savePrefs();
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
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
  function paintStatus() {
    const el = app.statusEl;
    if (!el || !el.isConnected) return;
    el.textContent = '';
    if (!app.statusText) return;
    el.append(app.statusText);
    if (app.loading) el.append(h('a', { onclick: () => (app.cancelLoad = true) }, 'cancelar'));
    if (app.statusPct != null) el.append(h('div', { class: 'sb' }, h('i', { style: `width:${Math.round(app.statusPct * 100)}%` })));
  }

  function toggleCollapse() {
    app.prefs.collapsed = !app.prefs.collapsed;
    savePrefs();
    render();
    if (!app.prefs.collapsed) ensureHighlight();
  }

  function itemTitle(it) {
    const T = TYPES[it.type];
    const who = it.author ? (it.type === 'link' ? it.author : '@' + it.author.replace(/^@/, '')) : '';
    return h('div', { class: 'iba-type' }, `${T.icon} ${T.label}`, who ? h('span', { class: 'iba-author', title: who }, who) : '');
  }
  function itemCard(it, q, extraClass) {
    const done = isDone(it);
    const pos = q ? q.indexOf(it) : -1;
    const card = h('div', { class: 'iba-card' + (done && !extraClass ? ' done' : '') + (extraClass ? ' ' + extraClass : '') });
    card.append(itemTitle(it));
    card.append(h('div', { class: 'iba-meta' }, cap(fmtFull.format(it.ts)), pos >= 0 ? ` · item ${pos + 1} de ${q.length}` : ''));
    if (it.text) card.append(h('div', { class: 'iba-att' }, `“${trunc(it.text, 110)}”`));
    const shown = it.att.slice(0, 3);
    for (const [k, t] of shown) card.append(h('div', { class: 'iba-att' }, k === 'audio' ? '🎤 Áudio junto' : `💬 “${trunc(t, 110)}”`));
    if (it.att.length > shown.length) card.append(h('div', { class: 'iba-att' }, `+ ${it.att.length - shown.length} mensagem(ns) junto`));
    const badges = h('div', { class: 'iba-badges' });
    if (!extraClass) badges.append(h('span', { class: 'iba-badge ' + (done ? 'b-done' : 'b-pend') }, done ? '✓ Feito' : 'Pendente'));
    if (it.handled) badges.append(h('span', { class: 'iba-badge b-hand' }, it.handled));
    if (it.unav) badges.append(h('span', { class: 'iba-badge b-unav' }, (it.note || 'Indisponível') + ' — pode marcar sem ver'));
    else if (it.note) badges.append(h('span', { class: 'iba-badge b-note' }, it.note));
    if (badges.childNodes.length) card.append(badges);
    return card;
  }

  function header(root, { collapse, close }) {
    const name = app.partnerName ? h('small', null, ' · ' + app.partnerName) : '';
    const head = h(
      'div',
      { class: 'iba-head', title: 'Arraste para mover' },
      h('div', { class: 'iba-title' }, '📥 Backlog', name),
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

  function mainBody() {
    const body = h('div', { class: 'iba-body' });
    const q = queue();
    const cur = currentItem(q);
    const done = q.filter(isDone).length;
    const left = q.length - done;

    body.append(
      h('div', { class: 'iba-prog' }, h('span', null, h('b', null, `${done}`), ` de ${q.length} feitos`), h('span', null, left ? `${left} restantes` : 'tudo em dia'))
    );
    body.append(h('div', { class: 'iba-bar' }, h('i', { style: `width:${q.length ? (done / q.length) * 100 : 0}%` })));

    if (!q.length) {
      body.append(h('div', { class: 'iba-empty' }, h('b', null, '📭'), 'Nenhum item na fila com os filtros atuais.'));
    } else {
      if (!left) body.append(h('div', { class: 'iba-empty' }, h('b', null, '🎉'), 'Tudo em dia! Novos compartilhamentos entram no fim da fila sozinhos.'));
      if (cur) {
        if (app.located === false)
          body.append(h('div', { class: 'iba-warn' }, 'Não encontrei este item na conversa. ', h('a', { onclick: actCenter }, 'Tentar de novo')));
        body.append(itemCard(cur, q));
      }
      const i = cur ? q.indexOf(cur) : -1;
      const hasNext = cur && !!nextPendingAfter(q, i);
      const curDone = cur && isDone(cur);
      const feito = curDone
        ? h('button', { class: 'iba-btn primary', title: 'Vai para o próximo pendente (F)', onclick: actDone, disabled: !hasNext }, 'Próximo ▶')
        : h(
            'button',
            { class: 'iba-btn primary' + (cur && cur.handled ? ' pulse' : ''), title: 'Marca como feito e vai pro próximo (F)', onclick: actDone, disabled: !cur },
            '✓ Feito'
          );
      body.append(
        h(
          'div',
          { class: 'iba-row' },
          h('button', { class: 'iba-btn', title: 'Item anterior da fila (P)', onclick: actPrev, disabled: i <= 0 }, '◀'),
          feito,
          h('button', { class: 'iba-btn', title: 'Pula pro próximo pendente sem marcar (N)', onclick: actNext, disabled: !hasNext }, 'Pular ▶')
        )
      );
      body.append(
        h(
          'div',
          { class: 'iba-row' },
          h('button', { class: 'iba-btn sm', title: 'Desfaz a última marcação (U)', onclick: actUndo, disabled: !app.st.undo.length }, '↶ Desfazer'),
          h('button', { class: 'iba-btn sm', title: 'Volta a mostrar o item atual (C)', onclick: actCenter, disabled: !cur }, '◎ Ir ao item'),
          h('button', { class: 'iba-btn sm', title: 'Alterna feito/pendente sem sair do item', onclick: actToggle, disabled: !cur }, curDone ? 'Reabrir' : 'Marcar ✓')
        )
      );
      const firstPending = q.find((x) => !isDone(x));
      if (firstPending && cur && firstPending.ts < cur.ts)
        body.append(h('div', { class: 'iba-warn' }, `Há ${q.filter((x) => !isDone(x) && x.ts < cur.ts).length} pendente(s) antes deste. `, h('a', { onclick: actFirstPending }, 'Ir ao primeiro')));
    }

    body.append(
      section('filters', 'Filtros por tipo  ·  restantes/total', () => {
        const chips = h('div', { class: 'iba-chips' });
        // mesmas regras da fila (início e stories expirados ocultos), só que sem o filtro de tipo,
        // pra que o total dos tipos ligados some exatamente o total do topo
        const counts = {};
        for (const it of app.sorted) {
          if (app.st.startTs != null && it.ts < app.st.startTs) continue;
          if (app.st.settings.hideExpired && it.type === 'story' && it.unav) continue;
          const c = (counts[it.type] = counts[it.type] || { n: 0, p: 0 });
          c.n++;
          if (!isDone(it)) c.p++;
        }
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
              h('small', null, `${c.p}/${c.n}`)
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
        box.append(opt('Contar como feito o que já reagi ou respondi', `${nHandled} itens desde o início`, 'autoDone'));
        box.append(opt('Ocultar stories expirados', 'Não dá pra assistir mesmo', 'hideExpired'));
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
        box.append(
          h(
            'div',
            { class: 'iba-row' },
            h('button', { class: 'iba-btn sm', onclick: copyBackup }, 'Copiar backup'),
            h('button', { class: 'iba-btn sm', onclick: restoreBackup }, 'Restaurar'),
            h('button', { class: 'iba-btn sm', onclick: (e) => resetAll(e.currentTarget) }, 'Zerar progresso')
          )
        );
        return box;
      })
    );
    return body;
  }

  function setupBody() {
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
        h('button', { class: 'iba-btn sm', disabled: busy, onclick: app.picking ? stopPicking : startPicking }, app.picking ? 'Cancelar clique' : '🖱️ Clicar numa mensagem'),
        h('button', { class: 'iba-btn sm', disabled: busy, title: 'Acha o último item em que você reagiu ou respondeu', onclick: previewSuggestion }, '✨ Sugerir')
      )
    );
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

  function signature() {
    const q = queue();
    const cur = currentItem(q);
    return JSON.stringify([
      app.view,
      app.prefs.collapsed,
      app.prefs.open,
      q.length,
      q.filter(isDone).length,
      cur && cur.id,
      cur && cur.handled,
      cur && cur.att.length,
      app.located,
      app.st && app.st.settings,
      app.st && app.st.undo.length,
      app.sorted.length,
      app.partnerName,
    ]);
  }

  // soft = true: só redesenha se algo visível mudou (chamado pelo ciclo periódico)
  function render(soft) {
    const root = ensureRoot();
    if (soft) {
      // o ciclo periódico só redesenha o painel principal, e só se algo visível mudou
      if (app.view !== 'main' || !app.st) return;
      if (signature() === app.lastSig) return;
    }
    app.lastSig = app.view === 'main' && app.st ? signature() : '';

    root.textContent = '';
    app.statusEl = null;
    applyPos(root);
    if (app.view === 'hidden' || !app.pathId) {
      root.style.display = 'none';
      return;
    }
    root.style.display = '';

    if (app.view === 'pill') {
      root.append(h('button', { class: 'iba-pill', title: 'Organizar os compartilhamentos desta conversa', onclick: openSetup }, '📥 Backlog', h('small', null, 'começar')));
      return;
    }
    if (app.view === 'main' && app.prefs.collapsed) {
      const q = queue();
      const done = q.filter(isDone).length;
      root.append(h('button', { class: 'iba-pill', title: 'Abrir painel (H)', onclick: toggleCollapse }, '📥', `${done}/${q.length}`, h('small', null, `${q.length - done} restantes`)));
      return;
    }

    const panel = h('div', { class: 'iba-panel' });
    const confirmed = app.st && app.st.startConfirmed;
    if (app.view === 'main') panel.append(header(root, { collapse: true }));
    else
      panel.append(
        header(root, {
          close: () => {
            if (app.picking) stopPicking();
            app.previewItem = null;
            app.view = confirmed ? 'main' : 'pill';
            render();
            ensureHighlight();
            if (confirmed) jumpTo(currentItem());
          },
        })
      );
    if (app.view === 'setup') panel.append(setupBody());
    else if (app.view === 'preview' && app.previewItem) panel.append(previewBody());
    else panel.append(mainBody());

    app.statusEl = h('div', { class: 'iba-status' });
    panel.append(app.statusEl);
    paintStatus();
    if (app.view === 'main')
      panel.append(
        h(
          'div',
          { class: 'iba-keys' },
          h('kbd', null, 'F'),
          ' feito  ',
          h('kbd', null, 'N'),
          ' pular  ',
          h('kbd', null, 'P'),
          ' anterior  ',
          h('kbd', null, 'U'),
          ' desfazer  ',
          h('kbd', null, 'C'),
          ' ir ao item  ',
          h('kbd', null, 'H'),
          ' recolher'
        )
      );
    root.append(panel);
  }

  /* =====================================================================
   * INÍCIO
   * ===================================================================== */
  setInterval(tick, CONFIG.TICK_MS);
  tick();
  log('Carregado. Abra uma conversa em instagram.com/direct.');
})();
