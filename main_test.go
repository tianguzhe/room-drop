package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func makeTestPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{R: uint8(x * 10), G: uint8(y * 10), B: 128, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func newTestHandler(t *testing.T, ttl time.Duration, maxImg, maxTotal int64) (http.Handler, *Store) {
	t.Helper()
	hub := NewHub()
	store, err := NewStore(StoreConfig{
		DataDir:       t.TempDir(),
		RoomTTL:       ttl,
		MaxImageBytes: maxImg,
		MaxTotalBytes: maxTotal,
	}, hub)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	srv, err := NewServer(store, hub)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	return srv.Handler(), store
}

type pipeResponseWriter struct {
	header http.Header
	pw     *io.PipeWriter
	mu     sync.Mutex
	code   int
}

func (p *pipeResponseWriter) Header() http.Header { return p.header }
func (p *pipeResponseWriter) WriteHeader(statusCode int) {
	p.mu.Lock()
	p.code = statusCode
	p.mu.Unlock()
}
func (p *pipeResponseWriter) Write(b []byte) (int, error) { return p.pw.Write(b) }
func (p *pipeResponseWriter) Flush()                      {}

func TestQRCodeFormatAndSVG(t *testing.T) {
	// ISO/IEC 18004 standard format info for EC Level L (01) and Mask 0 is 0x77c4
	if got := qrFormatBitsLevelL(0); got != 0x77c4 {
		t.Fatalf("qrFormatBitsLevelL(0) = 0x%x, want 0x77c4", got)
	}

	// Verify Reed-Solomon remainder divides cleanly at alpha^0..alpha^(ecLen-1)
	data := encodeQRDataBytes([]byte("https://send.example.com/r/abc123"), 55)
	ec := reedSolomonEC(data, 15)
	cw := append(data, ec...)
	var root byte = 1
	for i := 0; i < 15; i++ {
		var syn byte
		for _, c := range cw {
			syn = gfMul(syn, root) ^ c
		}
		if syn != 0 {
			t.Fatalf("non-zero RS syndrome at root %d: %d", i, syn)
		}
		root = gfMul(root, 2)
	}

	svg, err := generateQRSVG("https://send.example.com/r/test88")
	if err != nil {
		t.Fatalf("generateQRSVG: %v", err)
	}
	if !strings.HasPrefix(svg, "<svg ") || !strings.HasSuffix(svg, "</svg>") {
		t.Fatalf("unexpected svg output")
	}

	// ISO/IEC 18004 standard 18-bit version info for Version 7 is 0x07C94
	if got := qrVersionBits(7); got != 0x07C94 {
		t.Fatalf("qrVersionBits(7) = 0x%x, want 0x07c94", got)
	}

	// Long Chinese room URL (>200 bytes when URL-encoded -> exercises V9/V10 multi-block RS & 16-bit length)
	longChineseURL := "https://send.example.com/r/" + url.PathEscape("产品研发中心前端后端联调专用会议室一二三")
	if len(longChineseURL) < 180 {
		t.Fatalf("expected long encoded URL, got %d bytes", len(longChineseURL))
	}
	svgLong, err := generateQRSVG(longChineseURL)
	if err != nil {
		t.Fatalf("generateQRSVG long Chinese URL (%d bytes): %v", len(longChineseURL), err)
	}
	if !strings.HasPrefix(svgLong, "<svg ") || !strings.HasSuffix(svgLong, "</svg>") {
		t.Fatalf("unexpected long svg output")
	}
}

func TestTextImageAndLifecycle(t *testing.T) {
	h, _ := newTestHandler(t, 2*time.Hour, 20<<20, 2<<30)
	room := "设计部-101"
	escaped := url.PathEscape(room)

	// 1. Send text message
	body := `{"text":"你好，这是跨网测试 https://example.com","clientId":"dev-1"}`
	req := httptest.NewRequest(http.MethodPost, "/api/rooms/"+escaped+"/text", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("post text status = %d, want 201 (%s)", rec.Code, rec.Body.String())
	}
	var textRes struct {
		Message Message `json:"message"`
	}
	_ = json.NewDecoder(rec.Body).Decode(&textRes)
	if textRes.Message.ID == "" || textRes.Message.Type != "text" {
		t.Fatalf("unexpected text message: %+v", textRes.Message)
	}

	// 2. Upload original PNG image
	pngBytes := makeTestPNG(t, 16, 16)
	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	_ = mw.WriteField("clientId", "dev-2")
	fw, _ := mw.CreateFormFile("file", "截图测试.png")
	_, _ = fw.Write(pngBytes)
	_ = mw.Close()

	req = httptest.NewRequest(http.MethodPost, "/api/rooms/"+escaped+"/images", &mp)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("post image status = %d: %s", rec.Code, rec.Body.String())
	}
	var imgRes struct {
		Messages []Message `json:"messages"`
	}
	_ = json.NewDecoder(rec.Body).Decode(&imgRes)
	if len(imgRes.Messages) != 1 {
		t.Fatalf("expected 1 uploaded image, got %d", len(imgRes.Messages))
	}
	imgMsg := imgRes.Messages[0]

	// 3. Verify original image bytes preserved and download header set
	req = httptest.NewRequest(http.MethodGet, imgMsg.DownloadURL, nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("download image status = %d", rec.Code)
	}
	if !bytes.Equal(rec.Body.Bytes(), pngBytes) {
		t.Fatalf("downloaded image bytes differ from original")
	}
	if cd := rec.Header().Get("Content-Disposition"); !strings.Contains(cd, "attachment") {
		t.Fatalf("expected attachment Content-Disposition, got %q", cd)
	}

	// 4. Reject SVG upload (XSS protection)
	var svgMP bytes.Buffer
	smw := multipart.NewWriter(&svgMP)
	sfw, _ := smw.CreateFormFile("file", "evil.svg")
	_, _ = sfw.Write([]byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`))
	_ = smw.Close()
	req = httptest.NewRequest(http.MethodPost, "/api/rooms/"+escaped+"/images", &svgMP)
	req.Header.Set("Content-Type", smw.FormDataContentType())
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected SVG to be rejected with 400, got %d", rec.Code)
	}

	// 5. Delete single message and clear room
	req = httptest.NewRequest(http.MethodDelete, "/api/rooms/"+escaped+"/messages/"+textRes.Message.ID, nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("delete message failed: status=%d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodDelete, "/api/rooms/"+escaped, nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("clear room failed: status=%d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodGet, "/api/rooms/"+escaped, nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var snap RoomSnapshot
	_ = json.NewDecoder(rec.Body).Decode(&snap)
	if len(snap.Messages) != 0 {
		t.Fatalf("expected empty room after clear, got %d messages", len(snap.Messages))
	}
}

func TestSSERealtimeBroadcast(t *testing.T) {
	h, _ := newTestHandler(t, 2*time.Hour, 20<<20, 2<<30)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	pr, pw := io.Pipe()
	prw := &pipeResponseWriter{header: make(http.Header), pw: pw}
	sseReq := httptest.NewRequest(http.MethodGet, "/api/rooms/live1/events", nil).WithContext(ctx)

	go func() {
		h.ServeHTTP(prw, sseReq)
		_ = pw.Close()
	}()

	reader := bufio.NewReader(pr)
	gotInit := false
	for i := 0; i < 10; i++ {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read sse init: %v", err)
		}
		if strings.HasPrefix(line, "event: init") {
			gotInit = true
			break
		}
	}
	if !gotInit {
		t.Fatalf("did not receive init event")
	}

	// Send a text message and verify SSE pushes it immediately
	postReq := httptest.NewRequest(http.MethodPost, "/api/rooms/live1/text", strings.NewReader(`{"text":"hello realtime","clientId":"c1"}`))
	postReq.Header.Set("Content-Type", "application/json")
	postRec := httptest.NewRecorder()
	h.ServeHTTP(postRec, postReq)
	if postRec.Code != http.StatusCreated {
		t.Fatalf("post text status = %d", postRec.Code)
	}

	gotMsg := false
	for i := 0; i < 20; i++ {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read sse msg: %v", err)
		}
		if strings.Contains(line, "hello realtime") {
			gotMsg = true
			break
		}
	}
	cancel()
	_ = pr.Close()
	if !gotMsg {
		t.Fatalf("did not receive realtime message over SSE")
	}
}

func TestExpirationAndPersistence(t *testing.T) {
	dir := t.TempDir()
	hub := NewHub()
	store, err := NewStore(StoreConfig{
		DataDir:       dir,
		RoomTTL:       150 * time.Millisecond,
		MaxImageBytes: 20 << 20,
		MaxTotalBytes: 2 << 30,
	}, hub)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	if _, _, err := store.AddText("r1", "c1", "测试机", "persist me"); err != nil {
		t.Fatalf("AddText: %v", err)
	}
	if _, err := store.SetSyncHistory("r1", true); err != nil {
		t.Fatalf("SetSyncHistory: %v", err)
	}

	// Reload before TTL -> message survives
	store2, err := NewStore(StoreConfig{
		DataDir:       dir,
		RoomTTL:       150 * time.Millisecond,
		MaxImageBytes: 20 << 20,
		MaxTotalBytes: 2 << 30,
	}, hub)
	if err != nil {
		t.Fatalf("reload NewStore: %v", err)
	}
	snap, err := store2.GetSnapshot("r1")
	if err != nil || len(snap.Messages) != 1 || snap.Messages[0].Text != "persist me" {
		t.Fatalf("expected persisted message, got %+v err=%v", snap, err)
	}

	// Wait past TTL -> cleanup removes it
	time.Sleep(200 * time.Millisecond)
	if n := store2.CleanupExpired(); n != 1 {
		t.Fatalf("CleanupExpired = %d, want 1", n)
	}
	snap, _ = store2.GetSnapshot("r1")
	if len(snap.Messages) != 0 {
		t.Fatalf("expected empty room after expiry, got %d", len(snap.Messages))
	}
}

func TestRelayFileUploadAndExpiration(t *testing.T) {
	dir := t.TempDir()
	hub := NewHub()
	store, err := NewStore(StoreConfig{
		DataDir:       dir,
		RoomTTL:       2 * time.Hour,
		FileTTL:       150 * time.Millisecond,
		MaxImageBytes: 20 << 20,
		MaxFileBytes:  4096,
		MaxTotalBytes: 2 << 30,
	}, hub)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	srv, err := NewServer(store, hub)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	h := srv.Handler()

	// Ensure removed WebRTC signal endpoint is no longer active
	sigReq := httptest.NewRequest(http.MethodPost, "/api/rooms/froom/signal", strings.NewReader(`{}`))
	sigRec := httptest.NewRecorder()
	h.ServeHTTP(sigRec, sigReq)
	if sigRec.Code != http.StatusNotFound && sigRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("removed /signal endpoint status = %d, want 404/405", sigRec.Code)
	}

	// Enable history sync so snapshots include the file messages
	if _, err := store.SetSyncHistory("froom", true); err != nil {
		t.Fatalf("SetSyncHistory: %v", err)
	}

	// Subscribe to SSE to verify file_expired broadcast
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	pr, pw := io.Pipe()
	prw := &pipeResponseWriter{header: make(http.Header), pw: pw}
	sseReq := httptest.NewRequest(http.MethodGet, "/api/rooms/froom/events?peerId=p1", nil).WithContext(ctx)
	go func() {
		h.ServeHTTP(prw, sseReq)
		_ = pw.Close()
	}()
	reader := bufio.NewReader(pr)
	for i := 0; i < 10; i++ {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read sse init: %v", err)
		}
		if strings.HasPrefix(line, "event: init") {
			break
		}
	}

	// 1. Upload a regular file (including HTML to verify attachment + sandbox XSS protection)
	payload := []byte("<html><body>hello relay file</body></html>")
	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	_ = mw.WriteField("clientId", "c-1")
	_ = mw.WriteField("senderName", "Mac")
	fw, _ := mw.CreateFormFile("file", "report.html")
	_, _ = fw.Write(payload)
	_ = mw.Close()

	req := httptest.NewRequest(http.MethodPost, "/api/rooms/froom/files", &mp)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("post file status = %d: %s", rec.Code, rec.Body.String())
	}
	var upRes struct {
		Messages []Message `json:"messages"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&upRes); err != nil {
		t.Fatalf("decode upload response: %v", err)
	}
	if len(upRes.Messages) != 1 {
		t.Fatalf("expected 1 uploaded file, got %d", len(upRes.Messages))
	}
	fmsg := upRes.Messages[0]
	if fmsg.Type != "file" || fmsg.FileName != "report.html" || fmsg.Expired || fmsg.FileExpiresAt <= fmsg.CreatedAt || fmsg.DownloadURL == "" {
		t.Fatalf("unexpected file message: %+v", fmsg)
	}

	// Verify file exists on disk
	storedPath := filepath.Join(store.roomsDir, roomKeyFor("froom"), fmsg.ID+".bin")
	if _, err := os.Stat(storedPath); err != nil {
		t.Fatalf("expected stored file on disk at %s: %v", storedPath, err)
	}

	// 2. Download before expiry -> 200 + forced attachment + sandbox CSP + no-store
	dlReq := httptest.NewRequest(http.MethodGet, fmsg.DownloadURL, nil)
	dlRec := httptest.NewRecorder()
	h.ServeHTTP(dlRec, dlReq)
	if dlRec.Code != http.StatusOK {
		t.Fatalf("download file status = %d: %s", dlRec.Code, dlRec.Body.String())
	}
	if !bytes.Equal(dlRec.Body.Bytes(), payload) {
		t.Fatalf("downloaded bytes mismatch")
	}
	if ct := dlRec.Header().Get("Content-Type"); ct != "application/octet-stream" {
		t.Fatalf("Content-Type = %q, want application/octet-stream", ct)
	}
	if cd := dlRec.Header().Get("Content-Disposition"); !strings.Contains(cd, "attachment") {
		t.Fatalf("Content-Disposition = %q, want attachment", cd)
	}
	if csp := dlRec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "sandbox") {
		t.Fatalf("Content-Security-Policy = %q, want sandbox", csp)
	}

	// 3. Reject oversized file (> 4096 bytes) and ensure no temp file leaks
	var bigMP bytes.Buffer
	bmw := multipart.NewWriter(&bigMP)
	bfw, _ := bmw.CreateFormFile("file", "huge.bin")
	_, _ = bfw.Write(bytes.Repeat([]byte("A"), 5000))
	_ = bmw.Close()
	bigReq := httptest.NewRequest(http.MethodPost, "/api/rooms/froom/files", &bigMP)
	bigReq.Header.Set("Content-Type", bmw.FormDataContentType())
	bigRec := httptest.NewRecorder()
	h.ServeHTTP(bigRec, bigReq)
	if bigRec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized file status = %d, want 413 (%s)", bigRec.Code, bigRec.Body.String())
	}
	entries, _ := os.ReadDir(store.roomsDir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".upload-") {
			t.Fatalf("temp upload file leaked: %s", e.Name())
		}
	}

	// 4. Wait past FileTTL -> CleanupExpiredFiles deletes physical file & broadcasts file_expired
	time.Sleep(200 * time.Millisecond)
	if n := store.CleanupExpiredFiles(); n != 1 {
		t.Fatalf("CleanupExpiredFiles = %d, want 1", n)
	}
	if _, err := os.Stat(storedPath); !os.IsNotExist(err) {
		t.Fatalf("expected physical cloud file to be deleted after expiry, stat err=%v", err)
	}

	// Verify SSE received file_expired for fmsg.ID
	gotExpiredEvent := false
	for i := 0; i < 30; i++ {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read sse file_expired: %v", err)
		}
		if strings.Contains(line, fmsg.ID) && strings.Contains(line, `"ids"`) {
			gotExpiredEvent = true
			break
		}
	}
	cancel()
	_ = pr.Close()
	if !gotExpiredEvent {
		t.Fatalf("did not receive file_expired SSE event for %s", fmsg.ID)
	}

	// 5. Download after expiry -> 410 Gone
	dlReq2 := httptest.NewRequest(http.MethodGet, fmsg.DownloadURL, nil)
	dlRec2 := httptest.NewRecorder()
	h.ServeHTTP(dlRec2, dlReq2)
	if dlRec2.Code != http.StatusGone {
		t.Fatalf("download expired file status = %d, want 410 (%s)", dlRec2.Code, dlRec2.Body.String())
	}

	// 6. Snapshot and reload from disk preserve message with Expired=true and empty DownloadURL
	snap, err := store.GetSnapshot("froom")
	if err != nil || len(snap.Messages) != 1 || !snap.Messages[0].Expired || snap.Messages[0].DownloadURL != "" {
		t.Fatalf("unexpected snapshot after expiry: %+v err=%v", snap, err)
	}

	storeReloaded, err := NewStore(StoreConfig{
		DataDir:       dir,
		RoomTTL:       2 * time.Hour,
		FileTTL:       150 * time.Millisecond,
		MaxImageBytes: 20 << 20,
		MaxFileBytes:  4096,
		MaxTotalBytes: 2 << 30,
	}, NewHub())
	if err != nil {
		t.Fatalf("reload store: %v", err)
	}
	snap2, err := storeReloaded.GetSnapshot("froom")
	if err != nil || len(snap2.Messages) != 1 || !snap2.Messages[0].Expired || snap2.Messages[0].DownloadURL != "" {
		t.Fatalf("unexpected reloaded snapshot after expiry: %+v err=%v", snap2, err)
	}
}

