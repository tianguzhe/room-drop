package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	defaultRoomTTL         = 2 * time.Hour
	defaultFileTTL         = 10 * time.Minute
	defaultMaxImageBytes   = 20 << 20         // 20 MiB per image
	defaultMaxFileBytes    = 99 * 1000 * 1000 // 99 MB per file (fits under CF 100MB proxy cap)
	defaultMaxTotalBytes   = 2 << 30          // 2 GiB total disk quota
	defaultMaxTextRunes    = 50000            // 50k characters per text message
	defaultMaxRoomMessages = 500              // max messages kept per room
	maxRoomIDRunes         = 32               // max room ID length in runes
)

var (
	errInvalidRoomID   = errors.New("房间号不能为空，且长度需在 1~32 个字符以内")
	errInvalidText     = errors.New("文字内容不能为空")
	errTextTooLong     = errors.New("文字内容过长（最多 50000 字）")
	errInvalidImage    = errors.New("仅支持 JPG、PNG、GIF、WebP、BMP、AVIF、HEIC 图片格式")
	errImageTooLarge   = errors.New("单张图片大小不能超过 20MB")
	errEmptyFile       = errors.New("上传文件内容不能为空")
	errFileTooLarge    = errors.New("单个文件大小不能超过 99MB")
	errFileExpired     = errors.New("文件已过期并已从云端自动删除")
	errMessageNotFound = errors.New("消息不存在或已过期")
)

type Message struct {
	ID            string `json:"id"`
	RoomID        string `json:"roomId"`
	Type          string `json:"type"` // "text", "image", or "file"
	Text          string `json:"text,omitempty"`
	ClientID      string `json:"clientId"`
	SenderName    string `json:"senderName,omitempty"`
	FileName      string `json:"fileName,omitempty"`
	StoredFile    string `json:"storedFile,omitempty"`
	MimeType      string `json:"mimeType,omitempty"`
	Size          int64  `json:"size,omitempty"`
	ImageURL      string `json:"imageUrl,omitempty"`
	DownloadURL   string `json:"downloadUrl,omitempty"`
	FileExpiresAt int64  `json:"fileExpiresAt,omitempty"` // unix ms, for type=="file"
	Expired       bool   `json:"expired,omitempty"`       // true once cloud file is deleted
	CreatedAt     int64  `json:"createdAt"`               // unix ms
}

type roomRecord struct {
	RoomID      string    `json:"roomId"`
	RoomKey     string    `json:"roomKey"`
	SyncHistory bool      `json:"syncHistory"`
	CreatedAt   int64     `json:"createdAt"`  // unix ms
	LastActive  int64     `json:"lastActive"` // unix ms
	Messages    []Message `json:"messages"`
}

type RoomSnapshot struct {
	RoomID         string     `json:"roomId"`
	Messages       []Message  `json:"messages"`
	SyncHistory    bool       `json:"syncHistory"`
	Online         int        `json:"online"`
	Peers          []string   `json:"peers,omitempty"`
	PeerInfos      []PeerInfo `json:"peerInfos,omitempty"`
	LastActive     int64      `json:"lastActive"`
	ExpiresAt      int64      `json:"expiresAt"`
	TTLSeconds     int64      `json:"ttlSeconds"`
	FileTTLSeconds int64      `json:"fileTtlSeconds"`
	MaxFileBytes   int64      `json:"maxFileBytes"`
	ServerTime     int64      `json:"serverTime"`
}

type StoreConfig struct {
	DataDir       string
	RoomTTL       time.Duration
	FileTTL       time.Duration
	MaxImageBytes int64
	MaxFileBytes  int64
	MaxTotalBytes int64
}

type Store struct {
	mu             sync.RWMutex
	cfg            StoreConfig
	roomsDir       string
	rooms          map[string]*roomRecord
	totalDiskBytes int64
	hub            *Hub
	bark           *BarkNotifier
}

