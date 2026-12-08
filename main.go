package main

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

//go:embed web/*
var webFS embed.FS

type rateLimiter struct {
	mu      sync.Mutex
	buckets map[string]*tokenBucket
}

type tokenBucket struct {
	tokens float64
	last   time.Time
}

func newRateLimiter() *rateLimiter {
	return &rateLimiter{buckets: make(map[string]*tokenBucket)}
}

func (rl *rateLimiter) Allow(ip string) bool {
	return rl.AllowWithLimit(ip, 2.0, 30.0)
}

func (rl *rateLimiter) AllowWithLimit(ip string, ratePerSec, burst float64) bool {
	now := time.Now()
	rl.mu.Lock()
	defer rl.mu.Unlock()

	// Periodically prune old entries
	if len(rl.buckets) > 2000 {
		for k, b := range rl.buckets {
			if now.Sub(b.last) > 5*time.Minute {
				delete(rl.buckets, k)
			}
		}
	}

	b, ok := rl.buckets[ip]
	if !ok {
		rl.buckets[ip] = &tokenBucket{tokens: burst - 1, last: now}
		return true
	}
	elapsed := now.Sub(b.last).Seconds()
	b.tokens += elapsed * ratePerSec
	if b.tokens > burst {
		b.tokens = burst
	}
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens -= 1
	return true
}

type Server struct {
	store         *Store
	hub           *Hub
	bark          *BarkNotifier
	limiter       *rateLimiter
	signalLimiter *rateLimiter
	uploadSem     chan struct{}
	indexHTML     []byte
	staticSub     fs.FS
	staticFS      http.Handler
}

func NewServer(store *Store, hub *Hub) (*Server, error) {
	return NewServerWithBark(store, hub, nil)
}

func NewServerWithBark(store *Store, hub *Hub, bark *BarkNotifier) (*Server, error) {
	sub, err := fs.Sub(webFS, "web")
	if err != nil {
		return nil, err
	}
	indexHTML, err := fs.ReadFile(sub, "index.html")
	if err != nil {
		return nil, err
	}
	if bark != nil {
		store.SetBark(bark)
	}
	return &Server{
		store:         store,
		hub:           hub,
		bark:          bark,
		limiter:       newRateLimiter(),
		signalLimiter: newRateLimiter(),
		uploadSem:     make(chan struct{}, 4),
		indexHTML:     indexHTML,
		staticSub:     sub,
		staticFS:      http.FileServer(http.FS(sub)),
	}, nil
}

func (srv *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("GET /api/qr", srv.handleQR)
	mux.HandleFunc("GET /api/rooms/{roomId}", srv.handleGetRoom)
	mux.HandleFunc("POST /api/rooms/{roomId}/text", srv.handleAddText)
	mux.HandleFunc("POST /api/rooms/{roomId}/images", srv.handleAddImages)
	mux.HandleFunc("GET /api/rooms/{roomId}/files/{msgId}", srv.handleGetFile)
	mux.HandleFunc("DELETE /api/rooms/{roomId}/messages/{msgId}", srv.handleDeleteMessage)
	mux.HandleFunc("DELETE /api/rooms/{roomId}", srv.handleClearRoom)
	mux.HandleFunc("POST /api/rooms/{roomId}/settings", srv.handleRoomSettings)
	mux.HandleFunc("POST /api/rooms/{roomId}/rename", srv.handleRenamePeer)
	mux.HandleFunc("POST /api/rooms/{roomId}/signal", srv.handleSignal)
	mux.HandleFunc("GET /api/rooms/{roomId}/events", srv.handleEvents)

	mux.Handle("GET /static/", http.StripPrefix("/static/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		clean := strings.TrimPrefix(r.URL.Path, "/")
		if clean == "" || strings.HasSuffix(clean, "/") {
			http.NotFound(w, r)
			return
		}
		if fi, err := fs.Stat(srv.staticSub, clean); err != nil || fi.IsDir() {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		srv.staticFS.ServeHTTP(w, r)
	})))

	mux.HandleFunc("GET /r/{roomId}", srv.serveIndex)
	mux.HandleFunc("GET /r/{roomId}/", srv.serveIndex)
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		srv.serveIndex(w, r)
	})

	return securityHeaders(mux)
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

func (srv *Server) serveIndex(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(srv.indexHTML)
}

func (srv *Server) handleQR(w http.ResponseWriter, r *http.Request) {
	text := strings.TrimSpace(r.URL.Query().Get("text"))
	if text == "" {
		writeError(w, http.StatusBadRequest, "missing text")
		return
	}
	svg, err := generateQRSVG(text)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	w.Header().Set("Content-Type", "image/svg+xml; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=86400")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(svg))
}