func TestSecurityAndStreamingLimits(t *testing.T) {
	// 1. Streaming image upload rejects oversized image & leaves no temp files
	h, store := newTestHandler(t, 2*time.Hour, 1024, 2<<30)
	bigPNG := makeTestPNG(t, 64, 64)
	if len(bigPNG) <= 1024 {
		// Pad valid PNG bytes past 1024 bytes to test size cap
		bigPNG = append(bigPNG, bytes.Repeat([]byte{0}, 1500)...)
	}
	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	fw, _ := mw.CreateFormFile("file", "big.png")
	_, _ = fw.Write(bigPNG)
	_ = mw.Close()

	req := httptest.NewRequest(http.MethodPost, "/api/rooms/rlimit/images", &mp)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized image status = %d, want 413 (%s)", rec.Code, rec.Body.String())
	}
	entries, _ := os.ReadDir(store.roomsDir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".upload-") {
			t.Fatalf("temp upload file leaked: %s", e.Name())
		}
	}

	// 2. /static/ directory listing must return 404, while /static/app.js returns 200
	req = httptest.NewRequest(http.MethodGet, "/static/", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("GET /static/ status = %d, want 404", rec.Code)
	}
	req = httptest.NewRequest(http.MethodGet, "/static/app.js", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /static/app.js status = %d, want 200", rec.Code)
	}

	// 3. clientIP ignores spoofed X-Forwarded-For from public IP, trusts it from loopback
	pubReq := httptest.NewRequest(http.MethodGet, "/", nil)
	pubReq.RemoteAddr = "203.0.113.9:54321"
	pubReq.Header.Set("X-Forwarded-For", "1.2.3.4")
	if got := clientIP(pubReq); got != "203.0.113.9" {
		t.Fatalf("clientIP(public) = %q, want 203.0.113.9", got)
	}

	proxyReq := httptest.NewRequest(http.MethodGet, "/", nil)
	proxyReq.RemoteAddr = "127.0.0.1:54321"
	proxyReq.Header.Set("X-Real-IP", "198.51.100.7")
	if got := clientIP(proxyReq); got != "198.51.100.7" {
		t.Fatalf("clientIP(loopback) = %q, want 198.51.100.7", got)
	}
}