func NewStore(cfg StoreConfig, hub *Hub) (*Store, error) {
	if cfg.DataDir == "" {
		cfg.DataDir = "./data"
	}
	if cfg.RoomTTL <= 0 {
		cfg.RoomTTL = defaultRoomTTL
	}
	if cfg.FileTTL <= 0 {
		cfg.FileTTL = defaultFileTTL
	}
	if cfg.MaxImageBytes <= 0 {
		cfg.MaxImageBytes = defaultMaxImageBytes
	}
	if cfg.MaxFileBytes <= 0 {
		cfg.MaxFileBytes = defaultMaxFileBytes
	}
	if cfg.MaxTotalBytes <= 0 {
		cfg.MaxTotalBytes = defaultMaxTotalBytes
	}

	roomsDir := filepath.Join(cfg.DataDir, "rooms")
	if err := os.MkdirAll(roomsDir, 0o755); err != nil {
		return nil, fmt.Errorf("create rooms dir: %w", err)
	}

	s := &Store{
		cfg:      cfg,
		roomsDir: roomsDir,
		rooms:    make(map[string]*roomRecord),
		hub:      hub,
	}
	if err := s.loadFromDisk(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) SetBark(bark *BarkNotifier) {
	s.mu.Lock()
	s.bark = bark
	s.mu.Unlock()
}

func (s *Store) RoomExists(roomID string) bool {
	roomID, err := normalizeRoomID(roomID)
	if err != nil {
		return false
	}
	key := roomKeyFor(roomID)
	s.mu.RLock()
	rec, ok := s.rooms[key]
	exists := ok && time.Now().UnixMilli()-rec.LastActive < s.cfg.RoomTTL.Milliseconds()
	s.mu.RUnlock()
	return exists
}

func normalizeRoomID(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errInvalidRoomID
	}
	// Disallow path separators and control characters
	for _, r := range trimmed {
		if r == '/' || r == '\\' || r < 32 || r == 127 {
			return "", errors.New("房间号不能包含斜杠或特殊控制字符")
		}
	}
	if utf8.RuneCountInString(trimmed) > maxRoomIDRunes {
		return "", errInvalidRoomID
	}
	return trimmed, nil
}

func roomKeyFor(roomID string) string {
	sum := sha256.Sum256([]byte(roomID))
	return hex.EncodeToString(sum[:16])
}

func newID() string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b[:])
}

func (s *Store) loadFromDisk() error {
	entries, err := os.ReadDir(s.roomsDir)
	if err != nil {
		return fmt.Errorf("read rooms dir: %w", err)
	}
	now := time.Now().UnixMilli()
	ttlMs := s.cfg.RoomTTL.Milliseconds()

	for _, entry := range entries {
		if !entry.IsDir() {
			if strings.HasPrefix(entry.Name(), ".upload-") {
				_ = os.Remove(filepath.Join(s.roomsDir, entry.Name()))
			}
			continue
		}
		dirPath := filepath.Join(s.roomsDir, entry.Name())
		metaPath := filepath.Join(dirPath, "meta.json")
		raw, err := os.ReadFile(metaPath)
		if err != nil {
			_ = os.RemoveAll(dirPath)
			continue
		}
		var rec roomRecord
		if err := json.Unmarshal(raw, &rec); err != nil || rec.RoomKey == "" {
			_ = os.RemoveAll(dirPath)
			continue
		}
		if now-rec.LastActive >= ttlMs {
			_ = os.RemoveAll(dirPath)
			continue
		}
		// Rebuild URLs, expire overdue files, and recalculate total disk usage
		validMsgs := make([]Message, 0, len(rec.Messages))
		dirty := false
		for _, m := range rec.Messages {
			switch m.Type {
			case "image":
				if m.StoredFile == "" {
					dirty = true
					continue
				}
				fpath := filepath.Join(dirPath, m.StoredFile)
				fi, err := os.Stat(fpath)
				if err != nil || fi.IsDir() {
					dirty = true
					continue
				}
				m.Size = fi.Size()
				s.totalDiskBytes += m.Size
				s.populateMediaURLs(&m)
			case "file":
				if m.Expired {
					m.StoredFile = ""
					m.DownloadURL = ""
				} else if m.FileExpiresAt > 0 && now >= m.FileExpiresAt {
					if m.StoredFile != "" {
						_ = os.Remove(filepath.Join(dirPath, m.StoredFile))
					}
					m.Expired = true
					m.StoredFile = ""
					m.DownloadURL = ""
					dirty = true
				} else if m.StoredFile == "" {
					m.Expired = true
					m.DownloadURL = ""
					dirty = true
				} else {
					fpath := filepath.Join(dirPath, m.StoredFile)
					fi, err := os.Stat(fpath)
					if err != nil || fi.IsDir() {
						m.Expired = true
						m.StoredFile = ""
						m.DownloadURL = ""
						dirty = true
					} else {
						m.Size = fi.Size()
						s.totalDiskBytes += m.Size
						s.populateMediaURLs(&m)
					}
				}
			}
			validMsgs = append(validMsgs, m)
		}
		rec.Messages = validMsgs
		s.rooms[rec.RoomKey] = &rec
		if dirty {
			_ = s.persistRoomLocked(&rec)
		}
	}
	return nil
}

