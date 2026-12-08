(() => {
  const CLIENT_ID_KEY = "roomdrop_client_id";
  const RECENT_KEY = "roomdrop_recent_rooms";
  const ROOM_NAMES_KEY = "roomdrop_room_names";
  const MAX_RECENT = 8;
  const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
  const MAX_P2P_FILE_BYTES = 200 * 1024 * 1024;
  const MAX_SYNC_SINGLE_BLOB = 30 * 1024 * 1024; // skip auto-syncing >30MB files to late joiners
  const MAX_SYNC_TOTAL_BYTES = 80 * 1024 * 1024; // cap in-memory P2P sync cache at 80MB
  const P2P_HANDSHAKE_TIMEOUT_MS = 8000;
  const P2P_CHUNK_BYTES = 16 * 1024;
  const P2P_READ_SLICE_BYTES = 1024 * 1024;
  const P2P_BUFFER_HIGH = 512 * 1024;
  const P2P_BUFFER_LOW = 256 * 1024;

  const ICE_CONFIG = {
    iceServers: [
      { urls: "stun:stun.cloudflare.com:3478" },
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun.miwifi.com:3478" },
    ],
  };

  function makeRandomId(prefix) {
    if (crypto.randomUUID) {
      return prefix + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    }
    return prefix + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  function getClientId() {
    let id = localStorage.getItem(CLIENT_ID_KEY);
    if (!id) {
      id = makeRandomId("c-");
      localStorage.setItem(CLIENT_ID_KEY, id);
    }
    return id;
  }

  function detectDeviceLabel() {
    const ua = navigator.userAgent || "";
    let os = "设备";
    if (/iPhone/i.test(ua)) os = "iPhone";
    else if (/iPad/i.test(ua)) os = "iPad";
    else if (/Android/i.test(ua)) os = "Android";
    else if (/Macintosh|Mac OS X/i.test(ua)) os = "Mac";
    else if (/Windows/i.test(ua)) os = "Windows";
    else if (/Linux/i.test(ua)) os = "Linux";

    let browser = "";
    if (/MicroMessenger/i.test(ua)) browser = "微信";
    else if (/Edg/i.test(ua)) browser = "Edge";
    else if (/Chrome|CriOS/i.test(ua)) browser = "Chrome";
    else if (/Firefox|FxiOS/i.test(ua)) browser = "Firefox";
    else if (/Safari/i.test(ua)) browser = "Safari";

    return browser ? `${os} · ${browser}` : os;
  }

  const clientId = getClientId();
  const myPeerId = makeRandomId("p-");
  const myDeviceLabel = detectDeviceLabel();
  const supportsWebRTC = typeof window.RTCPeerConnection === "function";

  let currentRoom = "";
  let roomSyncHistory = false;
  let eventSource = null;
  let expiresAt = 0;
  let ttlTimer = null;
  let toastTimer = null;
  let bannerTimer = null;
  let messagesMap = new Map(); // id -> msg (with msg.via = "p2p" | "relay")
  let localBlobUrls = new Map(); // id -> objectURL
  let p2pBlobs = new Map(); // id -> Blob (bounded cache for P2P history sync)
  let p2pBlobTotalBytes = 0;
  let requestedSyncIds = new Set(); // avoid pulling the same P2P msg from multiple peers
  let onlinePeers = [];
  let onlinePeerInfos = [];
  let peersMap = new Map(); // remotePeerId -> peerState
  let activeTransfer = null; // { cancelled: bool, abort: fn | null }
  let dragCounter = 0;

  // Compact crisp inline SVG icons
  const ICONS = {
    copy: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
    check: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
    download: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
    zoom: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>`,
    trash: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>`,
  };

  // Elements
  const homeView = document.getElementById("homeView");
  const roomView = document.getElementById("roomView");
  const joinForm = document.getElementById("joinForm");
  const roomInput = document.getElementById("roomInput");
  const randomRoomBtn = document.getElementById("randomRoomBtn");
  const recentSection = document.getElementById("recentSection");
  const recentList = document.getElementById("recentList");
  const clearRecentBtn = document.getElementById("clearRecentBtn");

  const backHomeBtn = document.getElementById("backHomeBtn");
  const roomTitleBtn = document.getElementById("roomTitleBtn");
  const roomTitle = document.getElementById("roomTitle");
  const privacyLock = document.getElementById("privacyLock");
  const modeBadge = document.getElementById("modeBadge");

  const roomSettingsModal = document.getElementById("roomSettingsModal");
  const roomSettingsTitle = document.getElementById("roomSettingsTitle");
  const syncHistoryToggle = document.getElementById("syncHistoryToggle");
  const syncHistoryDesc = document.getElementById("syncHistoryDesc");
  const onlineBtn = document.getElementById("onlineBtn");
  const connDot = document.getElementById("connDot");
  const onlineText = document.getElementById("onlineText");
  const ttlText = document.getElementById("ttlText");
  const qrBtn = document.getElementById("qrBtn");
  const copyLinkBtn = document.getElementById("copyLinkBtn");
  const clearRoomBtn = document.getElementById("clearRoomBtn");

  const peersModal = document.getElementById("peersModal");
  const peersModalTitle = document.getElementById("peersModalTitle");
  const nicknameForm = document.getElementById("nicknameForm");
  const nicknameInput = document.getElementById("nicknameInput");
  const peersList = document.getElementById("peersList");

  const presenceBanner = document.getElementById("presenceBanner");
  const presenceBannerText = document.getElementById("presenceBannerText");
  const presenceBannerClose = document.getElementById("presenceBannerClose");

  const messagesContainer = document.getElementById("messagesContainer");
  const emptyState = document.getElementById("emptyState");
  const messageList = document.getElementById("messageList");

  const rxBar = document.getElementById("rxBar");
  const rxBarText = document.getElementById("rxBarText");
  const rxBarPct = document.getElementById("rxBarPct");
  const rxFill = document.getElementById("rxFill");

  const uploadBar = document.getElementById("uploadBar");
  const uploadBarText = document.getElementById("uploadBarText");
  const uploadBarPct = document.getElementById("uploadBarPct");
  const cancelUploadBtn = document.getElementById("cancelUploadBtn");
  const uploadFill = document.getElementById("uploadFill");

  const imageInput = document.getElementById("imageInput");
  const fileInput = document.getElementById("fileInput");
  const pickFileBtn = document.getElementById("pickFileBtn");
  const textInput = document.getElementById("textInput");
  const sendTextBtn = document.getElementById("sendTextBtn");
  const dropOverlay = document.getElementById("dropOverlay");
  const dropOverlayText = document.getElementById("dropOverlayText");

  const qrModal = document.getElementById("qrModal");
  const qrImage = document.getElementById("qrImage");
  const qrRoomLink = document.getElementById("qrRoomLink");
  const qrCopyBtn = document.getElementById("qrCopyBtn");

  const lightbox = document.getElementById("lightbox");
  const lightboxImg = document.getElementById("lightboxImg");
  const lightboxName = document.getElementById("lightboxName");
  const lightboxDownload = document.getElementById("lightboxDownload");
  const lightboxClose = document.getElementById("lightboxClose");
  const lightboxStage = document.getElementById("lightboxStage");

  const toastEl = document.getElementById("toast");

  function showToast(msg, isError = false) {
    toastEl.textContent = msg;
    toastEl.classList.toggle("error", Boolean(isError));
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.remove("show");
    }, isError ? 3500 : 2000);
  }

  async function copyToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (_) {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }

  function randomRoomCode() {
    const chars = "abcdefghjkmnpqrstuvwxyz23456789";
    let code = "";
    const arr = new Uint8Array(6);
    if (crypto.getRandomValues) {
      crypto.getRandomValues(arr);
      for (let i = 0; i < 6; i++) {
        code += chars[arr[i] % chars.length];
      }
    } else {
      for (let i = 0; i < 6; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
      }
    }
    return code;
  }

  function getSavedRoomNamesMap() {
    try {
      const obj = JSON.parse(localStorage.getItem(ROOM_NAMES_KEY) || "{}");
      return obj && typeof obj === "object" ? obj : {};
    } catch (_) {
      return {};
    }
  }

  function getSavedRoomNickname(roomId) {
    if (!roomId) return "";
    const map = getSavedRoomNamesMap();
    return typeof map[roomId] === "string" ? map[roomId].trim() : "";
  }

  function saveRoomNickname(roomId, name) {
    if (!roomId) return;
    const map = getSavedRoomNamesMap();
    const cleaned = (name || "").trim().slice(0, 24);
    if (cleaned) {
      map[roomId] = cleaned;
    } else {
      delete map[roomId];
    }
    localStorage.setItem(ROOM_NAMES_KEY, JSON.stringify(map));
  }

  function getMyDisplayName(roomId) {
    return getSavedRoomNickname(roomId || currentRoom) || myDeviceLabel;
  }

  function getRecentRooms() {
    try {
      const list = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
      return Array.isArray(list) ? list : [];
    } catch (_) {
      return [];
    }
  }

  function saveRecentRoom(roomId) {
    const list = getRecentRooms().filter((r) => r !== roomId);
    list.unshift(roomId);
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, MAX_RECENT)));
  }

  function renderRecentRooms() {
    const list = getRecentRooms();
    recentList.innerHTML = "";
    if (!list.length) {
      recentSection.classList.add("hidden");
      return;
    }
    recentSection.classList.remove("hidden");
    for (const id of list) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "recent-chip";
      btn.textContent = id;
      btn.addEventListener("click", () => navigateToRoom(id));
      recentList.appendChild(btn);
    }
  }

  function getRoomFromPath() {
    const m = window.location.pathname.match(/^\/r\/([^/]+)\/?$/);
    if (!m) return "";
    try {
      return decodeURIComponent(m[1]).trim();
    } catch (_) {
      return m[1].trim();
    }
  }

  function roomShareUrl(roomId) {
    return `${window.location.origin}/r/${encodeURIComponent(roomId)}`;
  }

  function cacheP2PBlobForSync(id, blob) {
    if (!id || !blob || blob.size > MAX_SYNC_SINGLE_BLOB) return;
    if (p2pBlobs.has(id)) {
      p2pBlobTotalBytes -= p2pBlobs.get(id).size || 0;
      p2pBlobs.delete(id);
    }
    while (p2pBlobTotalBytes + blob.size > MAX_SYNC_TOTAL_BYTES && p2pBlobs.size > 0) {
      const oldestKey = p2pBlobs.keys().next().value;
      const oldestBlob = p2pBlobs.get(oldestKey);
      p2pBlobs.delete(oldestKey);
      p2pBlobTotalBytes = Math.max(0, p2pBlobTotalBytes - (oldestBlob ? oldestBlob.size : 0));
    }
    p2pBlobs.set(id, blob);
    p2pBlobTotalBytes += blob.size;
  }

  function removeP2PBlobFromCache(id) {
    const b = p2pBlobs.get(id);
    if (b) {
      p2pBlobs.delete(id);
      p2pBlobTotalBytes = Math.max(0, p2pBlobTotalBytes - (b.size || 0));
    }
  }

  function clearP2PBlobCache() {
    p2pBlobs.clear();
    p2pBlobTotalBytes = 0;
  }

  function updateRxProgressBar() {
    let activeRx = null;
    for (const p of peersMap.values()) {
      if (p.rxState && p.rxState.showProgress) {
        activeRx = p.rxState;
        break;
      }
    }
    if (!activeRx) {
      rxBar.classList.add("hidden");
      return;
    }
    rxBar.classList.remove("hidden");
    rxBarText.textContent = `⚡ P2P 接收 ${activeRx.meta.fileName || "文件"}...`;
    const pct =
      activeRx.meta.size > 0
        ? Math.min(100, Math.round((activeRx.receivedBytes / activeRx.meta.size) * 100))
        : 0;
    rxBarPct.textContent = `${pct}%`;
    rxFill.style.width = `${pct}%`;
  }

  function revokeAllBlobUrls() {
    for (const u of localBlobUrls.values()) {
      URL.revokeObjectURL(u);
    }
    localBlobUrls.clear();
  }

  function navigateHome() {
    leaveRoom();
    document.body.classList.remove("in-room");
    if (window.location.pathname !== "/") {
      history.pushState({}, "", "/");
    }
    document.title = "RoomDrop · 跨网图片文字快传";
    roomView.classList.add("hidden");
    homeView.classList.remove("hidden");
    renderRecentRooms();
    roomInput.value = "";
    roomInput.focus();
  }

  function navigateToRoom(rawRoom, push = true) {
    const roomId = rawRoom.trim();
    if (!roomId) {
      showToast("请输入房间号");
      return;
    }
    if (/[\\/]/.test(roomId)) {
      showToast("房间号不能包含斜杠");
      return;
    }
    saveRecentRoom(roomId);
    const targetPath = `/r/${encodeURIComponent(roomId)}`;
    if (push && window.location.pathname !== targetPath) {
      history.pushState({ roomId }, "", targetPath);
    }
    enterRoom(roomId);
  }

  function leaveRoom() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    if (ttlTimer) {
      clearInterval(ttlTimer);
      ttlTimer = null;
    }
    closeAllPeers();
    if (activeTransfer) {
      activeTransfer.cancel();
      activeTransfer = null;
      uploadBar.classList.add("hidden");
      cancelUploadBtn.classList.add("hidden");
    }
    rxBar.classList.add("hidden");
    revokeAllBlobUrls();
    clearP2PBlobCache();
    requestedSyncIds.clear();
    hidePresenceBanner();
    closeRoomSettingsModal();
    currentRoom = "";
    roomSyncHistory = false;
    expiresAt = 0;
    onlinePeers = [];
    onlinePeerInfos = [];
    messagesMap.clear();
    messageList.innerHTML = "";
  }

  function enterRoom(roomId) {
    leaveRoom();
    currentRoom = roomId;
    roomSyncHistory = false;
    document.body.classList.add("in-room");
    document.title = `${roomId} · RoomDrop`;
    roomTitle.textContent = `房间 ${roomId}`;
    updateSyncHistoryUI();
    homeView.classList.add("hidden");
    roomView.classList.remove("hidden");
    emptyState.classList.remove("hidden");
    setConnState("connecting", "连接中...");
    updateModeBadge();
    ttlText.textContent = "2 小时无活动自动清空";
    syncVisualViewport();

    connectSSE(roomId);
    ttlTimer = setInterval(updateTTLDisplay, 1000);
  }

  function setConnState(state, text) {
    connDot.className = "conn-dot";
    if (state === "online") connDot.classList.add("online");
    if (state === "offline") connDot.classList.add("offline");
    if (text) onlineText.textContent = text;
  }

  function updateTTLDisplay() {
    if (!expiresAt) {
      ttlText.textContent = "2 小时无活动自动清空";
      return;
    }
    const diff = expiresAt - Date.now();
    if (diff <= 0) {
      ttlText.textContent = "即将自动清空";
      return;
    }
    const totalSec = Math.floor(diff / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (n) => String(n).padStart(2, "0");
    ttlText.textContent = `${h}:${pad(m)}:${pad(s)} 后清空`;
  }

  // ==================== WebRTC P2P Mesh ====================

  function getRemotePeerIds() {
    return onlinePeers.filter((id) => id && id !== myPeerId);
  }

  function getOpenP2PPeers() {
    const out = [];
    for (const pid of getRemotePeerIds()) {
      const p = peersMap.get(pid);
      if (p && p.dc && p.dc.readyState === "open") {
        out.push(p);
      }
    }
    return out;
  }

  function canUseP2P() {
    if (!supportsWebRTC) return false;
    const remotes = getRemotePeerIds();
    if (remotes.length === 0) return false;
    return getOpenP2PPeers().length === remotes.length;
  }

  function updateModeBadge() {
    const remotes = getRemotePeerIds();
    const p2pReady = canUseP2P();

    if (pickFileBtn) {
      pickFileBtn.classList.toggle("locked", !p2pReady);
      pickFileBtn.title = p2pReady
        ? "⚡ P2P 直传任意文件（不占服务器流量，单文件最大 200MB）"
        : "仅全员 ⚡ P2P 直连时可传任意文件（当前中转模式仅支持图片）";
    }
    if (dropOverlayText) {
      dropOverlayText.textContent = p2pReady
        ? "松开即可 ⚡ P2P 直传图片或任意文件"
        : "松开即可发送原图（中转模式仅支持图片）";
    }

    if (!supportsWebRTC || remotes.length === 0) {
      modeBadge.className = "mode-badge relay";
      modeBadge.textContent = "☁️ 服务器中转";
    } else {
      const openCount = getOpenP2PPeers().length;
      if (openCount === remotes.length) {
        modeBadge.className = "mode-badge p2p";
        modeBadge.textContent = "⚡ P2P 直连";
      } else {
        let anyConnecting = false;
        for (const pid of remotes) {
          const p = peersMap.get(pid);
          if (p && (p.state === "connecting" || p.state === "new")) {
            anyConnecting = true;
            break;
          }
        }
        if (anyConnecting) {
          modeBadge.className = "mode-badge connecting";
          modeBadge.textContent = "⚡ P2P 连接中";
        } else {
          modeBadge.className = "mode-badge relay";
          modeBadge.textContent = "☁️ 服务器中转";
        }
      }
    }
    if (!peersModal.classList.contains("hidden")) {
      renderPeersList();
    }
  }

  function cleanupPeerRx(peerState) {
    if (peerState && peerState.rxState) {
      peerState.rxState = null;
      updateRxProgressBar();
    }
  }

  function closePeer(remotePeerId) {
    const p = peersMap.get(remotePeerId);
    if (!p) return;
    peersMap.delete(remotePeerId);
    if (p.connectTimer) {
      clearTimeout(p.connectTimer);
      p.connectTimer = null;
    }
    cleanupPeerRx(p);
    try {
      if (p.dc) p.dc.close();
    } catch (_) {}
    try {
      if (p.pc) p.pc.close();
    } catch (_) {}
    updateModeBadge();
  }

  function closeAllPeers() {
    for (const pid of Array.from(peersMap.keys())) {
      closePeer(pid);
    }
  }

  async function sendSignal(to, type, data) {
    if (!currentRoom) return;
    try {
      await fetch(`/api/rooms/${encodeURIComponent(currentRoom)}/signal`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: myPeerId, to, type, data }),
      });
    } catch (_) {}
  }

  function syncPeers(peerList) {
    onlinePeers = Array.isArray(peerList) ? peerList : [];
    const activeSet = new Set(onlinePeers);

    // Close peers that left
    for (const pid of Array.from(peersMap.keys())) {
      if (!activeSet.has(pid)) {
        closePeer(pid);
      }
    }

    if (supportsWebRTC) {
      for (const remoteId of getRemotePeerIds()) {
        if (!peersMap.has(remoteId) && myPeerId < remoteId) {
          startPeerConnection(remoteId, true);
        }
      }
    }
    updateModeBadge();
  }

  function attachDataChannel(peerState, dc) {
    peerState.dc = dc;
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = P2P_BUFFER_LOW;

    dc.onopen = () => {
      if (peerState.connectTimer) {
        clearTimeout(peerState.connectTimer);
        peerState.connectTimer = null;
      }
      peerState.state = "open";
      updateModeBadge();
      // Only advertise P2P history when room has explicitly enabled history sync
      if (roomSyncHistory) {
        advertiseP2PHistoryToPeer(peerState);
      }
    };
    dc.onclose = () => {
      cleanupPeerRx(peerState);
      peerState.state = "closed";
      updateModeBadge();
    };
    dc.onerror = () => {
      cleanupPeerRx(peerState);
      peerState.state = "failed";
      updateModeBadge();
    };
    dc.onmessage = (ev) => handleP2PData(peerState, ev.data);
  }

  function startPeerConnection(remoteId, initiator) {
    closePeer(remoteId);
    const pc = new RTCPeerConnection(ICE_CONFIG);
    const peerState = {
      id: remoteId,
      pc,
      dc: null,
      state: "connecting",
      connectTimer: null,
      pendingIce: [],
      rxState: null,
      sendChain: Promise.resolve(),
    };
    // Avoid staying stuck in "connecting" indefinitely behind strict corporate NAT/UDP firewalls
    peerState.connectTimer = setTimeout(() => {
      peerState.connectTimer = null;
      if (peerState.state === "connecting" && (!peerState.dc || peerState.dc.readyState !== "open")) {
        peerState.state = "failed";
        updateModeBadge();
      }
    }, P2P_HANDSHAKE_TIMEOUT_MS);
    peersMap.set(remoteId, peerState);
    updateModeBadge();

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        sendSignal(remoteId, "ice", ev.candidate);
      }
    };

    pc.oniceconnectionstatechange = () => {
      const s = pc.iceConnectionState;
      if (s === "failed" || s === "disconnected" || s === "closed") {
        peerState.state = "failed";
        updateModeBadge();
      }
    };

    pc.ondatachannel = (ev) => {
      attachDataChannel(peerState, ev.channel);
    };

    if (initiator) {
      const dc = pc.createDataChannel("roomdrop", { ordered: true });
      attachDataChannel(peerState, dc);
      pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer).then(() => offer))
        .then((offer) => sendSignal(remoteId, "offer", offer))
        .catch(() => {
          peerState.state = "failed";
          updateModeBadge();
        });
    }

    return peerState;
  }

  async function handleSignalEvent(sig) {
    if (!supportsWebRTC || !sig || sig.to !== myPeerId || !sig.from) return;
    const from = sig.from;

    if (sig.type === "offer") {
      const peerState = startPeerConnection(from, false);
      try {
        await peerState.pc.setRemoteDescription(new RTCSessionDescription(sig.data));
        await flushPendingIce(peerState);
        const answer = await peerState.pc.createAnswer();
        await peerState.pc.setLocalDescription(answer);
        await sendSignal(from, "answer", answer);
      } catch (_) {
        peerState.state = "failed";
        updateModeBadge();
      }
      return;
    }

    const peerState = peersMap.get(from);
    if (!peerState) return;

    if (sig.type === "answer") {
      try {
        await peerState.pc.setRemoteDescription(new RTCSessionDescription(sig.data));
        await flushPendingIce(peerState);
      } catch (_) {
        peerState.state = "failed";
        updateModeBadge();
      }
      return;
    }

    if (sig.type === "ice") {
      if (peerState.pc.remoteDescription) {
        try {
          await peerState.pc.addIceCandidate(new RTCIceCandidate(sig.data));
        } catch (_) {}
      } else {
        peerState.pendingIce.push(sig.data);
      }
    }
  }

  async function flushPendingIce(peerState) {
    while (peerState.pendingIce.length > 0) {
      const cand = peerState.pendingIce.shift();
      try {
        await peerState.pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch (_) {}
    }
  }

  function handleP2PData(peerState, payload) {
    if (typeof payload === "string") {
      let msg;
      try {
        msg = JSON.parse(payload);
      } catch (_) {
        return;
      }

      if (msg.kind === "text") {
        requestedSyncIds.delete(msg.id);
        appendMessage(
          {
            id: msg.id,
            roomId: currentRoom,
            type: "text",
            text: msg.text,
            clientId: msg.clientId,
            senderName: msg.senderName || "",
            createdAt: msg.createdAt || Date.now(),
            via: "p2p",
          },
          !msg.isSync
        );
      } else if (msg.kind === "img_start" || msg.kind === "file_start") {
        peerState.rxState = {
          meta: msg,
          msgType: msg.kind === "file_start" ? "file" : "image",
          chunks: [],
          receivedBytes: 0,
          showProgress: (msg.size || 0) >= 512 * 1024,
        };
        updateRxProgressBar();
      } else if (msg.kind === "transfer_cancel") {
        const rx = peerState.rxState;
        if (rx && rx.meta && rx.meta.id === msg.id) {
          cleanupPeerRx(peerState);
          showToast("对方已取消文件发送");
        }
      } else if (msg.kind === "img_end" || msg.kind === "file_end") {
        const rx = peerState.rxState;
        cleanupPeerRx(peerState);
        if (!rx || !rx.meta || rx.meta.id !== msg.id) return;
        const blob = new Blob(rx.chunks, { type: rx.meta.mimeType || "application/octet-stream" });
        const blobUrl = URL.createObjectURL(blob);
        localBlobUrls.set(rx.meta.id, blobUrl);
        cacheP2PBlobForSync(rx.meta.id, blob);
        requestedSyncIds.delete(rx.meta.id);
        appendMessage(
          {
            id: rx.meta.id,
            roomId: currentRoom,
            type: rx.msgType,
            clientId: rx.meta.clientId,
            senderName: rx.meta.senderName || "",
            fileName: rx.meta.fileName,
            mimeType: rx.meta.mimeType,
            size: rx.meta.size || blob.size,
            imageUrl: rx.msgType === "image" ? blobUrl : "",
            downloadUrl: blobUrl,
            createdAt: rx.meta.createdAt || Date.now(),
            via: "p2p",
          },
          !rx.meta.isSync
        );
      } else if (msg.kind === "sync_index" && Array.isArray(msg.ids)) {
        if (!roomSyncHistory) return;
        const needed = [];
        for (const id of msg.ids) {
          if (id && !messagesMap.has(id) && !requestedSyncIds.has(id)) {
            requestedSyncIds.add(id);
            needed.push(id);
          }
        }
        if (needed.length > 0) {
          enqueuePeerSend(peerState, async () => {
            if (peerState.dc && peerState.dc.readyState === "open") {
              peerState.dc.send(JSON.stringify({ kind: "sync_fetch", ids: needed }));
            }
          }).catch(() => {});
        }
      } else if (msg.kind === "sync_fetch" && Array.isArray(msg.ids)) {
        if (!roomSyncHistory) return;
        sendHistoryItemsToPeer(peerState, msg.ids);
      } else if (msg.kind === "delete" && msg.id) {
        removeMessageEl(msg.id);
      } else if (msg.kind === "clear") {
        clearLocalMessagesOnly();
        showToast("房间已清空");
      }
      return;
    }

    // Binary chunk (image or file)
    if (payload instanceof ArrayBuffer && peerState.rxState) {
      peerState.rxState.chunks.push(payload);
      peerState.rxState.receivedBytes += payload.byteLength;
      if (peerState.rxState.showProgress) {
        updateRxProgressBar();
      }
    }
  }

  function makeCancelledError() {
    const err = new Error("CANCELLED");
    err.cancelled = true;
    return err;
  }

  function waitForDCBuffer(dc, transferCtx) {
    if (transferCtx && transferCtx.cancelled) {
      return Promise.reject(makeCancelledError());
    }
    if (dc.readyState !== "open") {
      return Promise.reject(new Error("P2P 通道已断开"));
    }
    if (dc.bufferedAmount <= P2P_BUFFER_HIGH) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("P2P 发送超时"));
      }, 8000);
      const onLow = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error("P2P 通道已断开"));
      };
      const onCancel = () => {
        cleanup();
        reject(makeCancelledError());
      };
      const cleanup = () => {
        clearTimeout(timer);
        dc.removeEventListener("bufferedamountlow", onLow);
        dc.removeEventListener("close", onClose);
        if (transferCtx) transferCtx.offCancel(onCancel);
      };
      dc.addEventListener("bufferedamountlow", onLow);
      dc.addEventListener("close", onClose);
      if (transferCtx) transferCtx.onCancel(onCancel);
    });
  }

  function enqueuePeerSend(peerState, fn) {
    const next = peerState.sendChain.then(fn, fn);
    peerState.sendChain = next.catch(() => {});
    return next;
  }

  function advertiseP2PHistoryToPeer(peerState) {
    if (!roomSyncHistory) return;
    const p2pIds = getLocalP2PMessageIds();
    if (p2pIds.length === 0) return;
    enqueuePeerSend(peerState, async () => {
      if (peerState.dc && peerState.dc.readyState === "open") {
        peerState.dc.send(JSON.stringify({ kind: "sync_index", ids: p2pIds }));
      }
    }).catch(() => {});
  }

  function advertiseP2PHistoryToAllPeers() {
    if (!roomSyncHistory) return;
    for (const p of getOpenP2PPeers()) {
      advertiseP2PHistoryToPeer(p);
    }
  }

  function getLocalP2PMessageIds() {
    const items = [];
    for (const m of messagesMap.values()) {
      if (m.via === "p2p") {
        if (m.type === "text" || ((m.type === "image" || m.type === "file") && p2pBlobs.has(m.id))) {
          items.push(m);
        }
      }
    }
    items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return items.map((m) => m.id);
  }

  async function streamBlobOverDC(dc, blob, startKind, endKind, meta, onProgress, transferCtx) {
    dc.send(JSON.stringify({ kind: startKind, ...meta }));
    const total = blob.size;
    const sendCancelNotice = () => {
      if (dc.readyState === "open") {
        try {
          dc.send(JSON.stringify({ kind: "transfer_cancel", id: meta.id }));
        } catch (_) {}
      }
    };
    try {
      for (let sliceStart = 0; sliceStart < total; sliceStart += P2P_READ_SLICE_BYTES) {
        if (transferCtx && transferCtx.cancelled) {
          throw makeCancelledError();
        }
        const sliceEnd = Math.min(sliceStart + P2P_READ_SLICE_BYTES, total);
        const buf = await blob.slice(sliceStart, sliceEnd).arrayBuffer();
        for (let off = 0; off < buf.byteLength; off += P2P_CHUNK_BYTES) {
          await waitForDCBuffer(dc, transferCtx);
          const end = Math.min(off + P2P_CHUNK_BYTES, buf.byteLength);
          dc.send(buf.slice(off, end));
          if (onProgress && total > 0) {
            onProgress(Math.round(((sliceStart + end) / total) * 100));
          }
        }
      }
      await waitForDCBuffer(dc, transferCtx);
      dc.send(JSON.stringify({ kind: endKind, id: meta.id }));
      if (onProgress) onProgress(100);
    } catch (err) {
      if (err && err.cancelled) {
        sendCancelNotice();
      }
      throw err;
    }
  }

  function sendHistoryItemsToPeer(peerState, ids) {
    for (const id of ids) {
      const m = messagesMap.get(id);
      if (!m || m.via !== "p2p") continue;
      if (m.type === "text") {
        const payload = JSON.stringify({
          kind: "text",
          id: m.id,
          text: m.text,
          clientId: m.clientId,
          senderName: m.senderName || "",
          createdAt: m.createdAt,
          isSync: true,
        });
        enqueuePeerSend(peerState, async () => {
          if (peerState.dc && peerState.dc.readyState === "open") {
            peerState.dc.send(payload);
          }
        }).catch(() => {});
      } else if (m.type === "image" || m.type === "file") {
        const blob = p2pBlobs.get(m.id);
        if (!blob) continue;
        const startKind = m.type === "file" ? "file_start" : "img_start";
        const endKind = m.type === "file" ? "file_end" : "img_end";
        enqueuePeerSend(peerState, async () => {
          if (!peerState.dc || peerState.dc.readyState !== "open") return;
          await streamBlobOverDC(
            peerState.dc,
            blob,
            startKind,
            endKind,
            {
              id: m.id,
              clientId: m.clientId,
              senderName: m.senderName || "",
              fileName: m.fileName,
              mimeType: m.mimeType,
              size: blob.size,
              createdAt: m.createdAt,
              isSync: true,
            },
            null
          );
        }).catch(() => {});
      }
    }
  }

  function broadcastP2PControl(obj) {
    const payload = JSON.stringify(obj);
    for (const p of getOpenP2PPeers()) {
      enqueuePeerSend(p, async () => {
        if (p.dc && p.dc.readyState === "open") {
          p.dc.send(payload);
        }
      }).catch(() => {});
    }
  }

  async function sendTextOverP2P(text) {
    const peers = getOpenP2PPeers();
    if (!canUseP2P() || peers.length === 0) {
      throw new Error("no p2p");
    }
    const senderName = getMyDisplayName(currentRoom);
    const msg = {
      id: makeRandomId("m-"),
      roomId: currentRoom,
      type: "text",
      text,
      clientId,
      senderName,
      createdAt: Date.now(),
      via: "p2p",
    };
    const payload = JSON.stringify({
      kind: "text",
      id: msg.id,
      text: msg.text,
      clientId: msg.clientId,
      senderName,
      createdAt: msg.createdAt,
    });

    await Promise.all(
      peers.map((p) =>
        enqueuePeerSend(p, async () => {
          if (!p.dc || p.dc.readyState !== "open") {
            throw new Error("P2P 通道关闭");
          }
          p.dc.send(payload);
        })
      )
    );
    return msg;
  }

  async function sendBlobOverP2P(file, msgType, onProgress, transferCtx) {
    const peers = getOpenP2PPeers();
    if (!canUseP2P() || peers.length === 0) {
      throw new Error("no p2p");
    }

    const msgId = makeRandomId(msgType === "file" ? "f-" : "img-");
    const fileName = file.name || (msgType === "file" ? `file-${Date.now()}` : `image-${Date.now()}.png`);
    const mimeType = file.type || (msgType === "file" ? "application/octet-stream" : "image/png");
    const senderName = getMyDisplayName(currentRoom);
    const createdAt = Date.now();
    const startKind = msgType === "file" ? "file_start" : "img_start";
    const endKind = msgType === "file" ? "file_end" : "img_end";

    const progressPerPeer = new Array(peers.length).fill(0);
    const reportProgress = () => {
      const sum = progressPerPeer.reduce((a, b) => a + b, 0);
      const pct = Math.min(100, Math.round(sum / peers.length));
      onProgress(pct);
    };

    await Promise.all(
      peers.map((p, idx) =>
        enqueuePeerSend(p, async () => {
          if (!p.dc || p.dc.readyState !== "open") {
            throw new Error("P2P 通道关闭");
          }
          await streamBlobOverDC(
            p.dc,
            file,
            startKind,
            endKind,
            {
              id: msgId,
              clientId,
              senderName,
              fileName,
              mimeType,
              size: file.size,
              createdAt,
            },
            (pct) => {
              progressPerPeer[idx] = pct;
              reportProgress();
            },
            transferCtx
          );
        })
      )
    );

    const blobUrl = URL.createObjectURL(file);
    localBlobUrls.set(msgId, blobUrl);
    cacheP2PBlobForSync(msgId, file);
    return {
      id: msgId,
      roomId: currentRoom,
      type: msgType,
      clientId,
      senderName,
      fileName,
      mimeType,
      size: file.size,
      imageUrl: msgType === "image" ? blobUrl : "",
      downloadUrl: blobUrl,
      createdAt,
      via: "p2p",
    };
  }

  function shortPeerTag(peerId) {
    if (!peerId) return "";
    const clean = peerId.replace(/^p-/, "");
    return "#" + clean.slice(-4);
  }

  function formatPeerDisplay(info) {
    if (!info) return "未知设备";
    const name = info.name || info.device || "设备";
    const tag = shortPeerTag(info.id);
    if (info.name && info.device && info.name !== info.device) {
      return name;
    }
    return tag ? `${name} (${tag})` : name;
  }

  function showPresenceBanner(type, text) {
    presenceBanner.className = `presence-banner ${type}`;
    presenceBannerText.textContent = text;
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(hidePresenceBanner, 6000);
  }

  function hidePresenceBanner() {
    clearTimeout(bannerTimer);
    presenceBanner.classList.add("hidden");
  }

  function appendSystemNotice(type, text) {
    emptyState.classList.add("hidden");
    const el = document.createElement("div");
    el.className = `sys-notice ${type}`;
    el.dataset.ts = String(Date.now());
    el.textContent = `${formatTime(Date.now())} · ${text}`;
    const stick = isNearBottom();
    messageList.appendChild(el);
    if (stick) scrollToBottom(true);
  }

  // ==================== SSE & Server Sync ====================

  function connectSSE(roomId) {
    if (eventSource) {
      eventSource.close();
    }
    const myName = getMyDisplayName(roomId);
    const url = `/api/rooms/${encodeURIComponent(roomId)}/events?peerId=${encodeURIComponent(myPeerId)}&device=${encodeURIComponent(myDeviceLabel)}&name=${encodeURIComponent(myName)}`;
    const es = new EventSource(url);
    eventSource = es;

    es.addEventListener("init", (e) => {
      if (currentRoom !== roomId) return;
      try {
        const snap = JSON.parse(e.data);
        roomSyncHistory = Boolean(snap.syncHistory);
        updateSyncHistoryUI();
        onlinePeerInfos = Array.isArray(snap.peerInfos) ? snap.peerInfos : [];
        setConnState("online", `${snap.online || 1} 台在线`);
        expiresAt = snap.expiresAt || 0;
        updateTTLDisplay();
        mergeServerMessages(snap.messages || [], roomSyncHistory);
        syncPeers(snap.peers || [myPeerId]);
        if (!peersModal.classList.contains("hidden")) renderPeersList();

        // If EventSource auto-reconnected with a stale URL after a rename, re-sync saved nickname
        const desiredName = getMyDisplayName(roomId);
        const serverSelf = onlinePeerInfos.find((p) => p.id === myPeerId);
        if (serverSelf && serverSelf.name !== desiredName) {
          fetch(`/api/rooms/${encodeURIComponent(roomId)}/rename`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ peerId: myPeerId, name: getSavedRoomNickname(roomId) }),
          }).catch(() => {});
        }
      } catch (_) {}
    });

    es.addEventListener("settings", (e) => {
      if (currentRoom !== roomId) return;
      try {
        const data = JSON.parse(e.data);
        const nextEnabled = Boolean(data.syncHistory);
        const changed = nextEnabled !== roomSyncHistory;
        roomSyncHistory = nextEnabled;
        updateSyncHistoryUI();
        if (changed) {
          if (roomSyncHistory) {
            appendSystemNotice("leave", "🔓 房间已开启历史记录同步");
            syncRoomSnapshot();
            advertiseP2PHistoryToAllPeers();
          } else {
            appendSystemNotice("join", "🔒 房间已关闭历史同步（新加入设备看不到历史记录）");
          }
        }
      } catch (_) {}
    });

    es.addEventListener("presence", (e) => {
      if (currentRoom !== roomId) return;
      try {
        const data = JSON.parse(e.data);
        onlinePeerInfos = Array.isArray(data.peerInfos) ? data.peerInfos : onlinePeerInfos;
        const count = data.online || 1;
        setConnState("online", `${count} 台在线`);
        syncPeers(data.peers || [myPeerId]);
        if (!peersModal.classList.contains("hidden")) renderPeersList();

        if (data.actor && data.actor.id && data.actor.id !== myPeerId) {
          const who = formatPeerDisplay(data.actor);
          if (data.action === "join") {
            const msg = `🔔 新设备加入：${who}（当前 ${count} 台在线）`;
            showPresenceBanner("join", msg);
            appendSystemNotice("join", `🔔 ${who} 加入了房间`);
          } else if (data.action === "leave") {
            const msg = `👋 设备离开：${who}（当前 ${count} 台在线）`;
            showPresenceBanner("leave", msg);
            appendSystemNotice("leave", `${who} 离开了房间`);
          } else if (data.action === "rename") {
            appendSystemNotice("leave", `设备已改名为「${data.actor.name || who}」`);
          }
        }
      } catch (_) {}
    });

    es.addEventListener("signal", (e) => {
      if (currentRoom !== roomId) return;
      try {
        handleSignalEvent(JSON.parse(e.data));
      } catch (_) {}
    });

    es.addEventListener("message", (e) => {
      if (currentRoom !== roomId) return;
      try {
        const data = JSON.parse(e.data);
        if (data.expiresAt) {
          expiresAt = data.expiresAt;
          updateTTLDisplay();
        }
        if (data.message) {
          data.message.via = "relay";
          appendMessage(data.message, true);
        }
      } catch (_) {}
    });

    es.addEventListener("delete", (e) => {
      if (currentRoom !== roomId) return;
      try {
        const data = JSON.parse(e.data);
        if (data.id) {
          removeMessageEl(data.id);
        }
      } catch (_) {}
    });

    es.addEventListener("clear", (e) => {
      if (currentRoom !== roomId) return;
      clearLocalMessagesOnly();
      expiresAt = 0;
      updateTTLDisplay();
      try {
        const data = JSON.parse(e.data);
        showToast(data.reason === "expired" ? "房间超过 2 小时无活动，已自动清空" : "房间已清空");
      } catch (_) {
        showToast("房间已清空");
      }
    });

    es.onerror = () => {
      if (currentRoom !== roomId) return;
      setConnState("offline", "断线重连中...");
    };
  }

  function clearLocalMessagesOnly() {
    revokeAllBlobUrls();
    clearP2PBlobCache();
    requestedSyncIds.clear();
    messagesMap.clear();
    messageList.innerHTML = "";
    emptyState.classList.remove("hidden");
  }

  async function syncRoomSnapshot() {
    if (!currentRoom) return;
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(currentRoom)}`, { cache: "no-store" });
      if (!res.ok) return;
      const snap = await res.json();
      roomSyncHistory = Boolean(snap.syncHistory);
      updateSyncHistoryUI();
      expiresAt = snap.expiresAt || 0;
      updateTTLDisplay();
      mergeServerMessages(snap.messages || [], roomSyncHistory);
    } catch (_) {}
  }

  // Merge server messages without wiping in-memory P2P messages (or live messages when syncHistory is off)
  function mergeServerMessages(serverList, allowPruneRelay = true) {
    if (allowPruneRelay) {
      const serverIds = new Set(serverList.map((m) => m.id));
      for (const [id, m] of Array.from(messagesMap.entries())) {
        if (m.via !== "p2p" && !serverIds.has(id)) {
          removeMessageEl(id);
        }
      }
    }
    const hadAny = messagesMap.size > 0;
    for (const msg of serverList) {
      msg.via = "relay";
      if (!messagesMap.has(msg.id)) {
        appendMessage(msg, false);
      }
    }
    if (messagesMap.size === 0) {
      emptyState.classList.remove("hidden");
    } else if (!hadAny) {
      scrollToBottom(false);
    }
  }

  // ==================== Message Rendering ====================

  function appendMessage(msg, smooth) {
    if (messagesMap.has(msg.id)) return;
    if (!msg.via) msg.via = "relay";
    messagesMap.set(msg.id, msg);
    emptyState.classList.add("hidden");

    const isSelf = msg.clientId === clientId;
    const row = document.createElement("div");
    row.className = "msg-row" + (isSelf ? " self" : "");
    row.dataset.id = msg.id;
    row.dataset.ts = String(msg.createdAt || 0);

    if (!isSelf && msg.senderName) {
      const senderEl = document.createElement("div");
      senderEl.className = "msg-sender";
      senderEl.textContent = msg.senderName;
      row.appendChild(senderEl);
    }

    const card = document.createElement("div");
    card.className = "msg-card";

    if (msg.type === "text") {
      const p = document.createElement("p");
      p.className = "msg-text";
      p.appendChild(renderLinkifiedText(msg.text || ""));
      card.appendChild(p);

      const footer = document.createElement("div");
      footer.className = "msg-footer";
      footer.appendChild(createTimeAndBadge(msg));

      const actions = document.createElement("div");
      actions.className = "msg-actions";

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "action-icon-btn primary";
      copyBtn.innerHTML = ICONS.copy;
      copyBtn.title = "复制文字";
      copyBtn.setAttribute("aria-label", "复制文字");
      copyBtn.addEventListener("click", async () => {
        const ok = await copyToClipboard(msg.text || "");
        if (ok) {
          copyBtn.innerHTML = ICONS.check;
          copyBtn.classList.add("copied");
          showToast("已复制到剪贴板");
          setTimeout(() => {
            copyBtn.innerHTML = ICONS.copy;
            copyBtn.classList.remove("copied");
          }, 1500);
        } else {
          showToast("复制失败，请长按文字手动复制", true);
        }
      });

      actions.appendChild(copyBtn);
      actions.appendChild(createDeleteButton(msg));
      footer.appendChild(actions);
      card.appendChild(footer);
    } else if (msg.type === "image") {
      const wrap = document.createElement("div");
      wrap.className = "msg-image-wrap";

      const info = document.createElement("div");
      info.className = "msg-file-info";
      info.textContent = `${msg.fileName || "image"} · ${formatBytes(msg.size || 0)}`;

      const img = document.createElement("img");
      img.className = "msg-image";
      img.src = msg.imageUrl;
      img.alt = msg.fileName || "图片";
      if (!smooth) {
        img.loading = "lazy";
      }
      img.addEventListener("click", () => openLightbox(msg));
      const shouldStickBottom = smooth || isNearBottom();
      img.addEventListener("load", () => {
        if (shouldStickBottom) scrollToBottom(false);
      });
      img.addEventListener("error", () => {
        info.textContent = `${msg.fileName || "图片"} · 预览加载失败，可点击下方下载原图`;
      });

      wrap.appendChild(img);
      wrap.appendChild(info);
      card.appendChild(wrap);

      const footer = document.createElement("div");
      footer.className = "msg-footer";
      footer.appendChild(createTimeAndBadge(msg));

      const actions = document.createElement("div");
      actions.className = "msg-actions";

      const dlLink = document.createElement("a");
      dlLink.className = "action-icon-btn primary";
      dlLink.href = msg.downloadUrl;
      dlLink.download = msg.fileName || "image";
      dlLink.innerHTML = ICONS.download;
      dlLink.title = "下载原图";
      dlLink.setAttribute("aria-label", "下载原图");

      const zoomBtn = document.createElement("button");
      zoomBtn.type = "button";
      zoomBtn.className = "action-icon-btn";
      zoomBtn.innerHTML = ICONS.zoom;
      zoomBtn.title = "查看大图";
      zoomBtn.setAttribute("aria-label", "查看大图");
      zoomBtn.addEventListener("click", () => openLightbox(msg));

      actions.appendChild(dlLink);
      actions.appendChild(zoomBtn);
      actions.appendChild(createDeleteButton(msg));
      footer.appendChild(actions);
      card.appendChild(footer);
    } else if (msg.type === "file") {
      const fileCard = document.createElement("div");
      fileCard.className = "msg-file-card";

      const extBadge = document.createElement("div");
      extBadge.className = "msg-file-ext";
      extBadge.textContent = extractFileExt(msg.fileName);

      const meta = document.createElement("div");
      meta.className = "msg-file-meta";

      const nameEl = document.createElement("div");
      nameEl.className = "msg-file-name";
      nameEl.textContent = msg.fileName || "未命名文件";

      const sizeEl = document.createElement("div");
      sizeEl.className = "msg-file-size";
      sizeEl.textContent = formatBytes(msg.size || 0);

      meta.appendChild(nameEl);
      meta.appendChild(sizeEl);
      fileCard.appendChild(extBadge);
      fileCard.appendChild(meta);
      card.appendChild(fileCard);

      const footer = document.createElement("div");
      footer.className = "msg-footer";
      footer.appendChild(createTimeAndBadge(msg));

      const actions = document.createElement("div");
      actions.className = "msg-actions";

      const dlLink = document.createElement("a");
      dlLink.className = "action-icon-btn primary";
      dlLink.href = msg.downloadUrl;
      dlLink.download = msg.fileName || "file";
      dlLink.innerHTML = ICONS.download;
      dlLink.title = "下载文件";
      dlLink.setAttribute("aria-label", "下载文件");

      actions.appendChild(dlLink);
      actions.appendChild(createDeleteButton(msg));
      footer.appendChild(actions);
      card.appendChild(footer);
    }

    row.appendChild(card);
    insertRowChronologically(row, msg.createdAt || 0);
    scrollToBottom(smooth);
  }

  function insertRowChronologically(row, ts) {
    const last = messageList.lastElementChild;
    if (!last || Number(last.dataset.ts || 0) <= ts) {
      messageList.appendChild(row);
      return;
    }
    for (const child of messageList.children) {
      if (Number(child.dataset.ts || 0) > ts) {
        messageList.insertBefore(row, child);
        return;
      }
    }
    messageList.appendChild(row);
  }

  function createTimeAndBadge(msg) {
    const timeEl = document.createElement("span");
    timeEl.className = "msg-time";
    timeEl.appendChild(document.createTextNode(formatTime(msg.createdAt)));

    const badge = document.createElement("span");
    const isP2P = msg.via === "p2p";
    badge.className = "via-tag " + (isP2P ? "p2p" : "relay");
    badge.textContent = isP2P ? "⚡P2P" : "☁️中转";
    timeEl.appendChild(badge);
    return timeEl;
  }

  function createDeleteButton(msg) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "action-icon-btn danger";
    btn.innerHTML = ICONS.trash;
    btn.title = "删除";
    btn.setAttribute("aria-label", "删除");
    btn.addEventListener("click", async () => {
      if (msg.via === "p2p") {
        removeMessageEl(msg.id);
        broadcastP2PControl({ kind: "delete", id: msg.id });
        return;
      }
      try {
        const res = await fetch(
          `/api/rooms/${encodeURIComponent(currentRoom)}/messages/${encodeURIComponent(msg.id)}`,
          { method: "DELETE" }
        );
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          showToast(data.error || "删除失败", true);
          return;
        }
        removeMessageEl(msg.id);
      } catch (_) {
        showToast("网络异常，删除失败", true);
      }
    });
    return btn;
  }

  function removeMessageEl(msgId) {
    messagesMap.delete(msgId);
    removeP2PBlobFromCache(msgId);
    requestedSyncIds.delete(msgId);
    const blobUrl = localBlobUrls.get(msgId);
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl);
      localBlobUrls.delete(msgId);
    }
    const el = messageList.querySelector(`[data-id="${CSS.escape(msgId)}"]`);
    if (el) el.remove();
    if (messagesMap.size === 0) {
      emptyState.classList.remove("hidden");
    }
  }

  function renderLinkifiedText(text) {
    const frag = document.createDocumentFragment();
    const urlRegex = /(https?:\/\/[^\s<>"']+)/g;
    let lastIndex = 0;
    let match;
    while ((match = urlRegex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        frag.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }
      const urlStr = match[0];
      const a = document.createElement("a");
      a.href = urlStr;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = urlStr;
      frag.appendChild(a);
      lastIndex = match.index + urlStr.length;
    }
    if (lastIndex < text.length) {
      frag.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
    return frag;
  }

  function isNearBottom() {
    return (
      messagesContainer.scrollHeight -
        messagesContainer.scrollTop -
        messagesContainer.clientHeight <
      140
    );
  }

  function scrollToBottom(smooth) {
    messagesContainer.scrollTo({
      top: messagesContainer.scrollHeight,
      behavior: smooth ? "smooth" : "auto",
    });
  }

  function formatTime(ms) {
    if (!ms) return "";
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function extractFileExt(name) {
    if (!name) return "FILE";
    const idx = name.lastIndexOf(".");
    if (idx <= 0 || idx === name.length - 1) return "FILE";
    return name.slice(idx + 1).slice(0, 5).toUpperCase();
  }

  // ==================== Sending (P2P First -> Server Fallback) ====================

  async function sendText() {
    const text = textInput.value;
    if (!text.trim() || !currentRoom) return;

    // Clear immediately so mobile keyboard does not bounce
    textInput.value = "";
    autoResizeTextarea();
    sendTextBtn.disabled = true;

    try {
      // Try P2P first when all online peers have open DataChannels
      if (canUseP2P()) {
        try {
          const p2pMsg = await sendTextOverP2P(text);
          appendMessage(p2pMsg, true);
          return;
        } catch (_) {
          // Fall back seamlessly to server relay
          updateModeBadge();
        }
      }

      const res = await fetch(`/api/rooms/${encodeURIComponent(currentRoom)}/text`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, clientId, senderName: getMyDisplayName(currentRoom) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (!textInput.value) {
          textInput.value = text;
          autoResizeTextarea();
        }
        showToast(data.error || "发送失败", true);
        return;
      }
      if (data.expiresAt) {
        expiresAt = data.expiresAt;
        updateTTLDisplay();
      }
      if (data.message) {
        data.message.via = "relay";
        appendMessage(data.message, true);
      }
    } catch (_) {
      if (!textInput.value) {
        textInput.value = text;
        autoResizeTextarea();
      }
      showToast("网络异常，发送失败", true);
    } finally {
      sendTextBtn.disabled = false;
    }
  }

  function isLikelyImageFile(file) {
    if (!file) return false;
    const t = (file.type || "").toLowerCase();
    if (t === "image/svg+xml") return false;
    if (t.startsWith("image/")) return true;
    return /\.(jpe?g|png|gif|webp|bmp|avif|heic|heif)$/i.test(file.name || "");
  }

  function createTransferContext() {
    const listeners = new Set();
    return {
      cancelled: false,
      abort: null,
      onCancel(fn) {
        listeners.add(fn);
      },
      offCancel(fn) {
        listeners.delete(fn);
      },
      cancel() {
        if (this.cancelled) return;
        this.cancelled = true;
        if (this.abort) {
          try {
            this.abort();
          } catch (_) {}
        }
        for (const fn of Array.from(listeners)) {
          try {
            fn();
          } catch (_) {}
        }
        listeners.clear();
      },
    };
  }

  async function sendFiles(fileList) {
    if (!currentRoom) return;
    const files = Array.from(fileList || []).filter((f) => f && f.size > 0);
    if (!files.length) return;
    if (activeTransfer) {
      showToast("当前已有传输任务进行中，请先等待或取消", true);
      return;
    }

    const transferCtx = createTransferContext();
    activeTransfer = transferCtx;
    uploadBar.classList.remove("hidden");
    cancelUploadBtn.classList.remove("hidden");

    let p2pCount = 0;
    let relayCount = 0;

    try {
      for (let i = 0; i < files.length; i++) {
        if (transferCtx.cancelled) break;

        const file = files[i];
        const isImg = isLikelyImageFile(file);
        const p2pReady = canUseP2P();

        // Server relay strictly allows images only
        if (!isImg && !p2pReady) {
          showToast("当前为服务器中转模式仅支持图片；全员 ⚡ P2P 直连后可传任意文件", true);
          continue;
        }

        const maxBytes = isImg ? MAX_IMAGE_BYTES : MAX_P2P_FILE_BYTES;
        if (file.size > maxBytes) {
          const limitLabel = isImg ? "20MB" : "200MB";
          showToast(`${file.name || "文件"} 超过 ${limitLabel} 限制`, true);
          continue;
        }

        const idxLabel = files.length > 1 ? ` (${i + 1}/${files.length})` : "";
        let sentViaP2P = false;

        if (p2pReady) {
          uploadBarText.textContent = isImg
            ? `⚡ P2P 直传原图${idxLabel}...`
            : `⚡ P2P 直传 ${file.name || "文件"}${idxLabel}...`;
          uploadBarPct.textContent = "0%";
          uploadFill.style.width = "0%";
          try {
            const p2pMsg = await sendBlobOverP2P(
              file,
              isImg ? "image" : "file",
              (pct) => {
                uploadBarPct.textContent = `${pct}%`;
                uploadFill.style.width = `${pct}%`;
              },
              transferCtx
            );
            appendMessage(p2pMsg, true);
            p2pCount++;
            sentViaP2P = true;
          } catch (err) {
            if (err && err.cancelled) break;
            updateModeBadge();
            if (!isImg) {
              showToast("P2P 中断，普通文件不走服务器中转，请重连后再试", true);
              continue;
            }
            showToast("P2P 中断，图片自动切换服务器中转");
          }
        }

        if (!sentViaP2P && isImg && !transferCtx.cancelled) {
          uploadBarText.textContent = `☁️ 中转上传原图${idxLabel}...`;
          uploadBarPct.textContent = "0%";
          uploadFill.style.width = "0%";
          try {
            const res = await uploadSingleImage(
              file,
              (pct) => {
                uploadBarPct.textContent = `${pct}%`;
                uploadFill.style.width = `${pct}%`;
              },
              transferCtx
            );
            if (res.expiresAt) {
              expiresAt = res.expiresAt;
              updateTTLDisplay();
            }
            if (Array.isArray(res.messages)) {
              for (const m of res.messages) {
                m.via = "relay";
                appendMessage(m, true);
              }
            }
            relayCount++;
          } catch (err) {
            if (err && err.cancelled) break;
            showToast(err.message || "图片上传失败", true);
          }
        }
      }
    } finally {
      activeTransfer = null;
      uploadBar.classList.add("hidden");
      cancelUploadBtn.classList.add("hidden");
    }

    if (transferCtx.cancelled) {
      showToast("已取消上传");
      return;
    }

    const total = p2pCount + relayCount;
    if (total > 0) {
      if (p2pCount > 0 && relayCount === 0) {
        showToast(p2pCount > 1 ? `⚡ P2P 已直传 ${p2pCount} 个项目` : "⚡ P2P 直传完成");
      } else {
        showToast(total > 1 ? `已发送 ${total} 张原图` : "原图已发送");
      }
    }
  }

  function uploadSingleImage(file, onProgress, transferCtx) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      if (transferCtx) {
        transferCtx.abort = () => xhr.abort();
      }
      xhr.open("POST", `/api/rooms/${encodeURIComponent(currentRoom)}/images`);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          onProgress(Math.min(100, Math.round((e.loaded / e.total) * 100)));
        }
      };
      xhr.onload = () => {
        if (transferCtx) transferCtx.abort = null;
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || "{}");
        } catch (_) {}
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress(100);
          resolve(data);
        } else {
          reject(new Error(data.error || `上传失败 (${xhr.status})`));
        }
      };
      xhr.onabort = () => {
        if (transferCtx) transferCtx.abort = null;
        const err = new Error("CANCELLED");
        err.cancelled = true;
        reject(err);
      };
      xhr.onerror = () => {
        if (transferCtx) transferCtx.abort = null;
        reject(new Error("网络异常，上传失败"));
      };

      const fd = new FormData();
      fd.append("clientId", clientId);
      fd.append("senderName", getMyDisplayName(currentRoom));
      const name = file.name || `screenshot-${Date.now()}.png`;
      fd.append("file", file, name);
      xhr.send(fd);
    });
  }

  function autoResizeTextarea() {
    textInput.style.height = "38px";
    const next = Math.min(textInput.scrollHeight, 140);
    textInput.style.height = Math.max(38, next) + "px";
    textInput.style.overflowY = textInput.scrollHeight > 140 ? "auto" : "hidden";
  }

  // ==================== Modals ====================

  function openLightbox(msg) {
    lightboxImg.src = msg.imageUrl;
    lightboxName.textContent = `${msg.fileName || "image"} (${formatBytes(msg.size || 0)})`;
    lightboxDownload.href = msg.downloadUrl;
    lightboxDownload.download = msg.fileName || "image";
    lightbox.classList.remove("hidden");
  }

  function closeLightbox() {
    lightbox.classList.add("hidden");
    lightboxImg.src = "";
  }

  function openQRModal() {
    if (!currentRoom) return;
    const shareUrl = roomShareUrl(currentRoom);
    qrRoomLink.textContent = shareUrl;
    qrImage.src = `/api/qr?text=${encodeURIComponent(shareUrl)}`;
    qrModal.classList.remove("hidden");
  }

  function closeQRModal() {
    qrModal.classList.add("hidden");
  }

  // Online Peers & Nickname Modal
  function openPeersModal() {
    if (!currentRoom) return;
    nicknameInput.value = getSavedRoomNickname(currentRoom);
    nicknameInput.placeholder = `留空默认显示：${myDeviceLabel}`;
    renderPeersList();
    peersModal.classList.remove("hidden");
  }

  function closePeersModal() {
    peersModal.classList.add("hidden");
  }

  function updateSyncHistoryUI() {
    if (privacyLock) {
      privacyLock.textContent = roomSyncHistory ? "🔓" : "🔒";
    }
    if (roomTitleBtn) {
      roomTitleBtn.title = roomSyncHistory
        ? "已开启历史同步（点击房间名修改设置）"
        : "隐私模式：默认不同步历史记录（点击房间名可开启）";
    }
    if (syncHistoryToggle) {
      syncHistoryToggle.checked = roomSyncHistory;
    }
    if (syncHistoryDesc) {
      syncHistoryDesc.textContent = roomSyncHistory
        ? "当前已开启：新加入本房间的设备会自动同步历史文字、图片与 P2P 缓存文件。"
        : "当前已关闭（隐私保护）：新进房间的设备看不到之前的聊天与文件，仅接收加入后的新消息。";
    }
  }

  function openRoomSettingsModal() {
    if (!currentRoom) return;
    roomSettingsTitle.textContent = `房间 ${currentRoom} 设置`;
    updateSyncHistoryUI();
    roomSettingsModal.classList.remove("hidden");
  }

  function closeRoomSettingsModal() {
    roomSettingsModal.classList.add("hidden");
  }

  function renderPeersList() {
    const list = onlinePeerInfos.length
      ? onlinePeerInfos
      : [{ id: myPeerId, name: getMyDisplayName(currentRoom), device: myDeviceLabel }];

    peersModalTitle.textContent = `在线设备 (${list.length})`;
    peersList.innerHTML = "";

    // Put self first
    const sorted = [...list].sort((a, b) => (a.id === myPeerId ? -1 : b.id === myPeerId ? 1 : 0));
    for (const info of sorted) {
      const isSelf = info.id === myPeerId;
      const displayName = info.name || info.device || "未知设备";
      const item = document.createElement("div");
      item.className = "peer-item" + (isSelf ? " self" : "");

      const avatar = document.createElement("div");
      avatar.className = "peer-avatar";
      avatar.textContent = Array.from(displayName)[0] || "设";

      const infoBox = document.createElement("div");
      infoBox.className = "peer-info";

      const nameRow = document.createElement("div");
      nameRow.className = "peer-name-row";

      const nameEl = document.createElement("span");
      nameEl.className = "peer-name";
      nameEl.textContent = displayName;
      nameRow.appendChild(nameEl);

      if (isSelf) {
        const selfTag = document.createElement("span");
        selfTag.className = "peer-self-tag";
        selfTag.textContent = "本机";
        nameRow.appendChild(selfTag);
      }

      const subEl = document.createElement("div");
      subEl.className = "peer-sub";
      subEl.textContent = `${info.device || "设备"} · ${shortPeerTag(info.id)}`;

      infoBox.appendChild(nameRow);
      infoBox.appendChild(subEl);

      item.appendChild(avatar);
      item.appendChild(infoBox);

      if (!isSelf) {
        const peerConn = peersMap.get(info.id);
        const isP2P = Boolean(peerConn && peerConn.dc && peerConn.dc.readyState === "open");
        const connTag = document.createElement("span");
        connTag.className = "peer-conn-tag " + (isP2P ? "p2p" : "relay");
        connTag.textContent = isP2P ? "⚡ P2P" : "☁️ 中转";
        item.appendChild(connTag);
      }

      peersList.appendChild(item);
    }
  }

  // ==================== Events & Mobile Viewport ====================

  joinForm.addEventListener("submit", (e) => {
    e.preventDefault();
    navigateToRoom(roomInput.value);
  });

  randomRoomBtn.addEventListener("click", () => {
    navigateToRoom(randomRoomCode());
  });

  clearRecentBtn.addEventListener("click", () => {
    localStorage.removeItem(RECENT_KEY);
    renderRecentRooms();
  });

  backHomeBtn.addEventListener("click", navigateHome);

  presenceBannerClose.addEventListener("click", hidePresenceBanner);

  cancelUploadBtn.addEventListener("click", () => {
    if (!activeTransfer) return;
    activeTransfer.cancel();
  });

  onlineBtn.addEventListener("click", openPeersModal);

  roomTitleBtn.addEventListener("click", openRoomSettingsModal);

  document.querySelectorAll('[data-close="roomSettingsModal"]').forEach((el) => {
    el.addEventListener("click", closeRoomSettingsModal);
  });

  syncHistoryToggle.addEventListener("change", async () => {
    if (!currentRoom) return;
    const nextVal = syncHistoryToggle.checked;
    syncHistoryToggle.disabled = true;
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(currentRoom)}/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ syncHistory: nextVal }),
      });
      if (!res.ok) {
        syncHistoryToggle.checked = roomSyncHistory;
        showToast("设置保存失败，请重试", true);
        return;
      }
      roomSyncHistory = nextVal;
      updateSyncHistoryUI();
      showToast(nextVal ? "已开启历史记录同步" : "已关闭历史同步（隐私保护）");
      if (nextVal) {
        syncRoomSnapshot();
        advertiseP2PHistoryToAllPeers();
      }
    } catch (_) {
      syncHistoryToggle.checked = roomSyncHistory;
      showToast("网络异常，设置失败", true);
    } finally {
      syncHistoryToggle.disabled = false;
    }
  });

  document.querySelectorAll('[data-close="peersModal"]').forEach((el) => {
    el.addEventListener("click", closePeersModal);
  });

  nicknameForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!currentRoom) return;
    const raw = nicknameInput.value.trim().slice(0, 24);
    saveRoomNickname(currentRoom, raw);
    const effectiveName = getMyDisplayName(currentRoom);

    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(currentRoom)}/rename`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ peerId: myPeerId, name: raw }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (Array.isArray(data.peerInfos) && data.peerInfos.length > 0) {
          onlinePeerInfos = data.peerInfos;
        } else {
          // Local update fallback if SSE is momentarily reconnecting
          const selfItem = onlinePeerInfos.find((p) => p.id === myPeerId);
          if (selfItem) selfItem.name = effectiveName;
        }
        renderPeersList();
        nicknameInput.blur();
        showToast(raw ? `本房间昵称已保存为「${effectiveName}」` : `已恢复默认设备名「${effectiveName}」`);
      } else {
        showToast("保存失败，请重试", true);
      }
    } catch (_) {
      showToast("网络异常，已保存到本机", true);
    }
  });

  copyLinkBtn.addEventListener("click", async () => {
    if (!currentRoom) return;
    const ok = await copyToClipboard(roomShareUrl(currentRoom));
    showToast(ok ? "已复制房间链接，发到另一台设备打开即可" : "复制失败", !ok);
  });

  qrBtn.addEventListener("click", openQRModal);

  qrCopyBtn.addEventListener("click", async () => {
    if (!currentRoom) return;
    const ok = await copyToClipboard(roomShareUrl(currentRoom));
    showToast(ok ? "已复制房间链接" : "复制失败", !ok);
  });

  document.querySelectorAll('[data-close="qrModal"]').forEach((el) => {
    el.addEventListener("click", closeQRModal);
  });

  clearRoomBtn.addEventListener("click", async () => {
    if (!currentRoom) return;
    if (!window.confirm(`确定清空房间「${currentRoom}」中的所有消息和文件吗？`)) {
      return;
    }
    broadcastP2PControl({ kind: "clear" });
    clearLocalMessagesOnly();
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(currentRoom)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        showToast("清空失败", true);
      }
    } catch (_) {
      showToast("网络异常，清空失败", true);
    }
  });

  imageInput.addEventListener("change", () => {
    if (imageInput.files && imageInput.files.length) {
      const selected = Array.from(imageInput.files);
      imageInput.value = "";
      sendFiles(selected);
    }
  });

  pickFileBtn.addEventListener("click", (e) => {
    if (!canUseP2P()) {
      e.preventDefault();
      showToast("当前为服务器中转模式仅支持图片；全员 ⚡ P2P 直连后可传任意文件", true);
    }
  });

  fileInput.addEventListener("change", () => {
    if (fileInput.files && fileInput.files.length) {
      const selected = Array.from(fileInput.files);
      fileInput.value = "";
      sendFiles(selected);
    }
  });

  // Prevent Send button tap from stealing textarea focus
  sendTextBtn.addEventListener("mousedown", (e) => e.preventDefault());
  sendTextBtn.addEventListener("click", sendText);

  let baseViewportHeight = window.innerHeight;
  let vvRaf = 0;

  function syncVisualViewport() {
    if (!currentRoom) return;
    const vv = window.visualViewport;
    const height = vv ? Math.round(vv.height) : window.innerHeight;
    const offsetTop = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;

    if (height > baseViewportHeight) {
      baseViewportHeight = height;
    }

    const wasNearBottom = isNearBottom();
    const kbOpen = baseViewportHeight - height > 110;

    roomView.style.setProperty("--vvh", `${height}px`);
    roomView.style.setProperty("--vv-top", `${offsetTop}px`);
    roomView.classList.toggle("kb-open", kbOpen);

    if (window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
    if (wasNearBottom) {
      scrollToBottom(false);
    }
  }

  function scheduleViewportSync() {
    if (vvRaf) cancelAnimationFrame(vvRaf);
    vvRaf = requestAnimationFrame(() => {
      vvRaf = 0;
      syncVisualViewport();
    });
  }

  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", scheduleViewportSync);
    window.visualViewport.addEventListener("scroll", scheduleViewportSync);
  }
  window.addEventListener("resize", () => {
    if (!window.visualViewport) {
      baseViewportHeight = Math.max(baseViewportHeight, window.innerHeight);
    }
    scheduleViewportSync();
  });
  textInput.addEventListener("blur", () => {
    setTimeout(() => {
      if (currentRoom && window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
      scheduleViewportSync();
    }, 60);
  });

  textInput.addEventListener("input", autoResizeTextarea);

  textInput.addEventListener("keydown", (e) => {
    const isMobile = window.matchMedia("(pointer: coarse)").matches;
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !isMobile) {
      e.preventDefault();
      sendText();
    }
  });

  window.addEventListener("paste", (e) => {
    if (!currentRoom) return;
    const cd = e.clipboardData;
    if (!cd) return;
    const imageFiles = [];
    if (cd.items) {
      for (const item of cd.items) {
        if (item.kind === "file" && (!item.type || item.type.startsWith("image/"))) {
          const f = item.getAsFile();
          if (f && (!f.type || f.type.startsWith("image/"))) imageFiles.push(f);
        }
      }
    }
    if (imageFiles.length === 0 && cd.files && cd.files.length) {
      for (const f of cd.files) {
        if (isLikelyImageFile(f)) imageFiles.push(f);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      sendFiles(imageFiles);
    }
  });

  roomView.addEventListener("dragenter", (e) => {
    if (!currentRoom) return;
    if (e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files")) {
      dragCounter++;
      dropOverlay.classList.remove("hidden");
    }
  });

  roomView.addEventListener("dragover", (e) => {
    if (!currentRoom) return;
    e.preventDefault();
  });

  roomView.addEventListener("dragleave", () => {
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) {
      dropOverlay.classList.add("hidden");
    }
  });

  roomView.addEventListener("drop", (e) => {
    e.preventDefault();
    dragCounter = 0;
    dropOverlay.classList.add("hidden");
    if (!currentRoom || !e.dataTransfer || !e.dataTransfer.files) return;
    const dropped = Array.from(e.dataTransfer.files);
    if (!dropped.length) return;
    if (canUseP2P()) {
      sendFiles(dropped);
      return;
    }
    const imgs = dropped.filter(isLikelyImageFile);
    if (!imgs.length) {
      showToast("当前为服务器中转模式仅支持图片；全员 ⚡ P2P 直连后可拖拽任意文件", true);
      return;
    }
    sendFiles(imgs);
  });

  lightboxClose.addEventListener("click", closeLightbox);
  lightboxStage.addEventListener("click", (e) => {
    if (e.target === lightboxStage) closeLightbox();
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeLightbox();
      closeQRModal();
      closePeersModal();
      closeRoomSettingsModal();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && currentRoom) {
      syncRoomSnapshot();
      if (!eventSource || eventSource.readyState === EventSource.CLOSED) {
        connectSSE(currentRoom);
      }
    }
  });

  window.addEventListener("online", () => {
    if (currentRoom) {
      syncRoomSnapshot();
      connectSSE(currentRoom);
    }
  });

  window.addEventListener("popstate", () => {
    const r = getRoomFromPath();
    if (r) {
      enterRoom(r);
    } else {
      navigateHome();
    }
  });

  // Boot
  const initialRoom = getRoomFromPath();
  if (initialRoom) {
    saveRecentRoom(initialRoom);
    enterRoom(initialRoom);
  } else {
    navigateHome();
  }
})();
