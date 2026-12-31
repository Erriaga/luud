/* ------------------------------------------------------------------
   LUUD — MENSAGENS PRIVADAS ENTRE AMIGOS

   O histórico é persistido pelo servidor. Este módulo cuida apenas da
   interface: lista de conversas, painel flutuante, contador de não
   lidas, envio e recebimento em tempo real pelo WebSocket.
------------------------------------------------------------------ */
(function (global) {
  'use strict';

  const state = {
    enabled: false,
    panelOpen: false,
    activeFriendId: null,
    conversations: [],
    messagesByFriend: new Map(),
    friendProfiles: new Map(),
    unreadTotal: 0,
    loadingOverview: false,
    loadingThreadFriendIds: new Set(),
    activeThreadLoad: null,
    overviewController: null,
    overviewRequestSeq: 0,
    overviewNeedsRefresh: false,
    conversationRevision: 0,
    threadPinnedToBottom: true,
    threadScrollToken: 0,
    sending: false,
    notificationsEnabled: true,
    csrfToken: '',
    seenMessageIds: new Set(),
    seenMessageOrder: []
  };

  const DEFAULT_AVATAR = '/assets/avatar.svg';
  const CHAT_SYNC_CHANNEL = 'luud-private-chat-sync';
  const CHAT_SYNC_STORAGE_KEY = 'luud_private_chat_sync';
  const TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let chatSyncChannel = null;

  function element(id) {
    return document.getElementById(id);
  }

  function currentAccount() {
    try {
      return typeof accountUser !== 'undefined' && accountUser ? accountUser : null;
    } catch (error) {
      return null;
    }
  }

  function translate(source) {
    return typeof global.t === 'function' ? global.t(source) : source;
  }

  function translateTemplate(source, replacements) {
    if (typeof global.translateMessage === 'function') {
      return global.translateMessage(source, replacements || {});
    }
    let result = translate(source);
    Object.keys(replacements || {}).forEach(key => {
      result = String(result).split(`{${key}}`).join(String(replacements[key]));
    });
    return result;
  }

  function setAvatar(image, url) {
    if (!image) return;
    // Mesmo caminho das demais fotos: proxy do servidor + fallback
    // (o navegador recebe429 do Google buscando a foto direto)
    if (typeof global.setAvatarImage === 'function') {
      global.setAvatarImage(image, url);
      return;
    }
    image.onerror = () => {
      image.onerror = null;
      image.src = DEFAULT_AVATAR;
    };
    image.src = url || DEFAULT_AVATAR;
  }

  function rememberMessage(id) {
    const key = String(id || '');
    if (!key || state.seenMessageIds.has(key)) return false;
    state.seenMessageIds.add(key);
    state.seenMessageOrder.push(key);
    if (state.seenMessageOrder.length > 2000) {
      const oldest = state.seenMessageOrder.shift();
      state.seenMessageIds.delete(oldest);
    }
    return true;
  }

  function formatMessageTime(value) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) return '';
    const locale = typeof global.getIntlLocale === 'function' ? global.getIntlLocale() : 'pt-BR';
    try {
      const now = new Date();
      const sameDay = date.getFullYear() === now.getFullYear()
        && date.getMonth() === now.getMonth()
        && date.getDate() === now.getDate();
      return new Intl.DateTimeFormat(locale, sameDay
        ? { hour: '2-digit', minute: '2-digit' }
        : { day: '2-digit', month: '2-digit' }).format(date);
    } catch (error) {
      return date.toLocaleTimeString();
    }
  }

  function friendName(profile) {
    if (!profile) return translate('Jogador');
    return String(profile.playerName || profile.name || translate('Jogador'));
  }

  function conversationFor(friendId) {
    const id = String(friendId || '');
    return state.conversations.find(item => String(item.friend && item.friend.id) === id) || null;
  }

  // Une o histórico carregado com mensagens que já chegaram em tempo real
  // (WebSocket/outra aba), sem duplicar nem perder as mais recentes.
  function mergeMessageLists(existing, incoming) {
    const byId = new Map();
    const order = [];
    const add = (message) => {
      if (!message || !message.id) return;
      const key = String(message.id);
      if (!byId.has(key)) order.push(key);
      byId.set(key, message);
    };
    (Array.isArray(existing) ? existing : []).forEach(add);
    (Array.isArray(incoming) ? incoming : []).forEach(add);
    return order
      .map(key => byId.get(key))
      .sort((a, b) => {
        const timeA = new Date(a.createdAt || 0).getTime() || 0;
        const timeB = new Date(b.createdAt || 0).getTime() || 0;
        if (timeA !== timeB) return timeA - timeB;
        return String(a.id).localeCompare(String(b.id));
      });
  }

  function threadDistanceFromBottom(container) {
    if (!container) return 0;
    return container.scrollHeight - container.scrollTop - container.clientHeight;
  }

  function updateThreadPinnedState() {
    const container = element('private-chat-messages');
    if (!container) return;
    const distance = threadDistanceFromBottom(container);
    if (distance <= 24) state.threadPinnedToBottom = true;
    else if (distance > 64) state.threadPinnedToBottom = false;
  }

  // Mantém o fim da conversa visível mesmo quando o layout demora a
  // estabilizar (fontes, quebra de linha, teclado virtual). Para de
  // acompanhar assim que o jogador rola para cima para ler o histórico.
  function scrollThreadToBottom(options) {
    const container = element('private-chat-messages');
    if (!container) return;
    const settings = options || {};
    if (settings.force) state.threadPinnedToBottom = true;
    if (!state.threadPinnedToBottom) return;

    const token = ++state.threadScrollToken;
    let first = true;
    const apply = () => {
      if (token !== state.threadScrollToken) return false;
      if (!first && !state.threadPinnedToBottom) return false;
      first = false;
      container.scrollTop = container.scrollHeight;
      return true;
    };

    apply();
    let frames = 0;
    const step = () => {
      if (token !== state.threadScrollToken) return;
      if (!apply()) return;
      frames += 1;
      if (frames < 12) requestAnimationFrame(step);
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(step);

    if (settings.force) {
      [60, 180, 360].forEach(delay => {
        setTimeout(() => {
          if (token !== state.threadScrollToken || !state.threadPinnedToBottom) return;
          container.scrollTop = container.scrollHeight;
        }, delay);
      });
    }
  }

  function cancelActiveThreadLoad() {
    const active = state.activeThreadLoad;
    if (active) {
      try {
        if (active.controller) active.controller.abort();
      } catch (error) {
        // controle já encerrado
      }
      state.loadingThreadFriendIds.delete(active.friendId);
      state.activeThreadLoad = null;
    }
  }

  function broadcastChatEvent(event) {
    if (!event || typeof event !== 'object') return;
    const account = currentAccount();
    if (!account || !account.id) return;
    const payload = Object.assign({}, event, {
      accountId: String(account.id),
      tabId: TAB_ID,
      sentAt: Date.now()
    });
    if (chatSyncChannel) {
      try {
        chatSyncChannel.postMessage(payload);
        return;
      } catch (error) {
        // Se o canal falhar, usa o armazenamento local como alternativa.
      }
    }
    try {
      global.localStorage.setItem(CHAT_SYNC_STORAGE_KEY, JSON.stringify(payload));
    } catch (error) {
      // Sem armazenamento local: o WebSocket continua sincronizando as abas.
    }
  }

  function handleChatSyncEvent(data) {
    if (!data || typeof data !== 'object' || data.tabId === TAB_ID) return;
    const account = currentAccount();
    if (!account || String(data.accountId || '') !== String(account.id)) return;

    if (data.type === 'message' && data.message && data.message.id) {
      const message = data.message;
      const mine = String(message.senderId || '') === String(account.id);
      const peerId = String(mine ? message.recipientId : message.senderId || '');
      const profile = data.peerProfile || state.friendProfiles.get(peerId) || null;
      handlePrivateChatMessage({
        type: mine ? 'private_message_sent' : 'private_message_received',
        message,
        friend: profile,
        sender: profile,
        recipient: profile
      });
      return;
    }

    if (data.type === 'read' && data.friendId) {
      const conversation = conversationFor(data.friendId);
      if (conversation && Number(conversation.unreadCount) > 0) {
        conversation.unreadCount = 0;
        state.conversationRevision += 1;
        recomputeUnreadTotal();
        renderConversationList();
        updateBadge();
      }
      return;
    }

    if (data.type === 'refresh') {
      refreshPrivateChatConversations();
    }
  }

  function installChatSync() {
    if (typeof global.BroadcastChannel === 'function') {
      try {
        chatSyncChannel = new global.BroadcastChannel(CHAT_SYNC_CHANNEL);
        chatSyncChannel.onmessage = event => handleChatSyncEvent(event && event.data);
      } catch (error) {
        chatSyncChannel = null;
      }
    }
    global.addEventListener('storage', event => {
      if (event.key !== CHAT_SYNC_STORAGE_KEY || !event.newValue) return;
      try {
        handleChatSyncEvent(JSON.parse(event.newValue));
      } catch (error) {
        // conteúdo inválido no armazenamento local: ignora
      }
    });
    global.addEventListener('beforeunload', () => {
      try {
        if (chatSyncChannel) chatSyncChannel.close();
      } catch (error) {
        // nada a fazer ao fechar
      }
    });
  }

  function recomputeUnreadTotal() {
    state.unreadTotal = state.conversations.reduce((total, item) => {
      return total + Math.max(0, Number(item.unreadCount) || 0);
    }, 0);
  }

  function updateBadge() {
    const badge = element('private-chat-launcher-badge');
    if (badge) {
      const count = Math.max(0, Number(state.unreadTotal) || 0);
      badge.textContent = count > 9 ? '9+' : String(count);
      badge.classList.toggle('hidden', count === 0);
      badge.setAttribute('aria-label', translateTemplate('{count} mensagem(ns) não lida(s)', { count }));
    }
    const label = element('private-chat-unread-label');
    if (label) {
      label.textContent = state.unreadTotal > 0
        ? translateTemplate('{count} não lida(s)', { count: state.unreadTotal })
        : '';
    }
  }

  function renderConversationList() {
    const list = element('private-chat-conversations');
    if (!list) return;
    list.replaceChildren();

    // PRIMEIRO: renderiza o chat do time (se o usuário for membro)
    renderTeamChatItem(list);

    if (!state.conversations.length) {
      const empty = document.createElement('div');
      empty.className = 'px-4 py-8 text-center space-y-3';
      const text = document.createElement('p');
      text.className = 'text-xs text-slate-400 leading-relaxed';
      text.setAttribute('data-i18n-skip', '1');
      text.textContent = translate('Nenhuma conversa ainda.');
      const addButton = document.createElement('button');
      addButton.type = 'button';
      addButton.className = 'px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold transition';
      addButton.textContent = translate('Adicionar amigos');
      addButton.addEventListener('click', () => {
        closePrivateChatPanel();
        if (typeof global.openFriendsModal === 'function') global.openFriendsModal();
      });
      empty.appendChild(text);
      empty.appendChild(addButton);
      list.appendChild(empty);
      return;
    }

    state.conversations.forEach(conversation => {
      const friend = conversation.friend || {};
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'w-full px-3 py-3 flex items-center gap-3 text-left hover:bg-slate-700/70 transition border-b border-slate-700/70 last:border-b-0';
      button.dataset.friendId = String(friend.id || '');

      const avatar = document.createElement('img');
      avatar.className = 'w-10 h-10 rounded-full object-cover bg-slate-700 border border-slate-500 shrink-0';
      avatar.alt = friendName(friend);
      avatar.setAttribute('data-i18n-skip', '1');
      setAvatar(avatar, friend.picture);

      const content = document.createElement('div');
      content.className = 'min-w-0 flex-1';
      const top = document.createElement('div');
      top.className = 'flex items-center gap-2';
      const name = document.createElement('p');
      name.className = 'text-sm font-bold text-slate-100 truncate flex-1';
      name.setAttribute('data-i18n-skip', '1');
      name.textContent = friendName(friend);
      const time = document.createElement('span');
      time.className = 'text-[10px] text-slate-500 shrink-0';
      time.textContent = formatMessageTime(conversation.lastMessage && conversation.lastMessage.createdAt);
      top.appendChild(name);
      top.appendChild(time);

      const preview = document.createElement('p');
      preview.className = 'text-[11px] text-slate-400 truncate mt-0.5';
      preview.setAttribute('data-i18n-skip', '1');
      if (conversation.lastMessage) {
        const mine = currentAccount() && conversation.lastMessage.senderId === currentAccount().id;
        const prefix = mine ? `${translate('Você')}: ` : '';
        preview.textContent = prefix + String(conversation.lastMessage.body || '');
      } else {
        preview.textContent = translate('Conversa iniciada');
      }

      content.appendChild(top);
      content.appendChild(preview);

      button.appendChild(avatar);
      button.appendChild(content);

      const unread = Math.max(0, Number(conversation.unreadCount) || 0);
      if (unread > 0) {
        const badge = document.createElement('span');
        badge.className = 'min-w-5 h-5 px-1 rounded-full bg-red-500 text-white text-[10px] font-bold flex items-center justify-center shrink-0';
        badge.textContent = unread > 9 ? '9+' : String(unread);
        badge.setAttribute('aria-label', translateTemplate('{count} mensagem(ns) não lida(s)', { count: unread }));
        button.appendChild(badge);
      }

      list.appendChild(button);
    });
  }

  function renderThreadMessages(options) {
    const container = element('private-chat-messages');
    if (!container) return;
    const settings = options || {};

    // Posição da leitura antes da redesenização: permite abrir a conversa
    // já no fim (últimas mensagens) sem pular quando o jogador está lendo
    // as mensagens mais antigas.
    const previousScrollTop = container.scrollTop;
    const previousScrollHeight = container.scrollHeight;
    const wasNearBottom = threadDistanceFromBottom(container) < 48;
    const shouldScrollToBottom = Boolean(settings.scrollToBottom)
      || state.threadPinnedToBottom
      || wasNearBottom;

    container.replaceChildren();

    const messages = state.messagesByFriend.get(String(state.activeFriendId || '')) || [];
    if (!messages.length) {
      const empty = document.createElement('p');
      empty.className = 'text-xs text-slate-500 text-center py-6';
      empty.textContent = translate('Nenhuma mensagem nesta conversa.');
      container.appendChild(empty);
      state.threadScrollToken += 1;
      state.threadPinnedToBottom = true;
      container.scrollTop = 0;
      return;
    }

    const account = currentAccount();
    messages.forEach(message => {
      const mine = Boolean(account && message.senderId === account.id);
      const row = document.createElement('div');
      row.className = `flex ${mine ? 'justify-end' : 'justify-start'}`;

      // O balão acompanha o tamanho do texto: mensagens curtas ficam em uma
      // linha só e nunca são cortadas no meio de uma palavra.
      const wrapper = document.createElement('div');
      wrapper.className = `flex flex-col ${mine ? 'items-end' : 'items-start'} max-w-[86%]`;

      const bubble = document.createElement('div');
      bubble.className = `w-fit max-w-full px-3 py-2 border text-sm leading-snug whitespace-pre-wrap break-words ${mine
        ? 'bg-blue-600 border-blue-400 text-white rounded-bl-sm'
        : 'bg-slate-700 border-slate-600 text-slate-100 rounded-br-sm'}`;
      bubble.setAttribute('data-i18n-skip', '1');
      bubble.textContent = String(message.body || '');

      const meta = document.createElement('div');
      meta.className = 'mt-1 text-[9px] text-slate-500';
      meta.textContent = formatMessageTime(message.createdAt);

      wrapper.appendChild(bubble);
      wrapper.appendChild(meta);
      row.appendChild(wrapper);
      container.appendChild(row);
    });

    if (shouldScrollToBottom) {
      state.threadPinnedToBottom = true;
      scrollThreadToBottom({ force: Boolean(settings.scrollToBottom) });
    } else {
      // Preserva a altura de leitura quando chegam mensagens novas.
      state.threadScrollToken += 1;
      const restore = () => {
        const delta = container.scrollHeight - previousScrollHeight;
        container.scrollTop = Math.max(0, previousScrollTop + delta);
      };
      restore();
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
    }
  }

  function showConversationListView() {
    cancelActiveThreadLoad();
    state.activeFriendId = null;
    state.threadPinnedToBottom = true;
    const listView = element('private-chat-list-view');
    const threadView = element('private-chat-thread-view');
    if (listView) listView.classList.remove('hidden');
    if (threadView) threadView.classList.add('hidden');
    renderConversationList();
  }

  function showConversationThreadView(friendId) {
    const listView = element('private-chat-list-view');
    const threadView = element('private-chat-thread-view');
    if (listView) listView.classList.add('hidden');
    if (threadView) threadView.classList.remove('hidden');
    state.activeFriendId = String(friendId || '');
    // Ao abrir/trocar de conversa a leitura começa no fim (mensagens atuais).
    state.threadPinnedToBottom = true;
    renderThreadMessages({ scrollToBottom: true });
  }

  async function getCsrfToken() {
    if (state.csrfToken) return state.csrfToken;
    try {
      const response = await fetch('/api/csrf-token');
      if (!response.ok) return '';
      const data = await response.json().catch(() => ({}));
      state.csrfToken = String(data.csrfToken || '');
      return state.csrfToken;
    } catch (error) {
      return '';
    }
  }

  async function mutatingFetch(url, options) {
    const token = await getCsrfToken();
    const headers = Object.assign({}, options && options.headers ? options.headers : {});
    headers['Content-Type'] = 'application/json';
    if (token) headers['X-CSRF-Token'] = token;
    return fetch(url, Object.assign({}, options || {}, { headers }));
  }

  async function refreshPrivateChatConversations() {
    if (!currentAccount()) return;
    const seq = ++state.overviewRequestSeq;
    if (state.overviewController) {
      try {
        state.overviewController.abort();
      } catch (error) {
        // requisição anterior já encerrada
      }
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    state.overviewController = controller;
    state.loadingOverview = true;
    const revisionAtStart = state.conversationRevision;
    try {
      const response = await fetch('/api/messages', {
        signal: controller ? controller.signal : undefined,
        cache: 'no-store'
      });
      if (seq !== state.overviewRequestSeq) return;
      if (!response.ok) return;
      const data = await response.json().catch(() => ({}));
      if (seq !== state.overviewRequestSeq) return;
      // Se uma mensagem/leitura local aconteceu durante a busca, esta
      // resposta pode estar defasada: descarta e busca de novo.
      if (state.conversationRevision !== revisionAtStart) {
        state.overviewNeedsRefresh = true;
        return;
      }
      const conversations = Array.isArray(data.conversations) ? data.conversations : [];
      state.conversations = conversations.map(conversation => {
        const friend = conversation.friend || {};
        if (friend.id) state.friendProfiles.set(String(friend.id), friend);
        // A conversa que está aberta na tela já é considerada lida,
        // mesmo que a resposta do servidor ainda esteja em trânsito.
        const isOpenThread = state.panelOpen
          && String(state.activeFriendId || '') === String(friend.id || '');
        return {
          friend,
          lastMessage: conversation.lastMessage || null,
          unreadCount: isOpenThread ? 0 : Math.max(0, Number(conversation.unreadCount) || 0)
        };
      });
      recomputeUnreadTotal();
      renderConversationList();
      updateBadge();
      if (state.activeFriendId) renderThreadMessages();
    } catch (error) {
      // AbortError (nova atualização assumiu) ou falha de rede: uma
      // sincronização futura recupera o estado.
    } finally {
      if (seq === state.overviewRequestSeq) {
        state.loadingOverview = false;
        state.overviewController = null;
        if (state.overviewNeedsRefresh) {
          state.overviewNeedsRefresh = false;
          refreshPrivateChatConversations();
        }
      }
    }
  }

  async function markConversationRead(friendId) {
    const id = String(friendId || '');
    if (!id) return;
    const conversation = conversationFor(id);
    if (conversation && Number(conversation.unreadCount) > 0) {
      conversation.unreadCount = 0;
      state.conversationRevision += 1;
    } else if (conversation) {
      conversation.unreadCount = 0;
    }
    recomputeUnreadTotal();
    renderConversationList();
    updateBadge();
    let succeeded = false;
    try {
      const response = await mutatingFetch('/api/messages/read', {
        method: 'PATCH',
        body: JSON.stringify({ friendId: id })
      });
      succeeded = response.ok;
    } catch (error) {
      // A próxima abertura/sincronização tenta marcar novamente.
    }
    if (succeeded) {
      broadcastChatEvent({ type: 'read', friendId: id });
    }
  }

  function updateThreadHeader(profile) {
    const name = element('private-chat-thread-name');
    const avatar = element('private-chat-thread-avatar');
    if (name) {
      name.setAttribute('data-i18n-skip', '1');
      name.textContent = friendName(profile);
    }
    // Conversa com amigo: volta a exibir a foto (esconde o quadrado do time)
    const teamAvatar = element('team-thread-avatar');
    if (teamAvatar) teamAvatar.style.display = 'none';
    if (avatar) avatar.style.display = '';
    setAvatar(avatar, profile && profile.picture);
  }

  async function openPrivateChatThread(friendId) {
    const id = String(friendId || '');
    if (!id) return;
    cancelActiveThreadLoad();
    showConversationThreadView(id);
    setThreadStatus('');
    updateThreadHeader(state.friendProfiles.get(id));

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const request = { friendId: id, controller };
    state.activeThreadLoad = request;
    state.loadingThreadFriendIds.add(id);
    try {
      const response = await fetch(`/api/messages/${encodeURIComponent(id)}?limit=100`, {
        signal: controller ? controller.signal : undefined,
        cache: 'no-store'
      });
      if (state.activeThreadLoad !== request) return;
      if (!response.ok) return;
      const data = await response.json().catch(() => ({}));
      if (state.activeThreadLoad !== request) return;
      if (state.activeFriendId !== id) return;
      const friend = data.friend || state.friendProfiles.get(id) || null;
      if (friend && friend.id) state.friendProfiles.set(String(friend.id), friend);
      updateThreadHeader(friend);
      const messages = Array.isArray(data.messages) ? data.messages : [];
      messages.forEach(message => rememberMessage(message.id));
      // Mensagens que chegaram por WebSocket durante a busca entram na
      // mesclagem para não sumirem quando o histórico é aplicado.
      const merged = mergeMessageLists(state.messagesByFriend.get(id) || [], messages);
      state.messagesByFriend.set(id, merged);
      // Ao abrir a conversa aparecem as mensagens mais recentes.
      renderThreadMessages({ scrollToBottom: true });
      await markConversationRead(id);
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (state.activeThreadLoad !== request) return;
      if (state.activeFriendId === id) {
        const status = element('private-chat-thread-status');
        if (status) status.textContent = translate('Não foi possível carregar.');
      }
    } finally {
      if (state.activeThreadLoad === request) {
        state.activeThreadLoad = null;
        state.loadingThreadFriendIds.delete(id);
      }
    }
  }

  function openPrivateChatPanel(friendId) {
    if (!currentAccount()) return;
    state.panelOpen = true;
    const panel = element('private-chat-panel');
    const launcher = element('private-chat-launcher-button');
    if (panel) panel.classList.remove('hidden');
    if (launcher) launcher.setAttribute('aria-expanded', 'true');

    // As duas interfaces não ficam sobrepostas no canto inferior direito.
    const quickPanel = element('quick-chat-panel');
    if (quickPanel && !quickPanel.classList.contains('hidden')) {
      quickPanel.classList.add('hidden');
      if (typeof quickChatPanelOpen !== 'undefined') quickChatPanelOpen = false;
    }

    if (friendId) openPrivateChatThread(friendId);
    else showConversationListView();
    refreshPrivateChatConversations();
  }

  function closePrivateChatPanel() {
    cancelActiveThreadLoad();
    state.panelOpen = false;
    state.activeFriendId = null;
    state.threadPinnedToBottom = true;
    const panel = element('private-chat-panel');
    const launcher = element('private-chat-launcher-button');
    if (panel) panel.classList.add('hidden');
    if (launcher) launcher.setAttribute('aria-expanded', 'false');
    showConversationListView();
  }

  function togglePrivateChatPanel() {
    if (state.panelOpen) closePrivateChatPanel();
    else openPrivateChatPanel();
  }

  function setThreadStatus(text, tone) {
    const status = element('private-chat-thread-status');
    if (!status) return;
    status.textContent = text || '';
    // Mantém as classes do elemento (shrink-0 e empty:hidden) para que a
    // linha de status só ocupe espaço quando existir um aviso de erro.
    status.className = `px-3 py-1 text-[10px] shrink-0 empty:hidden ${tone === 'error' ? 'text-red-300' : 'text-slate-500'}`;
  }

  async function sendPrivateChatMessage(event) {
    event.preventDefault();
    const input = element('private-chat-input');
    const friendId = String(state.activeFriendId || '');
    if (!input || !friendId || state.sending) return;
    const body = String(input.value || '').trim();
    if (!body) return;

    state.sending = true;
    const sendButton = element('private-chat-send');
    if (sendButton) sendButton.disabled = true;

    try {
      const response = await mutatingFetch('/api/messages', {
        method: 'POST',
        body: JSON.stringify({ targetId: friendId, messageBody: body })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.error || translate('Não foi possível enviar a mensagem.'));
      }

      const message = data.message || null;
      if (message) {
        rememberMessage(message.id);
        if (data.friend && data.friend.id) {
          state.friendProfiles.set(String(data.friend.id), data.friend);
        }
        state.messagesByFriend.set(
          friendId,
          mergeMessageLists(state.messagesByFriend.get(friendId) || [], [message])
        );
        const conversation = conversationFor(friendId);
        if (conversation) conversation.lastMessage = message;
        state.conversationRevision += 1;
        // A mensagem enviada aparece imediatamente no fim da conversa.
        renderThreadMessages({ scrollToBottom: true });
        renderConversationList();
        broadcastChatEvent({
          type: 'message',
          message,
          peerProfile: state.friendProfiles.get(friendId) || (data.friend || null)
        });
      }
      input.value = '';
      // Sem aviso de "mensagem enviada": o próprio balão da conversa
      // confirma o envio e a interface fica limpa.
      setThreadStatus('');
    } catch (error) {
      setThreadStatus(error && error.message ? error.message : translate('Não foi possível enviar a mensagem.'), 'error');
    } finally {
      state.sending = false;
      if (sendButton) sendButton.disabled = false;
      if (input) input.focus();
    }
  }

  function notifyPrivateMessage(message, sender) {
    if (!state.notificationsEnabled) return;
    const name = friendName(sender);
    const preview = String(message.body || '').slice(0, 140);
    const title = translateTemplate('Nova mensagem de {name}', { name });
    if (typeof global.showGameToast === 'function') {
      global.showGameToast(title, `${name}: ${preview}`, 'info');
    }

    // Notificação do sistema somente quando o usuário já a autorizou.
    try {
      if ('Notification' in global && global.Notification.permission === 'granted') {
        const browserNotice = new global.Notification(title, {
          body: preview,
          tag: `luud-private-message-${message.senderId || ''}`,
          icon: DEFAULT_AVATAR
        });
        browserNotice.onclick = () => {
          try { global.focus(); } catch (error) { /* ignora */ }
          openPrivateChatPanel(message.senderId);
        };
      }
    } catch (error) {
      // O navegador pode bloquear Notification em alguns contextos.
    }
  }

  function handlePrivateChatMessage(data) {
    if (!data || !currentAccount()) return;
    const message = data.message || null;
    if (!message || !message.id) return;
    const received = data.type === 'private_message_received';
    const profile = data.friend || (received ? data.sender : data.recipient) || null;
    const peerId = String(received ? message.senderId : message.recipientId || (profile && profile.id) || '');
    if (!peerId) return;

    const isNew = rememberMessage(message.id);
    if (!isNew) return;
    if (profile && profile.id) state.friendProfiles.set(peerId, profile);

    let conversation = conversationFor(peerId);
    const alreadyLatest = Boolean(
      conversation && conversation.lastMessage && conversation.lastMessage.id === message.id
    );
    if (!conversation) {
      conversation = {
        friend: profile || { id: peerId, name: friendName(profile), playerName: friendName(profile), picture: '' },
        lastMessage: message,
        unreadCount: 0
      };
      state.conversations.unshift(conversation);
    }
    const previousTime = conversation.lastMessage && String(conversation.lastMessage.createdAt) || '';
    if (!previousTime || String(message.createdAt || '') >= previousTime) conversation.lastMessage = message;

    const threadIsOpen = state.panelOpen && String(state.activeFriendId || '') === peerId;
    if (received && !threadIsOpen && !alreadyLatest) {
      conversation.unreadCount = Math.max(0, Number(conversation.unreadCount) || 0) + 1;
    }
    state.conversationRevision += 1;

    if (threadIsOpen) {
      const messages = state.messagesByFriend.get(peerId) || [];
      state.messagesByFriend.set(peerId, mergeMessageLists(messages, [message]));
      renderThreadMessages();
      if (received) markConversationRead(peerId);
    }

    recomputeUnreadTotal();
    renderConversationList();
    updateBadge();

    if (received && !threadIsOpen) {
      notifyPrivateMessage(message, profile || conversation.friend);
    }
  }

  function syncPrivateChatPreference(user) {
    const toggle = element('profile-message-notifications-toggle');
    const enabled = !user || user.messageNotificationsEnabled !== false;
    state.notificationsEnabled = enabled;
    if (toggle) toggle.checked = enabled;
  }

  async function savePrivateChatPreference(enabled) {
    const toggle = element('profile-message-notifications-toggle');
    if (toggle) toggle.disabled = true;
    try {
      const response = await mutatingFetch('/api/profile', {
        method: 'PATCH',
        body: JSON.stringify({ messageNotificationsEnabled: Boolean(enabled) })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || translate('Não foi possível salvar a preferência.'));

      const account = currentAccount();
      if (account) {
        const saved = data.user && typeof data.user.messageNotificationsEnabled === 'boolean'
          ? data.user.messageNotificationsEnabled
          : Boolean(enabled);
        account.messageNotificationsEnabled = saved;
      }
      state.notificationsEnabled = account ? account.messageNotificationsEnabled !== false : Boolean(enabled);
      syncPrivateChatPreference(account);
      if (typeof global.setProfileStatus === 'function') {
        global.setProfileStatus(
          state.notificationsEnabled
            ? translate('Notificações de mensagens ativadas.')
            : translate('Notificações de mensagens desativadas.'),
          state.notificationsEnabled ? 'text-emerald-400' : 'text-amber-300'
        );
      }
    } catch (error) {
      if (toggle) toggle.checked = !enabled;
      state.notificationsEnabled = !enabled;
      if (typeof global.setProfileStatus === 'function') {
        global.setProfileStatus(error && error.message ? error.message : translate('Não foi possível salvar a preferência.'), 'text-red-400');
      }
    } finally {
      if (toggle) toggle.disabled = false;
    }
  }

  function activatePrivateChat(user) {
    if (!user) {
      deactivatePrivateChat();
      return;
    }
    state.enabled = true;
    syncPrivateChatPreference(user);
    const launcher = element('private-chat-launcher');
    if (launcher) launcher.classList.remove('hidden');
    if (typeof global.updateQuickChatVisibility === 'function') global.updateQuickChatVisibility();
    refreshPrivateChatConversations();
  }

  function deactivatePrivateChat() {
    state.enabled = false;
    closePrivateChatPanel();
    const launcher = element('private-chat-launcher');
    if (launcher) launcher.classList.add('hidden');
    if (typeof global.updateQuickChatVisibility === 'function') global.updateQuickChatVisibility();
  }

  function initializePrivateChat() {
    const launcher = element('private-chat-launcher-button');
    if (launcher) {
      launcher.addEventListener('click', togglePrivateChatPanel);
    }
    const closeButton = element('private-chat-close');
    if (closeButton) closeButton.addEventListener('click', closePrivateChatPanel);
    const closeThreadButton = element('private-chat-close-thread');
    if (closeThreadButton) closeThreadButton.addEventListener('click', closePrivateChatPanel);
    const backButton = element('private-chat-back');
    if (backButton) backButton.addEventListener('click', showConversationListView);
    const list = element('private-chat-conversations');
    if (list) {
      list.addEventListener('click', event => {
        const button = event.target.closest ? event.target.closest('[data-friend-id]') : null;
        if (!button) return;
        openPrivateChatThread(button.dataset.friendId || '');
      });
    }
    const form = element('private-chat-form');
    if (form) form.addEventListener('submit', sendPrivateChatMessage);
    const input = element('private-chat-input');
    if (input) {
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          const form = element('private-chat-form');
          if (form) form.requestSubmit();
        }
      });
    }
    const toggle = element('profile-message-notifications-toggle');
    if (toggle) {
      toggle.addEventListener('change', () => savePrivateChatPreference(toggle.checked));
    }

    const messagesContainer = element('private-chat-messages');
    if (messagesContainer) {
      messagesContainer.addEventListener('scroll', updateThreadPinnedState, { passive: true });
    }

    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && state.panelOpen) closePrivateChatPanel();
    });

    global.addEventListener('resize', () => {
      if (state.panelOpen && state.activeFriendId && state.threadPinnedToBottom) {
        scrollThreadToBottom();
      }
    });

    installChatSync();

    const account = currentAccount();
    if (account) activatePrivateChat(account);
  }

  global.handlePrivateChatMessage = handlePrivateChatMessage;
  global.openPrivateChat = openPrivateChatPanel;
  global.closePrivateChat = closePrivateChatPanel;
  global.refreshPrivateChatConversations = refreshPrivateChatConversations;
  global.syncPrivateChatPreference = syncPrivateChatPreference;

  global.addEventListener('luud:account-ready', event => {
    const user = event && event.detail ? event.detail.user : null;
    if (user) activatePrivateChat(user);
    else deactivatePrivateChat();
  });

  // Troca de idioma na própria SPA: textos gerados por JS (com marca de
  // conteúdo do usuário) são redesenhados no novo idioma.
  global.addEventListener('luud:languagechange', () => {
    if (!state.enabled) return;
    updateBadge();
    renderConversationList();
    if (state.panelOpen) {
      renderThreadMessages();
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializePrivateChat);
  } else {
    initializePrivateChat();
  }

  /* =============================================================
     CHAT DO TIME (grupo exclusivo para membros)
     ============================================================= */

  function getTeamData() {
    try {
      const saved = localStorage.getItem('luud_user_team');
      if (!saved) return null;
      return JSON.parse(saved);
    } catch (e) {
      return null;
    }
  }

  function isUserInTeam(team) {
    if (!team || !team.members) return false;
    const account = currentAccount();
    if (!account) return false;
    
    const myId = account.id || account.googleSub;
    const myNickname = account.playerName || account.displayName;
    
    return team.members.some(m => 
      (myId && m.id === myId) || (myNickname && m.nickname === myNickname)
    );
  }

  function getTeamMessages() {
    try {
      const team = getTeamData();
      if (!team) return [];
      const key = 'luud_team_chat_' + team.id;
      return JSON.parse(localStorage.getItem(key) || '[]');
    } catch (e) {
      return [];
    }
  }

  function saveTeamMessage(message) {
    try {
      const team = getTeamData();
      if (!team) return;
      const key = 'luud_team_chat_' + team.id;
      const messages = getTeamMessages();
      messages.push(message);
      localStorage.setItem(key, JSON.stringify(messages.slice(-100)));
    } catch (e) {
      console.error('Erro ao salvar mensagem do time:', e);
    }
  }

  function renderTeamChatItem(list) {
    const team = getTeamData();
    if (!team || !isUserInTeam(team)) return false;

    const messages = getTeamMessages();
    const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;
    const primaryColor = team.primaryColor || '#fbbf24';

    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'w-full px-4 py-3 flex items-center gap-3 hover:bg-slate-700/60 transition border-b border-slate-700/50';
    item.onclick = () => openTeamChat();

    const badge = document.createElement('div');
    badge.className = 'w-12 h-12 shrink-0 flex items-center justify-center border-2';
    badge.style.backgroundColor = primaryColor + '20';
    badge.style.borderColor = primaryColor;
    
    const tag = document.createElement('span');
    tag.className = 'text-sm font-black';
    tag.style.color = primaryColor;
    tag.textContent = team.tag || 'T';
    badge.appendChild(tag);

    const info = document.createElement('div');
    info.className = 'flex-1 min-w-0 text-left';

    const name = document.createElement('p');
    name.className = 'text-sm font-bold text-slate-100 truncate';
    name.textContent = team.name;

    const preview = document.createElement('p');
    preview.className = 'text-xs text-slate-400 truncate';
    preview.textContent = lastMessage ? lastMessage.text : '';

    info.appendChild(name);
    info.appendChild(preview);

    const icon = document.createElement('span');
    icon.className = 'text-[10px] font-bold text-slate-500 uppercase tracking-wider shrink-0';
    icon.textContent = 'TIME';

    item.appendChild(badge);
    item.appendChild(info);
    item.appendChild(icon);

    list.appendChild(item);
    return true;
  }

  let teamChatOpen = false;

  function openTeamChat() {
    const team = getTeamData();
    if (!team || !isUserInTeam(team)) {
      if (typeof showGameToast === 'function') {
        showGameToast('⚠️ Sem Acesso', 'Você não faz parte deste time', 'warning');
      }
      return;
    }

    teamChatOpen = true;

    // Mostrar thread-view, esconder list-view
    const threadView = element('private-chat-thread-view');
    const listView = element('private-chat-list-view');
    if (threadView) threadView.classList.remove('hidden');
    if (listView) listView.classList.add('hidden');

    // Atualizar avatar e nome no cabeçalho: em vez da foto de um membro,
    // exibe o quadrado com a cor primária e a sigla do time
    const primaryColor = team.primaryColor || '#fbbf24';
    const avatarEl = element('private-chat-thread-avatar');
    if (avatarEl) avatarEl.style.display = 'none';
    let teamAvatar = element('team-thread-avatar');
    if (!teamAvatar) {
      teamAvatar = document.createElement('div');
      teamAvatar.id = 'team-thread-avatar';
      if (avatarEl && avatarEl.parentElement) {
        avatarEl.parentElement.insertBefore(teamAvatar, avatarEl.nextSibling);
      }
    }
    teamAvatar.className = 'w-8 h-8 shrink-0 flex items-center justify-center border-2';
    teamAvatar.style.display = 'flex';
    teamAvatar.style.backgroundColor = primaryColor + '20';
    teamAvatar.style.borderColor = primaryColor;
    teamAvatar.style.color = primaryColor;
    teamAvatar.style.fontSize = '11px';
    teamAvatar.style.fontWeight = '900';
    teamAvatar.textContent = team.tag || 'T';
    const nameEl = element('private-chat-thread-name');
    if (nameEl) nameEl.textContent = team.name;

    // Ocultar status
    const statusEl = element('private-chat-thread-status');
    if (statusEl) statusEl.textContent = 'Chat do Time';

    renderTeamChatMessages();
  }

  function renderTeamChatMessages() {
    const container = element('private-chat-messages');
    if (!container) return;

    const messages = getTeamMessages();
    const account = currentAccount();
    const myId = account ? (account.id || account.googleSub) : null;

    container.innerHTML = '';

    if (!messages.length) {
      const empty = document.createElement('p');
      empty.className = 'text-xs text-slate-400 text-center py-8';
      empty.textContent = 'Nenhuma mensagem no chat do time ainda.';
      container.appendChild(empty);
      return;
    }

    messages.forEach(msg => {
      const isMine = msg.senderId === myId;
      const wrapper = document.createElement('div');
      wrapper.className = `mb-3 ${isMine ? 'flex justify-end' : 'flex justify-start'}`;

      if (isMine) {
        const bubble = document.createElement('div');
        bubble.className = 'max-w-[70%] px-3 py-2 bg-blue-600 text-white text-sm rounded-lg';
        bubble.textContent = msg.text;
        wrapper.appendChild(bubble);
      } else {
        const container = document.createElement('div');
        container.className = 'max-w-[70%]';

        const header = document.createElement('div');
        header.className = 'flex items-center gap-1.5 mb-1';

        let tagHtml = '';
        if (msg.senderRole === 'lider') {
          tagHtml = '<span class="team-tag team-tag-lider" style="width:auto; height:auto; padding:1px 4px; font-size:8px;">LÍDER</span>';
        } else if (msg.senderRole === 'oficial') {
          tagHtml = '<span class="team-tag team-tag-oficial" style="width:auto; height:auto; padding:1px 4px; font-size:8px;">OFICIAL</span>';
        }

        header.innerHTML = `
          <img class="w-5 h-5 rounded-full object-cover bg-slate-700" src="${msg.senderPicture || '/assets/avatar.svg'}" onerror="this.src='/assets/avatar.svg'">
          ${tagHtml}
          <span class="text-[10px] font-bold text-slate-400">${msg.senderName}</span>
        `;

        const bubble = document.createElement('div');
        bubble.className = 'px-3 py-2 bg-slate-700 text-slate-100 text-sm rounded-lg';
        bubble.textContent = msg.text;

        container.appendChild(header);
        container.appendChild(bubble);
        wrapper.appendChild(container);
      }

      container.appendChild(wrapper);
    });

    container.scrollTop = container.scrollHeight;
  }

  function sendTeamChatMessage(text) {
    const team = getTeamData();
    if (!team || !isUserInTeam(team)) return;

    const account = currentAccount();
    if (!account) return;

    const myId = account.id || account.googleSub;
    const myNickname = account.playerName || account.displayName || account.name;
    // O membro pode estar salvo com id local ("1", "2...") ou com o id do
    // Google: casa por id OU por nickname (mesma regra do isUserInTeam)
    const myMember = team.members ? team.members.find(m =>
      (m.id && m.id === myId) || (m.nickname && myNickname && m.nickname === myNickname)
    ) : null;

    const message = {
      id: 'msg_' + Date.now(),
      text: text,
      senderId: myId,
      senderName: myMember ? myMember.nickname : (account.playerName || 'Você'),
      senderPicture: myMember ? myMember.picture : (account.picture || ''),
      senderRole: myMember ? myMember.role : 'membro',
      timestamp: Date.now()
    };

    saveTeamMessage(message);
    renderTeamChatMessages();
  }

  global.openTeamChat = openTeamChat;
  global.sendTeamChatMessage = sendTeamChatMessage;
  global.renderTeamChatItem = renderTeamChatItem;
  global.getTeamData = getTeamData;
  global.teamChatOpen = () => teamChatOpen;


  // Interceptar formulário para chat do time
  function installTeamChatFormHook() {
    const form = element('private-chat-form');
    if (!form || form._teamHookInstalled) return;
    form._teamHookInstalled = true;
    
    form.addEventListener('submit', function(e) {
      if (!teamChatOpen) return; // Só intercepta se chat do time está aberto
      
      e.preventDefault();
      e.stopPropagation();
      
      const input = element('private-chat-input');
      if (!input) return;
      
      const text = input.value.trim();
      if (!text) return;
      
      sendTeamChatMessage(text);
      input.value = '';
      input.focus();
    }, true); // capture phase para interceptar antes do handler normal
  }
  
  // Instalar hook quando chat é aberto
  const origOpenTeamChat = openTeamChat;
  openTeamChat = function() {
    origOpenTeamChat();
    installTeamChatFormHook();
  };
  global.openTeamChat = openTeamChat;

  // Hook no botão voltar para sair do chat do time
  const backBtn = element('private-chat-back');
  if (backBtn && !backBtn._teamBackHook) {
    backBtn._teamBackHook = true;
    backBtn.addEventListener('click', function() {
      if (teamChatOpen) {
        teamChatOpen = false;
        // Voltar para list-view
        const threadView = element('private-chat-thread-view');
        const listView = element('private-chat-list-view');
        if (threadView) threadView.classList.add('hidden');
        if (listView) listView.classList.remove('hidden');
      }
    });
  }
})(window);