func (s *Store) populateMediaURLs(m *Message) {
	escapedRoom := url.PathEscape(m.RoomID)
	switch m.Type {
	case "image":
		m.ImageURL = fmt.Sprintf("/api/rooms/%s/files/%s", escapedRoom, m.ID)
		m.DownloadURL = fmt.Sprintf("/api/rooms/%s/files/%s?download=1", escapedRoom, m.ID)
	case "file":
		if m.Expired {
			m.DownloadURL = ""
		} else {
			m.DownloadURL = fmt.Sprintf("/api/rooms/%s/files/%s?download=1", escapedRoom, m.ID)
		}
	}
}

func (s *Store) persistRoomLocked(rec *roomRecord) error {
	dirPath := filepath.Join(s.roomsDir, rec.RoomKey)
	if err := os.MkdirAll(dirPath, 0o755); err != nil {
		return err
	}
	data, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	tmpPath := filepath.Join(dirPath, "meta.json.tmp")
	metaPath := filepath.Join(dirPath, "meta.json")
	if err := os.WriteFile(tmpPath, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmpPath, metaPath)
}

func (s *Store) GetSnapshot(roomID string) (RoomSnapshot, error) {
	roomID, err := normalizeRoomID(roomID)
	if err != nil {
		return RoomSnapshot{}, err
	}
	key := roomKeyFor(roomID)
	now := time.Now().UnixMilli()
	ttlMs := s.cfg.RoomTTL.Milliseconds()

	s.mu.Lock()
	defer s.mu.Unlock()

	rec, ok := s.rooms[key]
	if ok && now-rec.LastActive >= ttlMs {
		s.deleteRoomLocked(key, false)
		ok = false
	}

	online := 0
	if s.hub != nil {
		online = s.hub.OnlineCount(key)
	}

	if !ok {
		return RoomSnapshot{
			RoomID:         roomID,
			Messages:       []Message{},
			SyncHistory:    false,
			Online:         online,
			LastActive:     0,
			ExpiresAt:      0,
			TTLSeconds:     int64(s.cfg.RoomTTL.Seconds()),
			FileTTLSeconds: int64(s.cfg.FileTTL.Seconds()),
			MaxFileBytes:   s.cfg.MaxFileBytes,
			ServerTime:     now,
		}, nil
	}

	// Lazily expire any overdue files in this room before returning snapshot
	if expiredIDs := s.expireRoomFilesLocked(rec, now); len(expiredIDs) > 0 {
		_ = s.persistRoomLocked(rec)
		if s.hub != nil {
			s.hub.Broadcast(key, "file_expired", map[string]any{
				"ids": expiredIDs,
			})
		}
	}

	msgs := []Message{}
	if rec.SyncHistory {
		msgs = make([]Message, len(rec.Messages))
		copy(msgs, rec.Messages)
		for i := range msgs {
			msgs[i].StoredFile = ""
		}
	}

	expiresAt := int64(0)
	if len(rec.Messages) > 0 {
		expiresAt = rec.LastActive + ttlMs
	}

	return RoomSnapshot{
		RoomID:         rec.RoomID,
		Messages:       msgs,
		SyncHistory:    rec.SyncHistory,
		Online:         online,
		LastActive:     rec.LastActive,
		ExpiresAt:      expiresAt,
		TTLSeconds:     int64(s.cfg.RoomTTL.Seconds()),
		FileTTLSeconds: int64(s.cfg.FileTTL.Seconds()),
		MaxFileBytes:   s.cfg.MaxFileBytes,
		ServerTime:     now,
	}, nil
}

func (s *Store) SetSyncHistory(roomID string, enabled bool) (bool, error) {
	roomID, err := normalizeRoomID(roomID)
	if err != nil {
		return false, err
	}
	key := roomKeyFor(roomID)
	now := time.Now().UnixMilli()

	s.mu.Lock()
	rec := s.getOrCreateRoomLocked(roomID, key, now)
	rec.SyncHistory = enabled
	rec.LastActive = now
	if err := s.persistRoomLocked(rec); err != nil {
		s.mu.Unlock()
		return false, err
	}
	s.mu.Unlock()

	if s.hub != nil {
		s.hub.Broadcast(key, "settings", map[string]any{
			"syncHistory": enabled,
		})
	}
	return enabled, nil
}