func (srv *Server) handleGetRoom(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	snap, err := srv.store.GetSnapshot(roomID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (srv *Server) handleAddText(w http.ResponseWriter, r *http.Request) {
	if !srv.limiter.Allow(clientIP(r)) {
		writeError(w, http.StatusTooManyRequests, "操作太频繁，请稍后再试")
		return
	}
	roomID := r.PathValue("roomId")
	r.Body = http.MaxBytesReader(w, r.Body, 256<<10) // 256KB max JSON body

	var req struct {
		Text       string `json:"text"`
		ClientID   string `json:"clientId"`
		SenderName string `json:"senderName"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	msg, expiresAt, err := srv.store.AddText(roomID, req.ClientID, req.SenderName, req.Text)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"message":   msg,
		"expiresAt": expiresAt,
	})
}

func (srv *Server) handleAddImages(w http.ResponseWriter, r *http.Request) {
	if !srv.limiter.Allow(clientIP(r)) {
		writeError(w, http.StatusTooManyRequests, "操作太频繁，请稍后再试")
		return
	}
	// Cap concurrent image uploads to protect 1GB VPS RAM & I/O
	select {
	case srv.uploadSem <- struct{}{}:
		defer func() { <-srv.uploadSem }()
	case <-r.Context().Done():
		return
	}
	roomID := r.PathValue("roomId")
	maxBody := srv.store.cfg.MaxImageBytes + (5 << 20)
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)

	if err := r.ParseMultipartForm(4 << 20); err != nil {
		log.Printf("[upload] room=%s parse multipart failed: %v", roomID, err)
		writeError(w, http.StatusRequestEntityTooLarge, "上传图片超过大小限制（单次最大 20MB）")
		return
	}
	defer func() {
		if r.MultipartForm != nil {
			_ = r.MultipartForm.RemoveAll()
		}
	}()

	clientID := r.FormValue("clientId")
	senderName := r.FormValue("senderName")
	files := r.MultipartForm.File["files"]
	if len(files) == 0 {
		files = r.MultipartForm.File["file"]
	}
	if len(files) == 0 {
		log.Printf("[upload] room=%s no file field in form", roomID)
		writeError(w, http.StatusBadRequest, "请选择要上传的图片")
		return
	}

	var uploaded []Message
	var lastExpiresAt int64
	for _, fh := range files {
		f, err := fh.Open()
		if err != nil {
			log.Printf("[upload] room=%s open file %q failed: %v", roomID, fh.Filename, err)
			writeError(w, http.StatusBadRequest, "读取图片失败")
			return
		}
		msg, expiresAt, err := srv.store.AddImage(roomID, clientID, senderName, fh.Filename, f)
		_ = f.Close()
		if err != nil {
			log.Printf("[upload] room=%s file=%q size=%d rejected: %v", roomID, fh.Filename, fh.Size, err)
			status := http.StatusBadRequest
			if errors.Is(err, errImageTooLarge) {
				status = http.StatusRequestEntityTooLarge
			}
			writeError(w, status, err.Error())
			return
		}
		log.Printf("[upload] room=%s file=%q size=%d ok id=%s", roomID, msg.FileName, msg.Size, msg.ID)
		uploaded = append(uploaded, msg)
		lastExpiresAt = expiresAt
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"messages":  uploaded,
		"expiresAt": lastExpiresAt,
	})
}

type plainReadSeeker struct {
	rs io.ReadSeeker
}

func (p plainReadSeeker) Read(b []byte) (int, error) {
	return p.rs.Read(b)
}

func (p plainReadSeeker) Seek(offset int64, whence int) (int64, error) {
	return p.rs.Seek(offset, whence)
}

func (srv *Server) handleGetFile(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	msgID := r.PathValue("msgId")

	filePath, fileName, mimeType, err := srv.store.GetImageFile(roomID, msgID)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}

	f, err := os.Open(filePath)
	if err != nil {
		writeError(w, http.StatusNotFound, errMessageNotFound.Error())
		return
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil || fi.IsDir() {
		writeError(w, http.StatusNotFound, errMessageNotFound.Error())
		return
	}

	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Cache-Control", "private, max-age=7200")
	if r.URL.Query().Get("download") == "1" {
		cd := mime.FormatMediaType("attachment", map[string]string{"filename": fileName})
		if cd == "" {
			cd = fmt.Sprintf(`attachment; filename="image"; filename*=UTF-8''%s`, url.PathEscape(fileName))
		}
		w.Header().Set("Content-Disposition", cd)
	}
	// Wrap *os.File in plainReadSeeker to bypass sendfile(2), avoiding truncation in sandboxed/overlay environments
	http.ServeContent(w, r, fileName, fi.ModTime(), plainReadSeeker{rs: f})
}

func (srv *Server) handleDeleteMessage(w http.ResponseWriter, r *http.Request) {
	if !srv.limiter.Allow(clientIP(r)) {
		writeError(w, http.StatusTooManyRequests, "操作太频繁，请稍后再试")
		return
	}
	roomID := r.PathValue("roomId")
	msgID := r.PathValue("msgId")
	if err := srv.store.DeleteMessage(roomID, msgID); err != nil {
		if errors.Is(err, errMessageNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (srv *Server) handleClearRoom(w http.ResponseWriter, r *http.Request) {
	if !srv.limiter.Allow(clientIP(r)) {
		writeError(w, http.StatusTooManyRequests, "操作太频繁，请稍后再试")
		return
	}
	roomID := r.PathValue("roomId")
	if err := srv.store.ClearRoom(roomID); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (srv *Server) handleRoomSettings(w http.ResponseWriter, r *http.Request) {
	if !srv.limiter.Allow(clientIP(r)) {
		writeError(w, http.StatusTooManyRequests, "操作太频繁，请稍后再试")
		return
	}
	roomID := r.PathValue("roomId")
	r.Body = http.MaxBytesReader(w, r.Body, 4<<10)

	var req struct {
		SyncHistory bool `json:"syncHistory"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	enabled, err := srv.store.SetSyncHistory(roomID, req.SyncHistory)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"syncHistory": enabled,
	})
}

func (srv *Server) handleRenamePeer(w http.ResponseWriter, r *http.Request) {
	if !srv.limiter.Allow(clientIP(r)) {
		writeError(w, http.StatusTooManyRequests, "操作太频繁，请稍后再试")
		return
	}
	roomID, err := normalizeRoomID(r.PathValue("roomId"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4<<10)

	var req struct {
		PeerID string `json:"peerId"`
		Name   string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	peerID := sanitizeClientID(req.PeerID)
	name := sanitizeOptionalName(req.Name)
	if peerID == "" {
		writeError(w, http.StatusBadRequest, "缺少 peerId")
		return
	}

	key := roomKeyFor(roomID)
	peers, peerInfos, actor, ok := srv.hub.UpdatePeerName(key, peerID, name)
	if ok {
		srv.hub.Broadcast(key, "presence", map[string]any{
			"online":    len(peers),
			"peers":     peers,
			"peerInfos": peerInfos,
			"action":    "rename",
			"actor":     actor,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"updated":   ok,
		"name":      actor.Name,
		"peerInfos": peerInfos,
	})
}

func (srv *Server) handleSignal(w http.ResponseWriter, r *http.Request) {
	if !srv.signalLimiter.AllowWithLimit(clientIP(r), 20.0, 120.0) {
		writeError(w, http.StatusTooManyRequests, "信令请求过于频繁")
		return
	}
	roomID, err := normalizeRoomID(r.PathValue("roomId"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)

	var req struct {
		From string          `json:"from"`
		To   string          `json:"to"`
		Type string          `json:"type"`
		Data json.RawMessage `json:"data"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "信令格式错误")
		return
	}
	req.From = sanitizeClientID(req.From)
	req.To = sanitizeClientID(req.To)
	if req.From == "" || req.To == "" || req.Type == "" {
		writeError(w, http.StatusBadRequest, "缺少必要信令字段")
		return
	}
	switch req.Type {
	case "offer", "answer", "ice":
	default:
		writeError(w, http.StatusBadRequest, "不支持的信令类型")
		return
	}

	key := roomKeyFor(roomID)
	delivered := srv.hub.SendToPeer(key, req.To, "signal", map[string]any{
		"from": req.From,
		"to":   req.To,
		"type": req.Type,
		"data": req.Data,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "delivered": delivered})
}

func (srv *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	roomID, err := normalizeRoomID(r.PathValue("roomId"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}

	peerID := sanitizeClientID(r.URL.Query().Get("peerId"))
	if peerID == "" {
		peerID = "p-" + newID()[:12]
	}
	device := sanitizeDeviceLabel(r.URL.Query().Get("device"))
	name := sanitizeOptionalName(r.URL.Query().Get("name"))
	if name == "" {
		name = device
	}

	key := roomKeyFor(roomID)
	wasEmpty := srv.hub.OnlineCount(key) == 0 && !srv.store.RoomExists(roomID)
	actor := PeerInfo{ID: peerID, Name: name, Device: device}
	client, peers, peerInfos := srv.hub.Subscribe(key, peerID, name, device)
	if srv.bark != nil {
		ip := clientIP(r)
		if wasEmpty {
			body := fmt.Sprintf("房间：%s\n设备：%s\n来源 IP：%s", roomID, name, ip)
			srv.bark.Notify("create", "RoomDrop · 新建房间", body, roomID)
		} else if len(peers) >= 2 {
			body := fmt.Sprintf("房间：%s\n新设备：%s\n当前在线：%d 台\n来源 IP：%s", roomID, name, len(peers), ip)
			srv.bark.Notify("join", "RoomDrop · 新设备加入", body, roomID)
		}
	}
	defer func() {
		remaining, remainingInfos, leaveActor := srv.hub.Unsubscribe(key, client)
		srv.hub.Broadcast(key, "presence", map[string]any{
			"online":    len(remaining),
			"peers":     remaining,
			"peerInfos": remainingInfos,
			"action":    "leave",
			"actor":     leaveActor,
		})
	}()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	// Broadcast updated online count and peer list to everyone in the room
	srv.hub.Broadcast(key, "presence", map[string]any{
		"online":    len(peers),
		"peers":     peers,
		"peerInfos": peerInfos,
		"action":    "join",
		"actor":     actor,
	})

	// Send initial snapshot immediately
	if snap, err := srv.store.GetSnapshot(roomID); err == nil {
		snap.Peers = peers
		snap.PeerInfos = peerInfos
		snap.Online = len(peers)
		if raw, err := json.Marshal(snap); err == nil {
			_, _ = fmt.Fprintf(w, "event: init\ndata: %s\n\n", raw)
			flusher.Flush()
		}
	}

	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()

	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_, _ = fmt.Fprint(w, ": ping\n\n")
			flusher.Flush()
		case ev, open := <-client.ch:
			if !open {
				return
			}
			_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Event, ev.Data)
			flusher.Flush()
		}
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	// Only trust reverse-proxy headers when connection originates from loopback (local Nginx)
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		if xr := strings.TrimSpace(r.Header.Get("X-Real-IP")); xr != "" {
			return xr
		}
		if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
			if idx := strings.IndexByte(xff, ','); idx > 0 {
				return strings.TrimSpace(xff[:idx])
			}
			return xff
		}
	}
	return host
}

func envString(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func envInt64(key string, def int64) int64 {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 {
			return n
		}
	}
	return def
}

func main() {
	addr := envString("ADDR", ":9444")
	dataDir := envString("DATA_DIR", "./data")
	ttlSec := envInt64("ROOM_TTL_SECONDS", int64(defaultRoomTTL.Seconds()))
	maxImg := envInt64("MAX_IMAGE_BYTES", defaultMaxImageBytes)
	maxTotal := envInt64("MAX_TOTAL_BYTES", defaultMaxTotalBytes)

	hub := NewHub()
	store, err := NewStore(StoreConfig{
		DataDir:       dataDir,
		RoomTTL:       time.Duration(ttlSec) * time.Second,
		MaxImageBytes: maxImg,
		MaxTotalBytes: maxTotal,
	}, hub)
	if err != nil {
		log.Fatalf("init store failed: %v", err)
	}

	bark := NewBarkNotifier(BarkConfig{
		Endpoint:      envString("BARK_URL", ""),
		Group:         envString("BARK_GROUP", "RoomDrop"),
		PublicBaseURL: envString("PUBLIC_BASE_URL", ""),
		Events:        envString("BARK_EVENTS", ""),
	}, nil)
	if bark != nil {
		log.Printf("Bark notifications enabled (group=%s)", bark.group)
		defer bark.Close()
	}

	srv, err := NewServerWithBark(store, hub, bark)
	if err != nil {
		log.Fatalf("init server failed: %v", err)
	}

	// Background cleanup loop for expired rooms
	stopCleanup := make(chan struct{})
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				if n := store.CleanupExpired(); n > 0 {
					log.Printf("cleaned up %d expired room(s)", n)
				}
			case <-stopCleanup:
				return
			}
		}
	}()

	httpServer := &http.Server{
		Addr:              addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("RoomDrop listening on %s (data=%s, ttl=%ds)", addr, dataDir, ttlSec)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("server failed: %v", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh

	close(stopCleanup)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(ctx)
	log.Println("RoomDrop stopped cleanly")
}