func TestPeerRenameBroadcast(t *testing.T) {
	h, _ := newTestHandler(t, 2*time.Hour, 20<<20, 2<<30)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	pr, pw := io.Pipe()
	prw := &pipeResponseWriter{header: make(http.Header), pw: pw}
	sseReq := httptest.NewRequest(http.MethodGet, "/api/rooms/rname/events?peerId=p-1&device=Mac&name=Mac", nil).WithContext(ctx)
	go func() {
		h.ServeHTTP(prw, sseReq)
		_ = pw.Close()
	}()

	reader := bufio.NewReader(pr)
	for i := 0; i < 10; i++ {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read init: %v", err)
		}
		if strings.HasPrefix(line, "event: init") {
			break
		}
	}

	renameReq := httptest.NewRequest(http.MethodPost, "/api/rooms/rname/rename", strings.NewReader(`{"peerId":"p-1","name":"办公电脑"}`))
	renameReq.Header.Set("Content-Type", "application/json")
	renameRec := httptest.NewRecorder()
	h.ServeHTTP(renameRec, renameReq)
	if renameRec.Code != http.StatusOK {
		t.Fatalf("rename status = %d: %s", renameRec.Code, renameRec.Body.String())
	}

	gotRename := false
	for i := 0; i < 20; i++ {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read rename event: %v", err)
		}
		if strings.Contains(line, `"action":"rename"`) && strings.Contains(line, "办公电脑") {
			gotRename = true
			break
		}
	}
	cancel()
	_ = pr.Close()
	if !gotRename {
		t.Fatalf("did not receive rename presence broadcast")
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestBarkNotifications(t *testing.T) {
	var mu sync.Mutex
	var payloads []barkPayload

	mockTransport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		var p barkPayload
		if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
			t.Errorf("decode bark payload: %v", err)
		}
		mu.Lock()
		payloads = append(payloads, p)
		mu.Unlock()
		return &http.Response{
			StatusCode: http.StatusOK,
			Body:       io.NopCloser(strings.NewReader(`{"code":200}`)),
			Header:     make(http.Header),
		}, nil
	})

	bark := NewBarkNotifier(BarkConfig{
		Endpoint:      "https://api.day.app/testkey",
		Group:         "RoomDrop",
		PublicBaseURL: "https://send.example.com",
	}, mockTransport)

	hub := NewHub()
	store, err := NewStore(StoreConfig{
		DataDir:       t.TempDir(),
		RoomTTL:       120 * time.Millisecond,
		MaxImageBytes: 20 << 20,
		MaxTotalBytes: 2 << 30,
	}, hub)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	srv, err := NewServerWithBark(store, hub, bark)
	if err != nil {
		t.Fatalf("NewServerWithBark: %v", err)
	}
	h := srv.Handler()

	// 1. First device opens new room -> triggers "create"
	ctx1, cancel1 := context.WithCancel(context.Background())
	pr1, pw1 := io.Pipe()
	go func() {
		h.ServeHTTP(&pipeResponseWriter{header: make(http.Header), pw: pw1},
			httptest.NewRequest(http.MethodGet, "/api/rooms/bark666/events?peerId=p1&device=Mac&name=Mac", nil).WithContext(ctx1))
		_ = pw1.Close()
	}()
	r1 := bufio.NewReader(pr1)
	for i := 0; i < 10; i++ {
		line, _ := r1.ReadString('\n')
		if strings.HasPrefix(line, "event: init") {
			break
		}
	}

	// 2. Second device joins -> triggers "join"
	ctx2, cancel2 := context.WithCancel(context.Background())
	pr2, pw2 := io.Pipe()
	go func() {
		h.ServeHTTP(&pipeResponseWriter{header: make(http.Header), pw: pw2},
			httptest.NewRequest(http.MethodGet, "/api/rooms/bark666/events?peerId=p2&device=iPhone&name=iPhone", nil).WithContext(ctx2))
		_ = pw2.Close()
	}()
	r2 := bufio.NewReader(pr2)
	for i := 0; i < 10; i++ {
		line, _ := r2.ReadString('\n')
		if strings.HasPrefix(line, "event: init") {
			break
		}
	}

	cancel1()
	cancel2()
	_ = pr1.Close()
	_ = pr2.Close()

	// 3. Add a message then clear -> triggers "clear"
	if _, _, err := store.AddText("bark666", "c1", "Mac", "hi"); err != nil {
		t.Fatalf("AddText: %v", err)
	}
	if err := store.ClearRoom("bark666"); err != nil {
		t.Fatalf("ClearRoom: %v", err)
	}

	// 4. Add a message then expire -> triggers "expire"
	if _, _, err := store.AddText("bark777", "c1", "Mac", "expire soon"); err != nil {
		t.Fatalf("AddText: %v", err)
	}
	time.Sleep(160 * time.Millisecond)
	if n := store.CleanupExpired(); n != 1 {
		t.Fatalf("CleanupExpired = %d, want 1", n)
	}

	// Drain all queued notifications cleanly
	bark.Close()

	mu.Lock()
	defer mu.Unlock()
	if len(payloads) != 4 {
		t.Fatalf("got %d bark notifications, want 4: %+v", len(payloads), payloads)
	}
	wantTitles := []string{
		"RoomDrop · 新建房间",
		"RoomDrop · 新设备加入",
		"RoomDrop · 房间已清空",
		"RoomDrop · 房间到期销毁",
	}
	for i, want := range wantTitles {
		if payloads[i].Title != want {
			t.Fatalf("payload[%d].Title = %q, want %q", i, payloads[i].Title, want)
		}
		if payloads[i].Group != "RoomDrop" || !strings.HasPrefix(payloads[i].URL, "https://send.example.com/r/") {
			t.Fatalf("unexpected payload[%d] metadata: %+v", i, payloads[i])
		}
	}
}