func (s *Store) AddText(roomID, clientID, senderName, text string) (Message, int64, error) {
	roomID, err := normalizeRoomID(roomID)
	if err != nil {
		return Message{}, 0, err
	}
	if strings.TrimSpace(text) == "" {
		return Message{}, 0, errInvalidText
	}
	if utf8.RuneCountInString(text) > defaultMaxTextRunes {
		return Message{}, 0, errTextTooLong
	}

	key := roomKeyFor(roomID)
	now := time.Now().UnixMilli()
	ttlMs := s.cfg.RoomTTL.Milliseconds()

	s.mu.Lock()
	defer s.mu.Unlock()

	rec := s.getOrCreateRoomLocked(roomID, key, now)
	msg := Message{
		ID:         newID(),
		RoomID:     roomID,
		Type:       "text",
		Text:       text,
		ClientID:   sanitizeClientID(clientID),
		SenderName: sanitizeOptionalName(senderName),
		CreatedAt:  now,
	}
	rec.Messages = append(rec.Messages, msg)
	rec.LastActive = now
	s.trimRoomMessagesLocked(rec)
	if err := s.persistRoomLocked(rec); err != nil {
		return Message{}, 0, err
	}

	expiresAt := rec.LastActive + ttlMs
	if s.hub != nil {
		s.hub.Broadcast(key, "message", map[string]any{
			"message":   msg,
			"expiresAt": expiresAt,
		})
	}
	return msg, expiresAt, nil
}

