(() => {
  const CLIENT_ID_KEY = "roomdrop_client_id";
  const RECENT_KEY = "roomdrop_recent_rooms";
  const ROOM_NAMES_KEY = "roomdrop_room_names";
  const DEVICE_NAME_KEY = "roomdrop_device_name";
  const DEVICE_FP_KEY = "roomdrop_device_fp";
  const MAX_RECENT = 8;
  const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
  let maxFileBytes = 99 * 1000 * 1000;

  function storageGet(key) {
    try {
      return localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function storageSet(key, val) {
    try {
      localStorage.setItem(key, val);
    } catch (_) {}
  }

  function storageRemove(key) {
    try {
      localStorage.removeItem(key);
    } catch (_) {}
  }

  function makeRandomId(prefix) {
    if (crypto.randomUUID) {
      return prefix + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    }
    return prefix + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  function getClientId() {
    let id = storageGet(CLIENT_ID_KEY);
    if (!id) {
      id = makeRandomId("c-");
      storageSet(CLIENT_ID_KEY, id);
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

  function getWebGLSignature() {
    try {
      const canvas = document.createElement("canvas");
      const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
      if (!gl) return "";
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      if (dbg) {
        const vendor = gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || "";
        const renderer = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || "";
        return `${vendor}|${renderer}`;
      }
      return `${gl.getParameter(gl.VENDOR) || ""}|${gl.getParameter(gl.RENDERER) || ""}`;
    } catch (_) {
      return "";
    }
  }

  function getCanvasSignature() {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 220;
      canvas.height = 40;
      const ctx = canvas.getContext("2d");
      if (!ctx) return "";
      ctx.textBaseline = "top";
      ctx.font = "14px -apple-system, BlinkMacSystemFont, sans-serif";
      ctx.fillStyle = "#1f2937";
      ctx.fillRect(0, 0, 220, 40);
      ctx.fillStyle = "#10b981";
      ctx.fillText("RoomDrop-FP-v1 你好", 6, 8);
      ctx.strokeStyle = "#f59e0b";
      ctx.beginPath();
      ctx.arc(185, 20, 11, 0, Math.PI * 1.5);
      ctx.stroke();
      return canvas.toDataURL();
    } catch (_) {
      return "";
    }
  }

  function fallbackHashHex(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= c + (i & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  }

  async function computeBrowserFingerprint(deviceLabel) {
    let tz = "";
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch (_) {}

    const parts = [
      "rd-fp-v1",
      deviceLabel,
      navigator.platform || "",
      navigator.language || "",
      String(navigator.hardwareConcurrency || 0),
      String(navigator.deviceMemory || 0),
      `${screen.width || 0}x${screen.height || 0}x${screen.colorDepth || 0}`,
      String(Math.round((window.devicePixelRatio || 1) * 100)),
      tz,
      getWebGLSignature(),
      getCanvasSignature(),
    ];
    const raw = parts.join("||");

    try {
      if (crypto && crypto.subtle && typeof TextEncoder !== "undefined") {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
        const bytes = new Uint8Array(digest);
        let hex = "";
        for (let i = 0; i < 8; i++) {
          hex += bytes[i].toString(16).padStart(2, "0");
        }
        return hex;
      }
    } catch (_) {}

    return fallbackHashHex(raw);
  }

  const clientId = getClientId();
  const myPeerId = makeRandomId("p-");
  const myDeviceLabel = detectDeviceLabel();
  let myFingerprint = /^[0-9a-f]{8,64}$/i.test(storageGet(DEVICE_FP_KEY) || "")
    ? (storageGet(DEVICE_FP_KEY) || "").toLowerCase()
    : "";

  const fingerprintReady = computeBrowserFingerprint(myDeviceLabel)
    .then((fp) => {
      if (fp) {
        myFingerprint = fp;
        storageSet(DEVICE_FP_KEY, fp);
        updateSelfFingerprintBadge();
      }
      return myFingerprint;
    })
    .catch(() => myFingerprint);

  let currentRoom = "";
  let roomSyncHistory = false;
  let eventSource = null;
  let expiresAt = 0;
  let serverTimeOffset = 0; // serverTime - Date.now()
  let ttlTimer = null;
  let toastTimer = null;
  let bannerTimer = null;
  let messagesMap = new Map(); // id -> msg
  let onlinePeerInfos = [];
  let activeTransfer = null; // { cancelled: bool, abort: fn | null, cancel: fn }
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
  const selfFingerprintBadge = document.getElementById("selfFingerprintBadge");
  const nicknameForm = document.getElementById("nicknameForm");
  const nicknameInput = document.getElementById("nicknameInput");
  const peersList = document.getElementById("peersList");

  const presenceBanner = document.getElementById("presenceBanner");
  const presenceBannerText = document.getElementById("presenceBannerText");
  const presenceBannerClose = document.getElementById("presenceBannerClose");

  const messagesContainer = document.getElementById("messagesContainer");
  const emptyState = document.getElementById("emptyState");
  const messageList = document.getElementById("messageList");

  const uploadBar = document.getElementById("uploadBar");
  const uploadBarText = document.getElementById("uploadBarText");
  const uploadBarPct = document.getElementById("uploadBarPct");
  const cancelUploadBtn = document.getElementById("cancelUploadBtn");
  const uploadFill = document.getElementById("uploadFill");

  const imageInput = document.getElementById("imageInput");
  const fileInput = document.getElementById("fileInput");
  const textInput = document.getElementById("textInput");
  const sendTextBtn = document.getElementById("sendTextBtn");
  const dropOverlay = document.getElementById("dropOverlay");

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

  function serverNow() {
    return Date.now() + serverTimeOffset;
  }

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

  function loadInitialDeviceName() {
    const direct = (storageGet(DEVICE_NAME_KEY) || "").trim().slice(0, 24);
    if (direct) return direct;
    // Migrate any legacy per-room nickname once so existing users keep their device alias.
    try {
      const legacy = JSON.parse(storageGet(ROOM_NAMES_KEY) || "{}");
      if (legacy && typeof legacy === "object") {
        for (const val of Object.values(legacy)) {
          if (typeof val === "string" && val.trim()) {
            const migrated = val.trim().slice(0, 24);
            storageSet(DEVICE_NAME_KEY, migrated);
            return migrated;
          }
        }
      }
    } catch (_) {}
    return "";
  }

  let activeCustomName = loadInitialDeviceName();

  function getSavedDeviceName() {
    return activeCustomName;
  }

  function saveGlobalDeviceName(name) {
    const cleaned = (name || "").trim().slice(0, 24);
    activeCustomName = cleaned;
    if (cleaned) {
      storageSet(DEVICE_NAME_KEY, cleaned);
    } else {
      storageRemove(DEVICE_NAME_KEY);
    }
  }

  function syncActiveDeviceName(name) {
    const cleaned = (name || "").trim().slice(0, 24);
    const effective = cleaned === myDeviceLabel ? "" : cleaned;
    saveGlobalDeviceName(effective);
    if (nicknameInput && document.activeElement !== nicknameInput && !peersModal.classList.contains("hidden")) {
      nicknameInput.value = effective;
    }
  }

  function updateSelfFingerprintBadge() {
    if (!selfFingerprintBadge) return;
    const tag = shortPeerTag(myFingerprint);
    selfFingerprintBadge.textContent = tag ? `${myDeviceLabel} · ${tag}` : myDeviceLabel;
  }

  function getMyDisplayName() {
    return activeCustomName || myDeviceLabel;
  }

  function getMyMessageSenderName() {
    if (activeCustomName) return activeCustomName;
    const tag = shortPeerTag(myFingerprint);
    return tag ? `${myDeviceLabel} (${tag})` : myDeviceLabel;
  }

  function getRecentRooms() {
    try {
      const list = JSON.parse(storageGet(RECENT_KEY) || "[]");
      return Array.isArray(list) ? list : [];
    } catch (_) {
      return [];
    }
  }

  function saveRecentRoom(roomId) {
    const list = getRecentRooms().filter((r) => r !== roomId);
    list.unshift(roomId);
    storageSet(RECENT_KEY, JSON.stringify(list.slice(0, MAX_RECENT)));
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

  function navigateHome() {
    leaveRoom();
    document.body.classList.remove("in-room");
    if (window.location.pathname !== "/") {
      history.pushState({}, "", "/");
    }
    document.title = "RoomDrop · 跨网文字图片文件快传";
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
    if (activeTransfer) {
      activeTransfer.cancel();
      activeTransfer = null;
      uploadBar.classList.add("hidden");
      cancelUploadBtn.classList.add("hidden");
    }
    hidePresenceBanner();
    closeRoomSettingsModal();
    closePeersModal();
    currentRoom = "";
    roomSyncHistory = false;
    expiresAt = 0;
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
    ttlText.textContent = "2 小时无活动自动清空";
    syncVisualViewport();

    connectSSE(roomId);
    ttlTimer = setInterval(() => {
      updateTTLDisplay();
      updateFileExpirations();
    }, 1000);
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
    const diff = expiresAt - serverNow();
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

  function isMessageFileExpired(msg) {
    if (!msg || msg.type !== "file") return false;
    if (msg.expired || !msg.downloadUrl) return true;
    if (msg.fileExpiresAt && serverNow() >= msg.fileExpiresAt) return true;
    return false;
  }

  function formatCountdownMS(diffMs) {
    const totalSec = Math.max(0, Math.ceil(diffMs / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(m)}:${pad(s)}`;
  }

  function applyFileExpiredDOM(row, msg) {
    if (!row) return;
    const fileCard = row.querySelector(".msg-file-card");
    if (fileCard) {
      fileCard.classList.add("expired");
    }
    const ttlEl = row.querySelector(".msg-file-ttl");
    if (ttlEl) {
      ttlEl.className = "msg-file-ttl expired";
      ttlEl.textContent = "已过期 · 云端文件已删除";
    }
    const dlLink = row.querySelector(".file-dl-btn");
    if (dlLink) {
      const pill = document.createElement("span");
      pill.className = "expired-pill";
      pill.textContent = "已过期";
      dlLink.replaceWith(pill);
    }
    if (msg) {
      msg.expired = true;
      msg.downloadUrl = "";
    }
  }

  function markFileMessageExpired(msgId) {
    const msg = messagesMap.get(msgId);
    if (!msg || msg.type !== "file") return;
    msg.expired = true;
    msg.downloadUrl = "";
    const row = messageList.querySelector(`[data-id="${CSS.escape(msgId)}"]`);
    applyFileExpiredDOM(row, msg);
  }

  function updateFileExpirations() {
    const now = serverNow();
    for (const msg of messagesMap.values()) {
      if (msg.type !== "file" || msg.expired) continue;
      if (!msg.fileExpiresAt) continue;
      const diff = msg.fileExpiresAt - now;
      if (diff <= 0) {
        markFileMessageExpired(msg.id);
        continue;
      }
      const row = messageList.querySelector(`[data-id="${CSS.escape(msg.id)}"]`);
      if (!row) continue;
      const ttlEl = row.querySelector(".msg-file-ttl");
      if (ttlEl) {
        ttlEl.textContent = `⏱ ${formatCountdownMS(diff)} 后过期`;
        ttlEl.classList.toggle("soon", diff <= 60 * 1000);
      }
    }
  }

  const AVATAR_PALETTE = [
    { bg: "#e0e7ff", fg: "#3730a3" },
    { bg: "#fef3c7", fg: "#92400e" },
    { bg: "#fce7f3", fg: "#9d174d" },
    { bg: "#e0f2fe", fg: "#075985" },
    { bg: "#f3e8ff", fg: "#6b21a8" },
    { bg: "#ccfbf1", fg: "#115e59" },
    { bg: "#ffedd5", fg: "#9a3412" },
    { bg: "#ecfccb", fg: "#3f6212" },
  ];

  function peerAvatarColor(seed) {
    if (!seed) return AVATAR_PALETTE[0];
    let h = 0;
    for (let i = 0; i < seed.length; i++) {
      h = (h * 31 + seed.charCodeAt(i)) >>> 0;
    }
    return AVATAR_PALETTE[h % AVATAR_PALETTE.length];
  }

  function shortPeerTag(idOrFp) {
    if (!idOrFp) return "";
    const raw = String(idOrFp).trim();
    if (/^[0-9a-f]{8,64}$/i.test(raw)) {
      return "#" + raw.slice(0, 4).toUpperCase();
    }
    const clean = raw.replace(/^p-/, "");
    return "#" + clean.slice(-4).toUpperCase();
  }

  function formatPeerDisplay(info) {
    if (!info) return "未知设备";
    const name = info.name || info.device || "设备";
    const tag = shortPeerTag(info.fingerprint || info.id);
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

  function applySnapshotMeta(snap) {
    if (snap.serverTime) {
      serverTimeOffset = snap.serverTime - Date.now();
    }
    if (snap.maxFileBytes && snap.maxFileBytes > 0) {
      maxFileBytes = snap.maxFileBytes;
    }
  }

  async function connectSSE(roomId) {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    await fingerprintReady;
    if (currentRoom !== roomId) return;

    const myName = getMyDisplayName();
    const params = new URLSearchParams({
      peerId: myPeerId,
      device: myDeviceLabel,
      name: myName,
    });
    if (myFingerprint) {
      params.set("fp", myFingerprint);
    }
    const url = `/api/rooms/${encodeURIComponent(roomId)}/events?${params.toString()}`;
    const es = new EventSource(url);
    eventSource = es;

    es.addEventListener("init", (e) => {
      if (currentRoom !== roomId) return;
      try {
        const snap = JSON.parse(e.data);
        applySnapshotMeta(snap);
        roomSyncHistory = Boolean(snap.syncHistory);
        updateSyncHistoryUI();
        onlinePeerInfos = Array.isArray(snap.peerInfos) ? snap.peerInfos : [];
        setConnState("online", `${snap.online || 1} 台在线`);
        expiresAt = snap.expiresAt || 0;
        updateTTLDisplay();
        mergeServerMessages(snap.messages || [], roomSyncHistory);
        updateFileExpirations();

        // Adopt server-cached alias for this browser fingerprint (works even in incognito)
        const serverSelf = onlinePeerInfos.find((p) => p.id === myPeerId);
        if (serverSelf && serverSelf.name) {
          if (serverSelf.name !== serverSelf.device) {
            syncActiveDeviceName(serverSelf.name);
          } else if (activeCustomName) {
            // Alias was cleared remotely
            syncActiveDeviceName("");
          }
        }
        if (!peersModal.classList.contains("hidden")) renderPeersList();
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
        if (!peersModal.classList.contains("hidden")) renderPeersList();

        if (data.actor && data.actor.id) {
          const isSelfActor =
            data.actor.id === myPeerId || (myFingerprint && data.actor.fingerprint === myFingerprint);
          if (data.action === "rename" && isSelfActor) {
            const nextAlias =
              data.actor.name && data.actor.name !== data.actor.device ? data.actor.name : "";
            syncActiveDeviceName(nextAlias);
            if (!peersModal.classList.contains("hidden")) renderPeersList();
          } else if (data.actor.id !== myPeerId) {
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
        }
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
          appendMessage(data.message, true);
        }
      } catch (_) {}
    });

    es.addEventListener("file_expired", (e) => {
      if (currentRoom !== roomId) return;
      try {
        const data = JSON.parse(e.data);
        const ids = Array.isArray(data.ids) ? data.ids : data.id ? [data.id] : [];
        for (const id of ids) {
          markFileMessageExpired(id);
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
      applySnapshotMeta(snap);
      roomSyncHistory = Boolean(snap.syncHistory);
      updateSyncHistoryUI();
      expiresAt = snap.expiresAt || 0;
      updateTTLDisplay();
      mergeServerMessages(snap.messages || [], roomSyncHistory);
      updateFileExpirations();
    } catch (_) {}
  }

  function mergeServerMessages(serverList, allowPrune = true) {
    if (allowPrune) {
      const serverIds = new Set(serverList.map((m) => m.id));
      for (const id of Array.from(messagesMap.keys())) {
        if (!serverIds.has(id)) {
          removeMessageEl(id);
        }
      }
    }
    const hadAny = messagesMap.size > 0;
    for (const msg of serverList) {
      if (!messagesMap.has(msg.id)) {
        appendMessage(msg, false);
      } else if (msg.type === "file" && msg.expired) {
        markFileMessageExpired(msg.id);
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
    if (messagesMap.has(msg.id)) {
      if (msg.type === "file" && msg.expired) {
        markFileMessageExpired(msg.id);
      }
      return;
    }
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
      const expired = isMessageFileExpired(msg);
      if (expired) {
        msg.expired = true;
        msg.downloadUrl = "";
      }

      const fileCard = document.createElement("div");
      fileCard.className = "msg-file-card" + (expired ? " expired" : "");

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

      const bytesSpan = document.createElement("span");
      bytesSpan.textContent = formatBytes(msg.size || 0);
      sizeEl.appendChild(bytesSpan);

      const ttlEl = document.createElement("span");
      if (expired) {
        ttlEl.className = "msg-file-ttl expired";
        ttlEl.textContent = "已过期 · 云端文件已删除";
      } else {
        const diff = msg.fileExpiresAt ? msg.fileExpiresAt - serverNow() : 0;
        ttlEl.className = "msg-file-ttl" + (diff <= 60 * 1000 ? " soon" : "");
        ttlEl.textContent = msg.fileExpiresAt ? `⏱ ${formatCountdownMS(diff)} 后过期` : "⏱ 10:00 后过期";
      }
      sizeEl.appendChild(ttlEl);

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

      if (expired) {
        const pill = document.createElement("span");
        pill.className = "expired-pill";
        pill.textContent = "已过期";
        actions.appendChild(pill);
      } else {
        const dlLink = document.createElement("a");
        dlLink.className = "action-icon-btn primary file-dl-btn";
        dlLink.href = msg.downloadUrl;
        dlLink.download = msg.fileName || "file";
        dlLink.innerHTML = ICONS.download;
        dlLink.title = "下载文件";
        dlLink.setAttribute("aria-label", "下载文件");
        dlLink.addEventListener("click", (e) => {
          if (isMessageFileExpired(msg)) {
            e.preventDefault();
            markFileMessageExpired(msg.id);
            showToast("该文件已过期并已从云端自动删除", true);
          }
        });
        actions.appendChild(dlLink);
      }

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
    badge.className = "via-tag relay";
    badge.textContent = "☁️中继";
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

  // ==================== Sending (Server Relay) ====================

  async function sendText() {
    const text = textInput.value;
    if (!text.trim() || !currentRoom) return;

    // Clear immediately so mobile keyboard does not bounce
    textInput.value = "";
    autoResizeTextarea();
    sendTextBtn.disabled = true;

    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(currentRoom)}/text`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, clientId, senderName: getMyMessageSenderName() }),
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
    return {
      cancelled: false,
      abort: null,
      cancel() {
        if (this.cancelled) return;
        this.cancelled = true;
        if (this.abort) {
          try {
            this.abort();
          } catch (_) {}
        }
      },
    };
  }

  async function sendFiles(fileList, forceAsFile = false) {
    if (!currentRoom) return;
    const files = Array.from(fileList || []).filter((f) => f && f.size > 0);
    if (!files.length) return;
    if (activeTransfer) {
      showToast("当前已有上传任务进行中，请先等待或取消", true);
      return;
    }

    const transferCtx = createTransferContext();
    activeTransfer = transferCtx;
    uploadBar.classList.remove("hidden");
    cancelUploadBtn.classList.remove("hidden");

    let imgCount = 0;
    let fileCount = 0;

    try {
      for (let i = 0; i < files.length; i++) {
        if (transferCtx.cancelled) break;

        const file = files[i];
        const uploadAsImage = !forceAsFile && isLikelyImageFile(file) && file.size <= MAX_IMAGE_BYTES;
        const idxLabel = files.length > 1 ? ` (${i + 1}/${files.length})` : "";

        if (uploadAsImage) {
          uploadBarText.textContent = `☁️ 正在上传原图${idxLabel}...`;
          uploadBarPct.textContent = "0%";
          uploadFill.style.width = "0%";
          try {
            const res = await uploadMultipart(
              `/api/rooms/${encodeURIComponent(currentRoom)}/images`,
              file,
              file.name || `screenshot-${Date.now()}.png`,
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
                appendMessage(m, true);
              }
            }
            imgCount++;
          } catch (err) {
            if (err && err.cancelled) break;
            showToast(err.message || "图片上传失败", true);
          }
          continue;
        }

        if (file.size > maxFileBytes) {
          const limitMB = Math.floor(maxFileBytes / 1000000);
          showToast(`${file.name || "文件"} 超过 ${limitMB}MB 限制`, true);
          continue;
        }

        uploadBarText.textContent = `☁️ 正在上传文件 ${file.name || ""}${idxLabel}...`;
        uploadBarPct.textContent = "0%";
        uploadFill.style.width = "0%";
        try {
          const res = await uploadMultipart(
            `/api/rooms/${encodeURIComponent(currentRoom)}/files`,
            file,
            file.name || `file-${Date.now()}`,
            (pct) => {
              uploadBarPct.textContent = `${pct}%`;
              uploadFill.style.width = `${pct}%`;
            },
            transferCtx
          );
          if (res.serverTime) {
            serverTimeOffset = res.serverTime - Date.now();
          }
          if (res.expiresAt) {
            expiresAt = res.expiresAt;
            updateTTLDisplay();
          }
          if (Array.isArray(res.messages)) {
            for (const m of res.messages) {
              appendMessage(m, true);
            }
          }
          fileCount++;
        } catch (err) {
          if (err && err.cancelled) break;
          showToast(err.message || "文件上传失败", true);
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

    const total = imgCount + fileCount;
    if (total > 0) {
      if (fileCount > 0 && imgCount === 0) {
        showToast(fileCount > 1 ? `已上传 ${fileCount} 个文件（10 分钟后自动清理）` : "文件已上传（10 分钟后自动清理）");
      } else if (imgCount > 0 && fileCount === 0) {
        showToast(imgCount > 1 ? `已发送 ${imgCount} 张原图` : "原图已发送");
      } else {
        showToast(`已上传 ${total} 个项目`);
      }
    }
  }

  function uploadMultipart(endpoint, file, fallbackName, onProgress, transferCtx) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      if (transferCtx) {
        transferCtx.abort = () => xhr.abort();
      }
      xhr.open("POST", endpoint);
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
      // Always append metadata fields before file so server MultipartReader streams cleanly
      fd.append("clientId", clientId);
      fd.append("senderName", getMyMessageSenderName());
      fd.append("file", file, fallbackName);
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
  let editingRemarkPeerId = "";

  function openPeersModal() {
    if (!currentRoom) return;
    editingRemarkPeerId = "";
    updateSelfFingerprintBadge();
    nicknameInput.value = getSavedDeviceName();
    nicknameInput.placeholder = `留空默认显示：${myDeviceLabel}`;
    renderPeersList();
    peersModal.classList.remove("hidden");
  }

  function closePeersModal() {
    editingRemarkPeerId = "";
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
        ? "当前已开启：新加入本房间的设备会自动同步历史文字、图片与文件记录。"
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

  async function submitPeerRename(targetInfo, rawName) {
    if (!currentRoom || !targetInfo) return false;
    const cleaned = (rawName || "").trim().slice(0, 24);
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(currentRoom)}/rename`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          peerId: targetInfo.id,
          fingerprint: targetInfo.fingerprint || "",
          name: cleaned,
        }),
      });
      if (!res.ok) {
        showToast("保存备注失败，请重试", true);
        return false;
      }
      const data = await res.json().catch(() => ({}));
      if (Array.isArray(data.peerInfos) && data.peerInfos.length > 0) {
        onlinePeerInfos = data.peerInfos;
      }
      editingRemarkPeerId = "";
      renderPeersList();
      const shown = cleaned || targetInfo.device || "默认设备名";
      showToast(cleaned ? `已记住设备备注「${shown}」` : `已清除备注，恢复「${shown}」`);
      return true;
    } catch (_) {
      showToast("网络异常，保存备注失败", true);
      return false;
    }
  }

  function renderPeersList() {
    const list = onlinePeerInfos.length
      ? onlinePeerInfos
      : [{ id: myPeerId, fingerprint: myFingerprint, name: getMyDisplayName(), device: myDeviceLabel }];

    peersModalTitle.textContent = `在线设备 (${list.length})`;
    peersList.innerHTML = "";

    // Put self first
    const sorted = [...list].sort((a, b) => (a.id === myPeerId ? -1 : b.id === myPeerId ? 1 : 0));
    for (const info of sorted) {
      const isSelf = info.id === myPeerId;
      const displayName = info.name || info.device || "未知设备";
      const fpTag = shortPeerTag(info.fingerprint || info.id);
      const item = document.createElement("div");
      item.className = "peer-item" + (isSelf ? " self" : "");

      const avatar = document.createElement("div");
      avatar.className = "peer-avatar";
      avatar.textContent = Array.from(displayName)[0] || "设";
      if (!isSelf) {
        const pal = peerAvatarColor(info.fingerprint || info.id);
        avatar.style.background = pal.bg;
        avatar.style.color = pal.fg;
      }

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
      subEl.textContent = `${info.device || "设备"} · ${fpTag}`;

      infoBox.appendChild(nameRow);
      infoBox.appendChild(subEl);

      item.appendChild(avatar);
      item.appendChild(infoBox);

      if (!isSelf) {
        const actions = document.createElement("div");
        actions.className = "peer-actions";

        const remarkBtn = document.createElement("button");
        remarkBtn.type = "button";
        remarkBtn.className = "peer-remark-btn";
        remarkBtn.textContent = editingRemarkPeerId === info.id ? "取消" : "备注";
        remarkBtn.title = "为这台设备的浏览器指纹设置备注名";
        remarkBtn.addEventListener("click", () => {
          editingRemarkPeerId = editingRemarkPeerId === info.id ? "" : info.id;
          renderPeersList();
        });
        actions.appendChild(remarkBtn);
        item.appendChild(actions);

        if (editingRemarkPeerId === info.id) {
          const form = document.createElement("form");
          form.className = "peer-remark-form";
          const input = document.createElement("input");
          input.type = "text";
          input.className = "peer-remark-input";
          input.maxLength = 24;
          input.autocomplete = "off";
          input.placeholder = `给 ${info.device || "此设备"} 备注（留空清除）`;
          input.value = info.name && info.name !== info.device ? info.name : "";

          const saveBtn = document.createElement("button");
          saveBtn.type = "submit";
          saveBtn.className = "btn btn-primary btn-sm";
          saveBtn.textContent = "保存";

          form.addEventListener("submit", async (e) => {
            e.preventDefault();
            saveBtn.disabled = true;
            await submitPeerRename(info, input.value);
            saveBtn.disabled = false;
          });
          input.addEventListener("keydown", (e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              editingRemarkPeerId = "";
              renderPeersList();
            }
          });

          form.appendChild(input);
          form.appendChild(saveBtn);
          item.appendChild(form);
          requestAnimationFrame(() => input.focus());
        }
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
    storageRemove(RECENT_KEY);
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
      const alreadySyncedBySSE = roomSyncHistory === nextVal;
      roomSyncHistory = nextVal;
      updateSyncHistoryUI();
      showToast(nextVal ? "已开启历史记录同步" : "已关闭历史同步（隐私保护）");
      if (nextVal && !alreadySyncedBySSE) {
        syncRoomSnapshot();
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
    await fingerprintReady;
    const raw = nicknameInput.value.trim().slice(0, 24);
    saveGlobalDeviceName(raw);
    const effectiveName = getMyDisplayName();

    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(currentRoom)}/rename`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ peerId: myPeerId, fingerprint: myFingerprint, name: raw }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (Array.isArray(data.peerInfos) && data.peerInfos.length > 0) {
          onlinePeerInfos = data.peerInfos;
        } else {
          const selfItem = onlinePeerInfos.find((p) => p.id === myPeerId);
          if (selfItem) selfItem.name = effectiveName;
        }
        renderPeersList();
        nicknameInput.blur();
        showToast(raw ? `设备名已全局保存为「${effectiveName}」` : `已恢复默认设备名「${effectiveName}」`);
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
      sendFiles(selected, false);
    }
  });

  fileInput.addEventListener("change", () => {
    if (fileInput.files && fileInput.files.length) {
      const selected = Array.from(fileInput.files);
      fileInput.value = "";
      sendFiles(selected, true);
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
    const pastedFiles = [];
    if (cd.items) {
      for (const item of cd.items) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f && f.size > 0) pastedFiles.push(f);
        }
      }
    }
    if (pastedFiles.length === 0 && cd.files && cd.files.length) {
      for (const f of cd.files) {
        if (f && f.size > 0) pastedFiles.push(f);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      sendFiles(pastedFiles, false);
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
    sendFiles(dropped, false);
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
      updateFileExpirations();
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