func TestRoomHistorySyncPrivacy(t *testing.T) {
	h, store := newTestHandler(t, 2*time.Hour, 20<<20, 2<<30)

	if _, _, err := store.AddText("priv1", "c1", "Mac", "secret before join"); err != nil {
		t.Fatalf("AddText: %v", err)
	}

	// Default: syncHistory is OFF -> new visitor cannot fetch previous messages
	req := httptest.NewRequest(http.MethodGet, "/api/rooms/priv1", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var snap RoomSnapshot
	_ = json.NewDecoder(rec.Body).Decode(&snap)
	if snap.SyncHistory {
		t.Fatalf("expected SyncHistory=false by default")
	}
	if len(snap.Messages) != 0 {
		t.Fatalf("expected 0 messages when SyncHistory=false, got %d", len(snap.Messages))
	}

	// Enable history sync via POST /settings -> previous messages become visible
	setReq := httptest.NewRequest(http.MethodPost, "/api/rooms/priv1/settings", strings.NewReader(`{"syncHistory":true}`))
	setReq.Header.Set("Content-Type", "application/json")
	setRec := httptest.NewRecorder()
	h.ServeHTTP(setRec, setReq)
	if setRec.Code != http.StatusOK {
		t.Fatalf("settings status = %d: %s", setRec.Code, setRec.Body.String())
	}

	req = httptest.NewRequest(http.MethodGet, "/api/rooms/priv1", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	snap = RoomSnapshot{}
	_ = json.NewDecoder(rec.Body).Decode(&snap)
	if !snap.SyncHistory || len(snap.Messages) != 1 || snap.Messages[0].Text != "secret before join" {
		t.Fatalf("expected 1 message after enabling syncHistory, got %+v", snap)
	}
}

func readSSEInitSnapshot(t *testing.T, r *bufio.Reader) RoomSnapshot {
	t.Helper()
	var eventName string
	for i := 0; i < 40; i++ {
		line, err := r.ReadString('\n')
		if err != nil {
			t.Fatalf("read sse line: %v", err)
		}
		line = strings.TrimRight(line, "\r\n")
		if strings.HasPrefix(line, "event: ") {
			eventName = strings.TrimPrefix(line, "event: ")
			continue
		}
		if eventName == "init" && strings.HasPrefix(line, "data: ") {
			var snap RoomSnapshot
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &snap); err != nil {
				t.Fatalf("unmarshal init snapshot: %v", err)
			}
			return snap
		}
	}
	t.Fatalf("did not receive init snapshot")
	return RoomSnapshot{}
}

func TestDeviceFingerprintCacheAndRemark(t *testing.T) {
	dataDir := t.TempDir()
	fp := "a4f29c81e03b7d12"

	newServerAt := func() http.Handler {
		hub := NewHub()
		store, err := NewStore(StoreConfig{
			DataDir:       dataDir,
			RoomTTL:       2 * time.Hour,
			MaxImageBytes: 20 << 20,
			MaxTotalBytes: 2 << 30,
		}, hub)
		if err != nil {
			t.Fatalf("NewStore: %v", err)
		}
		srv, err := NewServer(store, hub)
		if err != nil {
			t.Fatalf("NewServer: %v", err)
		}
		return srv.Handler()
	}

	// 1. Connect peer with fingerprint and default device name
	h1 := newServerAt()
	ctx1, cancel1 := context.WithTimeout(context.Background(), 5*time.Second)
	pr1, pw1 := io.Pipe()
	prw1 := &pipeResponseWriter{header: make(http.Header), pw: pw1}
	sse1 := httptest.NewRequest(
		http.MethodGet,
		"/api/rooms/fp1/events?peerId=p-tab1&fp="+fp+"&device="+url.QueryEscape("Mac · Chrome")+"&name="+url.QueryEscape("Mac · Chrome"),
		nil,
	).WithContext(ctx1)
	go func() {
		h1.ServeHTTP(prw1, sse1)
		_ = pw1.Close()
	}()

	snap1 := readSSEInitSnapshot(t, bufio.NewReader(pr1))
	if len(snap1.PeerInfos) != 1 || snap1.PeerInfos[0].Fingerprint != fp || snap1.PeerInfos[0].Name != "Mac · Chrome" {
		t.Fatalf("unexpected initial peerInfos: %+v", snap1.PeerInfos)
	}

	// 2. Another device remarks this peer -> persisted to devices.json
	renReq := httptest.NewRequest(
		http.MethodPost,
		"/api/rooms/fp1/rename",
		strings.NewReader(`{"peerId":"p-tab1","fingerprint":"`+fp+`","name":"公司 Mac"}`),
	)
	renReq.Header.Set("Content-Type", "application/json")
	renRec := httptest.NewRecorder()
	h1.ServeHTTP(renRec, renReq)
	if renRec.Code != http.StatusOK {
		t.Fatalf("rename status = %d: %s", renRec.Code, renRec.Body.String())
	}

	// Unconnected peer rename should NOT write unknown fingerprints to devices.json
	badRen := httptest.NewRequest(
		http.MethodPost,
		"/api/rooms/fp1/rename",
		strings.NewReader(`{"peerId":"p-ghost","fingerprint":"deadbeef12345678","name":"ghost"}`),
	)
	badRen.Header.Set("Content-Type", "application/json")
	badRec := httptest.NewRecorder()
	h1.ServeHTTP(badRec, badRen)
	if badRec.Code != http.StatusOK {
		t.Fatalf("ghost rename status = %d", badRec.Code)
	}

	cancel1()
	_, _ = io.Copy(io.Discard, pr1)

	rawDevices, err := os.ReadFile(filepath.Join(dataDir, "devices.json"))
	if err != nil {
		t.Fatalf("read devices.json: %v", err)
	}
	if !strings.Contains(string(rawDevices), "公司 Mac") || strings.Contains(string(rawDevices), "deadbeef12345678") {
		t.Fatalf("unexpected devices.json contents: %s", string(rawDevices))
	}

	// 3. Restart server & reconnect from incognito (empty name, same fingerprint) -> auto-resolves "公司 Mac"
	h2 := newServerAt()
	ctx2, cancel2 := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel2()
	pr2, pw2 := io.Pipe()
	prw2 := &pipeResponseWriter{header: make(http.Header), pw: pw2}
	sse2 := httptest.NewRequest(
		http.MethodGet,
		"/api/rooms/fp2/events?peerId=p-incognito&fp="+fp+"&device="+url.QueryEscape("Mac · Chrome"),
		nil,
	).WithContext(ctx2)
	go func() {
		h2.ServeHTTP(prw2, sse2)
		_ = pw2.Close()
	}()

	snap2 := readSSEInitSnapshot(t, bufio.NewReader(pr2))
	if len(snap2.PeerInfos) != 1 || snap2.PeerInfos[0].Name != "公司 Mac" {
		t.Fatalf("expected server-cached alias '公司 Mac' in incognito, got %+v", snap2.PeerInfos)
	}

	// 4. Clearing alias removes cached entry and restores default device label
	clrReq := httptest.NewRequest(
		http.MethodPost,
		"/api/rooms/fp2/rename",
		strings.NewReader(`{"peerId":"p-incognito","fingerprint":"`+fp+`","name":""}`),
	)
	clrReq.Header.Set("Content-Type", "application/json")
	clrRec := httptest.NewRecorder()
	h2.ServeHTTP(clrRec, clrReq)
	if clrRec.Code != http.StatusOK {
		t.Fatalf("clear rename status = %d: %s", clrRec.Code, clrRec.Body.String())
	}
	var clrBody struct {
		Name string `json:"name"`
	}
	_ = json.NewDecoder(clrRec.Body).Decode(&clrBody)
	if clrBody.Name != "Mac · Chrome" {
		t.Fatalf("expected cleared name to revert to 'Mac · Chrome', got %q", clrBody.Name)
	}

	rawAfter, err := os.ReadFile(filepath.Join(dataDir, "devices.json"))
	if err != nil {
		t.Fatalf("read devices.json after clear: %v", err)
	}
	if strings.Contains(string(rawAfter), fp) {
		t.Fatalf("expected cleared fingerprint to be removed from devices.json, got %s", string(rawAfter))
	}
}

func TestRobotsFaviconAndBarkJoinDebounce(t *testing.T) {
	var mu sync.Mutex
	var titles []string
	mockTransport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		var p barkPayload
		if err := json.NewDecoder(r.Body).Decode(&p); err == nil {
			mu.Lock()
			titles = append(titles, p.Title)
			mu.Unlock()
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Body:       io.NopCloser(strings.NewReader(`{"code":200}`)),
			Header:     make(http.Header),
		}, nil
	})

	hub := NewHub()
	store, err := NewStore(StoreConfig{
		DataDir:       t.TempDir(),
		RoomTTL:       2 * time.Hour,
		MaxImageBytes: 20 << 20,
		MaxTotalBytes: 2 << 30,
	}, hub)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	bark := NewBarkNotifier(BarkConfig{
		Endpoint: "https://api.day.app/testkey",
		Group:    "RoomDrop",
		Events:   "create,join",
	}, mockTransport)
	srv, err := NewServerWithBark(store, hub, bark)
	if err != nil {
		t.Fatalf("NewServerWithBark: %v", err)
	}
	h := srv.Handler()

	// 1. /robots.txt, /favicon.ico, and index.html noindex + SVG icon
	robRec := httptest.NewRecorder()
	h.ServeHTTP(robRec, httptest.NewRequest(http.MethodGet, "/robots.txt", nil))
	if robRec.Code != http.StatusOK || !strings.Contains(robRec.Body.String(), "Disallow: /") {
		t.Fatalf("unexpected /robots.txt: %d %q", robRec.Code, robRec.Body.String())
	}
	if robRec.Header().Get("X-Robots-Tag") != "noindex, nofollow" {
		t.Fatalf("missing X-Robots-Tag header: %q", robRec.Header().Get("X-Robots-Tag"))
	}

	favRec := httptest.NewRecorder()
	h.ServeHTTP(favRec, httptest.NewRequest(http.MethodGet, "/favicon.ico", nil))
	if favRec.Code != http.StatusNoContent {
		t.Fatalf("/favicon.ico status = %d, want 204", favRec.Code)
	}

	idxRec := httptest.NewRecorder()
	h.ServeHTTP(idxRec, httptest.NewRequest(http.MethodGet, "/", nil))
	if !strings.Contains(idxRec.Body.String(), `name="robots" content="noindex, nofollow"`) ||
		!strings.Contains(idxRec.Body.String(), `image/svg+xml`) {
		t.Fatalf("index.html missing noindex meta or inline SVG favicon")
	}

	// 2. Peer A creates room, Peer B joins once, then Peer B reconnects immediately -> second join suppressed
	connect := func(peerID, fp string) context.CancelFunc {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		pr, pw := io.Pipe()
		prw := &pipeResponseWriter{header: make(http.Header), pw: pw}
		req := httptest.NewRequest(
			http.MethodGet,
			"/api/rooms/deb1/events?peerId="+peerID+"&fp="+fp+"&device=Mac",
			nil,
		).WithContext(ctx)
		go func() {
			h.ServeHTTP(prw, req)
			_ = pw.Close()
		}()
		_ = readSSEInitSnapshot(t, bufio.NewReader(pr))
		go func() { _, _ = io.Copy(io.Discard, pr) }()
		return cancel
	}

	cancelA := connect("p-a1", "1111222233334444")
	defer cancelA()
	cancelB1 := connect("p-b1", "aaaabbbbccccdddd")
	cancelB1()
	// Reconnect same fingerprint with a brand-new tab peerId within cooldown
	cancelB2 := connect("p-b2", "aaaabbbbccccdddd")
	defer cancelB2()

	bark.Close()
	mu.Lock()
	defer mu.Unlock()
	if len(titles) != 2 || titles[0] != "RoomDrop · 新建房间" || titles[1] != "RoomDrop · 新设备加入" {
		t.Fatalf("expected exactly [create, join] with reconnect debounced, got %v", titles)
	}
}