func (s *Store) AddImage(roomID, clientID, senderName, origName string, r io.Reader) (Message, int64, error) {
	roomID, err := normalizeRoomID(roomID)
	if err != nil {
		return Message{}, 0, err
	}

	// Read only the first 512 bytes to sniff magic bytes before streaming to disk
	headerBuf := make([]byte, 512)
	nHead, headErr := io.ReadFull(r, headerBuf)
	if headErr != nil && !errors.Is(headErr, io.EOF) && !errors.Is(headErr, io.ErrUnexpectedEOF) {
		return Message{}, 0, headErr
	}
	header := headerBuf[:nHead]
	if len(header) == 0 {
		return Message{}, 0, errInvalidImage
	}

	mimeType, ext, ok := detectAllowedImage(header)
	if !ok {
		return Message{}, 0, errInvalidImage
	}

	safeName := sanitizeImageFileName(origName, ext)
	key := roomKeyFor(roomID)
	msgID := newID()
	storedFile := msgID + ext

	// Stream directly to a temporary file inside roomsDir (keeps RAM usage low on 1GB VPS)
	tmpFile, err := os.CreateTemp(s.roomsDir, ".upload-*")
	if err != nil {
		return Message{}, 0, err
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmpFile.Write(header); err != nil {
		_ = tmpFile.Close()
		return Message{}, 0, err
	}
	remainingCap := s.cfg.MaxImageBytes - int64(len(header)) + 1
	if remainingCap < 0 {
		_ = tmpFile.Close()
		return Message{}, 0, errImageTooLarge
	}
	nRest, err := io.Copy(tmpFile, io.LimitReader(r, remainingCap))
	if closeErr := tmpFile.Close(); err == nil && closeErr != nil {
		err = closeErr
	}
	if err != nil {
		return Message{}, 0, err
	}

	totalSize := int64(len(header)) + nRest
	if totalSize > s.cfg.MaxImageBytes {
		return Message{}, 0, errImageTooLarge
	}

	now := time.Now().UnixMilli()
	ttlMs := s.cfg.RoomTTL.Milliseconds()

	s.mu.Lock()
	defer s.mu.Unlock()

	// Evict oldest rooms if disk quota would be exceeded
	s.evictForQuotaLocked(totalSize, key)

	rec := s.getOrCreateRoomLocked(roomID, key, now)
	dirPath := filepath.Join(s.roomsDir, key)
	if err := os.MkdirAll(dirPath, 0o755); err != nil {
		return Message{}, 0, err
	}
	filePath := filepath.Join(dirPath, storedFile)
	if err := os.Rename(tmpPath, filePath); err != nil {
		return Message{}, 0, err
	}
	cleanupTmp = false
	_ = os.Chmod(filePath, 0o644)

	msg := Message{
		ID:         msgID,
		RoomID:     roomID,
		Type:       "image",
		ClientID:   sanitizeClientID(clientID),
		SenderName: sanitizeOptionalName(senderName),
		FileName:   safeName,
		StoredFile: storedFile,
		MimeType:   mimeType,
		Size:       totalSize,
		CreatedAt:  now,
	}
	s.populateMediaURLs(&msg)
	rec.Messages = append(rec.Messages, msg)
	rec.LastActive = now
	s.totalDiskBytes += msg.Size
	s.trimRoomMessagesLocked(rec)
	if err := s.persistRoomLocked(rec); err != nil {
		return Message{}, 0, err
	}

	publicMsg := msg
	publicMsg.StoredFile = ""
	expiresAt := rec.LastActive + ttlMs

	if s.hub != nil {
		s.hub.Broadcast(key, "message", map[string]any{
			"message":   publicMsg,
			"expiresAt": expiresAt,
		})
	}
	return publicMsg, expiresAt, nil
}

func (s *Store) AddFile(roomID, clientID, senderName, origName string, r io.Reader) (Message, int64, error) {
	roomID, err := normalizeRoomID(roomID)
	if err != nil {
		return Message{}, 0, err
	}

	safeName := sanitizeGeneralFileName(origName)
	key := roomKeyFor(roomID)
	msgID := newID()
	storedFile := msgID + ".bin"

	// Stream directly to a temporary file inside roomsDir (keeps RAM usage minimal)
	tmpFile, err := os.CreateTemp(s.roomsDir, ".upload-*")
	if err != nil {
		return Message{}, 0, err
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	totalSize, err := io.Copy(tmpFile, io.LimitReader(r, s.cfg.MaxFileBytes+1))
	if closeErr := tmpFile.Close(); err == nil && closeErr != nil {
		err = closeErr
	}
	if err != nil {
		return Message{}, 0, err
	}
	if totalSize == 0 {
		return Message{}, 0, errEmptyFile
	}
	if totalSize > s.cfg.MaxFileBytes {
		return Message{}, 0, errFileTooLarge
	}

	now := time.Now().UnixMilli()
	ttlMs := s.cfg.RoomTTL.Milliseconds()
	fileExpiresAt := now + s.cfg.FileTTL.Milliseconds()

	s.mu.Lock()
	defer s.mu.Unlock()

	// Evict oldest rooms if disk quota would be exceeded
	s.evictForQuotaLocked(totalSize, key)

	rec := s.getOrCreateRoomLocked(roomID, key, now)
	dirPath := filepath.Join(s.roomsDir, key)
	if err := os.MkdirAll(dirPath, 0o755); err != nil {
		return Message{}, 0, err
	}
	filePath := filepath.Join(dirPath, storedFile)
	if err := os.Rename(tmpPath, filePath); err != nil {
		return Message{}, 0, err
	}
	cleanupTmp = false
	_ = os.Chmod(filePath, 0o644)

	msg := Message{
		ID:            msgID,
		RoomID:        roomID,
		Type:          "file",
		ClientID:      sanitizeClientID(clientID),
		SenderName:    sanitizeOptionalName(senderName),
		FileName:      safeName,
		StoredFile:    storedFile,
		MimeType:      "application/octet-stream",
		Size:          totalSize,
		FileExpiresAt: fileExpiresAt,
		Expired:       false,
		CreatedAt:     now,
	}
	s.populateMediaURLs(&msg)
	rec.Messages = append(rec.Messages, msg)
	rec.LastActive = now
	s.totalDiskBytes += msg.Size
	s.trimRoomMessagesLocked(rec)
	if err := s.persistRoomLocked(rec); err != nil {
		return Message{}, 0, err
	}

	publicMsg := msg
	publicMsg.StoredFile = ""
	expiresAt := rec.LastActive + ttlMs

	if s.hub != nil {
		s.hub.Broadcast(key, "message", map[string]any{
			"message":   publicMsg,
			"expiresAt": expiresAt,
		})
	}
	return publicMsg, expiresAt, nil
}

func (s *Store) GetStoredFile(roomID, msgID string) (filePath, fileName, mimeType, msgType string, err error) {
	roomID, err = normalizeRoomID(roomID)
	if err != nil {
		return "", "", "", "", err
	}
	key := roomKeyFor(roomID)
	now := time.Now().UnixMilli()
	ttlMs := s.cfg.RoomTTL.Milliseconds()

	s.mu.Lock()
	defer s.mu.Unlock()

	rec, ok := s.rooms[key]
	if !ok || now-rec.LastActive >= ttlMs {
		return "", "", "", "", errMessageNotFound
	}
	for i := range rec.Messages {
		m := &rec.Messages[i]
		if m.ID != msgID {
			continue
		}
		if m.Type == "image" && m.StoredFile != "" {
			return filepath.Join(s.roomsDir, key, m.StoredFile), m.FileName, m.MimeType, m.Type, nil
		}
		if m.Type == "file" {
			if m.Expired || (m.FileExpiresAt > 0 && now >= m.FileExpiresAt) || m.StoredFile == "" {
				if !m.Expired || m.StoredFile != "" {
					if m.StoredFile != "" {
						_ = os.Remove(filepath.Join(s.roomsDir, key, m.StoredFile))
						s.totalDiskBytes -= m.Size
						if s.totalDiskBytes < 0 {
							s.totalDiskBytes = 0
						}
					}
					m.Expired = true
					m.StoredFile = ""
					m.DownloadURL = ""
					_ = s.persistRoomLocked(rec)
					if s.hub != nil {
						s.hub.Broadcast(key, "file_expired", map[string]any{
							"ids": []string{m.ID},
						})
					}
				}
				return "", "", "", "", errFileExpired
			}
			return filepath.Join(s.roomsDir, key, m.StoredFile), m.FileName, m.MimeType, m.Type, nil
		}
	}
	return "", "", "", "", errMessageNotFound
}

func (s *Store) DeleteMessage(roomID, msgID string) error {
	roomID, err := normalizeRoomID(roomID)
	if err != nil {
		return err
	}
	key := roomKeyFor(roomID)

	s.mu.Lock()
	defer s.mu.Unlock()

	rec, ok := s.rooms[key]
	if !ok {
		return errMessageNotFound
	}
	idx := -1
	for i, m := range rec.Messages {
		if m.ID == msgID {
			idx = i
			break
		}
	}
	if idx == -1 {
		return errMessageNotFound
	}

	removed := rec.Messages[idx]
	if (removed.Type == "image" || removed.Type == "file") && removed.StoredFile != "" {
		_ = os.Remove(filepath.Join(s.roomsDir, key, removed.StoredFile))
		s.totalDiskBytes -= removed.Size
		if s.totalDiskBytes < 0 {
			s.totalDiskBytes = 0
		}
	}
	rec.Messages = append(rec.Messages[:idx], rec.Messages[idx+1:]...)

	if len(rec.Messages) == 0 {
		s.deleteRoomLocked(key, false)
	} else {
		_ = s.persistRoomLocked(rec)
	}

	if s.hub != nil {
		s.hub.Broadcast(key, "delete", map[string]any{
			"id": msgID,
		})
	}
	return nil
}

func (s *Store) ClearRoom(roomID string) error {
	roomID, err := normalizeRoomID(roomID)
	if err != nil {
		return err
	}
	key := roomKeyFor(roomID)

	s.mu.Lock()
	rec, existed := s.rooms[key]
	var msgCount, imgCount, fileCount int
	var diskBytes int64
	if existed {
		msgCount = len(rec.Messages)
		for _, m := range rec.Messages {
			if m.StoredFile != "" {
				diskBytes += m.Size
			}
			if m.Type == "image" {
				imgCount++
			} else if m.Type == "file" {
				fileCount++
			}
		}
	}
	s.deleteRoomLocked(key, false)
	bark := s.bark
	s.mu.Unlock()

	if s.hub != nil {
		s.hub.Broadcast(key, "clear", map[string]any{
			"reason": "manual",
		})
	}
	if existed && bark != nil {
		body := fmt.Sprintf("房间：%s\n已清理：%d 条消息（含 %d 张图片、%d 个文件，%s）", roomID, msgCount, imgCount, fileCount, formatBytesHuman(diskBytes))
		bark.Notify("clear", "RoomDrop · 房间已清空", body, roomID)
	}
	return nil
}

func (s *Store) expireRoomFilesLocked(rec *roomRecord, now int64) []string {
	var expiredIDs []string
	for i := range rec.Messages {
		m := &rec.Messages[i]
		if m.Type != "file" || m.Expired {
			continue
		}
		if m.FileExpiresAt > 0 && now >= m.FileExpiresAt {
			if m.StoredFile != "" {
				_ = os.Remove(filepath.Join(s.roomsDir, rec.RoomKey, m.StoredFile))
				s.totalDiskBytes -= m.Size
				if s.totalDiskBytes < 0 {
					s.totalDiskBytes = 0
				}
			}
			m.Expired = true
			m.StoredFile = ""
			m.DownloadURL = ""
			expiredIDs = append(expiredIDs, m.ID)
		}
	}
	return expiredIDs
}

func (s *Store) CleanupExpiredFiles() int {
	now := time.Now().UnixMilli()
	type notifyItem struct {
		key string
		ids []string
	}
	var notifications []notifyItem
	totalExpired := 0

	s.mu.Lock()
	for key, rec := range s.rooms {
		if ids := s.expireRoomFilesLocked(rec, now); len(ids) > 0 {
			_ = s.persistRoomLocked(rec)
			totalExpired += len(ids)
			notifications = append(notifications, notifyItem{key: key, ids: ids})
		}
	}
	s.mu.Unlock()

	if s.hub != nil {
		for _, n := range notifications {
			s.hub.Broadcast(n.key, "file_expired", map[string]any{
				"ids": n.ids,
			})
		}
	}
	return totalExpired
}

func (s *Store) CleanupExpired() int {
	now := time.Now().UnixMilli()
	ttlMs := s.cfg.RoomTTL.Milliseconds()

	type expiredSummary struct {
		roomID    string
		msgCount  int
		imgCount  int
		fileCount int
		diskBytes int64
	}
	var expired []expiredSummary

	s.mu.Lock()
	for key, rec := range s.rooms {
		if now-rec.LastActive >= ttlMs {
			sum := expiredSummary{roomID: rec.RoomID, msgCount: len(rec.Messages)}
			for _, m := range rec.Messages {
				if m.StoredFile != "" {
					sum.diskBytes += m.Size
				}
				if m.Type == "image" {
					sum.imgCount++
				} else if m.Type == "file" {
					sum.fileCount++
				}
			}
			expired = append(expired, sum)
			s.deleteRoomLocked(key, true)
		}
	}
	bark := s.bark
	s.mu.Unlock()

	if bark != nil {
		for _, e := range expired {
			body := fmt.Sprintf("房间：%s\n超过 2 小时无活动已自动销毁\n清理：%d 条消息（含 %d 张图片、%d 个文件，%s）",
				e.roomID, e.msgCount, e.imgCount, e.fileCount, formatBytesHuman(e.diskBytes))
			bark.Notify("expire", "RoomDrop · 房间到期销毁", body, e.roomID)
		}
	}
	return len(expired)
}

func (s *Store) getOrCreateRoomLocked(roomID, key string, now int64) *roomRecord {
	if rec, ok := s.rooms[key]; ok {
		return rec
	}
	rec := &roomRecord{
		RoomID:     roomID,
		RoomKey:    key,
		CreatedAt:  now,
		LastActive: now,
		Messages:   make([]Message, 0, 16),
	}
	s.rooms[key] = rec
	return rec
}

func (s *Store) trimRoomMessagesLocked(rec *roomRecord) {
	if len(rec.Messages) <= defaultMaxRoomMessages {
		return
	}
	excess := len(rec.Messages) - defaultMaxRoomMessages
	for i := 0; i < excess; i++ {
		old := rec.Messages[i]
		if (old.Type == "image" || old.Type == "file") && old.StoredFile != "" {
			_ = os.Remove(filepath.Join(s.roomsDir, rec.RoomKey, old.StoredFile))
			s.totalDiskBytes -= old.Size
			if s.totalDiskBytes < 0 {
				s.totalDiskBytes = 0
			}
		}
	}
	rec.Messages = append([]Message(nil), rec.Messages[excess:]...)
}

func (s *Store) deleteRoomLocked(key string, broadcastExpired bool) {
	rec, ok := s.rooms[key]
	if ok {
		for _, m := range rec.Messages {
			if (m.Type == "image" || m.Type == "file") && m.StoredFile != "" {
				s.totalDiskBytes -= m.Size
			}
		}
		if s.totalDiskBytes < 0 {
			s.totalDiskBytes = 0
		}
		delete(s.rooms, key)
	}
	_ = os.RemoveAll(filepath.Join(s.roomsDir, key))
	if broadcastExpired && s.hub != nil {
		s.hub.Broadcast(key, "clear", map[string]any{
			"reason": "expired",
		})
	}
}

func (s *Store) evictForQuotaLocked(incoming int64, keepKey string) {
	if s.totalDiskBytes+incoming <= s.cfg.MaxTotalBytes {
		return
	}
	candidates := make([]*roomRecord, 0, len(s.rooms))
	for k, r := range s.rooms {
		if k == keepKey {
			continue
		}
		candidates = append(candidates, r)
	}
	sort.Slice(candidates, func(i, j int) bool {
		return candidates[i].LastActive < candidates[j].LastActive
	})
	for _, c := range candidates {
		if s.totalDiskBytes+incoming <= s.cfg.MaxTotalBytes {
			break
		}
		var freed int64
		for _, m := range c.Messages {
			if (m.Type == "image" || m.Type == "file") && m.StoredFile != "" {
				freed += m.Size
			}
		}
		evictedRoom := c.RoomID
		s.deleteRoomLocked(c.RoomKey, true)
		if s.bark != nil {
			body := fmt.Sprintf("存储接近上限，已自动淘汰最旧房间「%s」（释放 %s）", evictedRoom, formatBytesHuman(freed))
			s.bark.Notify("evict", "RoomDrop · 存储配额淘汰", body, evictedRoom)
		}
	}
}

func detectAllowedImage(data []byte) (mimeType, ext string, ok bool) {
	// Check standard magic bytes via net/http first
	detected := http.DetectContentType(data)
	switch detected {
	case "image/jpeg":
		return "image/jpeg", ".jpg", true
	case "image/png":
		return "image/png", ".png", true
	case "image/gif":
		return "image/gif", ".gif", true
	case "image/webp":
		return "image/webp", ".webp", true
	case "image/bmp":
		return "image/bmp", ".bmp", true
	}

	// Check ISO Base Media File Format (ftyp box) for AVIF / HEIC / HEIF (major & compatible brands)
	if len(data) >= 12 && bytes.Equal(data[4:8], []byte("ftyp")) {
		limit := len(data)
		if limit > 64 {
			limit = 64
		}
		header := string(data[8:limit])
		switch {
		case strings.Contains(header, "avif") || strings.Contains(header, "avis"):
			return "image/avif", ".avif", true
		case strings.Contains(header, "heic") || strings.Contains(header, "heix") ||
			strings.Contains(header, "hevc") || strings.Contains(header, "hevx"):
			return "image/heic", ".heic", true
		case strings.Contains(header, "mif1") || strings.Contains(header, "msf1") || strings.Contains(header, "heif"):
			return "image/heif", ".heif", true
		}
	}
	return "", "", false
}

func sanitizeImageFileName(raw, fallbackExt string) string {
	base := filepath.Base(strings.TrimSpace(raw))
	if base == "" || base == "." || base == "/" {
		return "image-" + time.Now().Format("150405") + fallbackExt
	}
	var b strings.Builder
	for _, r := range base {
		if r == '"' || r == '\\' || r == '/' || r == ';' || r < 32 || r == 127 {
			b.WriteRune('_')
		} else {
			b.WriteRune(r)
		}
	}
	name := strings.TrimSpace(b.String())
	if name == "" {
		return "image-" + time.Now().Format("150405") + fallbackExt
	}
	// Ensure file extension matches detected image type if missing or non-image
	curExt := strings.ToLower(filepath.Ext(name))
	allowedExts := map[string]bool{
		".jpg": true, ".jpeg": true, ".png": true, ".gif": true,
		".webp": true, ".bmp": true, ".avif": true, ".heic": true, ".heif": true,
	}
	if !allowedExts[curExt] {
		name += fallbackExt
	}
	return name
}

func sanitizeGeneralFileName(raw string) string {
	cleaned := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	base := filepath.Base(cleaned)
	if base == "" || base == "." || base == "/" || base == ".." {
		return "file-" + time.Now().Format("150405")
	}
	var b strings.Builder
	count := 0
	for _, r := range base {
		if r == '"' || r == '\\' || r == '/' || r == ';' || r < 32 || r == 127 {
			b.WriteRune('_')
		} else {
			b.WriteRune(r)
		}
		count++
		if count >= 160 {
			break
		}
	}
	name := strings.TrimSpace(b.String())
	if name == "" || name == "." || name == ".." {
		return "file-" + time.Now().Format("150405")
	}
	return name
}

func sanitizeClientID(id string) string {
	id = strings.TrimSpace(id)
	if len(id) > 64 {
		id = id[:64]
	}
	return id
}

func sanitizeOptionalName(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	var b strings.Builder
	count := 0
	for _, r := range s {
		if r < 32 || r == 127 {
			continue
		}
		b.WriteRune(r)
		count++
		if count >= 24 {
			break
		}
	}
	return strings.TrimSpace(b.String())
}

func sanitizeDeviceLabel(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "未知设备"
	}
	var b strings.Builder
	count := 0
	for _, r := range s {
		if r < 32 || r == 127 {
			continue
		}
		b.WriteRune(r)
		count++
		if count >= 40 {
			break
		}
	}
	out := strings.TrimSpace(b.String())
	if out == "" {
		return "未知设备"
	}
	return out
}
