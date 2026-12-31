package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const maxStoredDevices = 500

type DeviceRecord struct {
	Fingerprint string `json:"fingerprint"`
	Alias       string `json:"alias"`
	Device      string `json:"device,omitempty"`
	UpdatedAt   int64  `json:"updatedAt"`
	LastSeen    int64  `json:"lastSeen"`
}

type DeviceStore struct {
	mu      sync.RWMutex
	path    string
	records map[string]DeviceRecord
}

func NewDeviceStore(dataDir string) (*DeviceStore, error) {
	if dataDir == "" {
		dataDir = "./data"
	}
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	ds := &DeviceStore{
		path:    filepath.Join(dataDir, "devices.json"),
		records: make(map[string]DeviceRecord),
	}
	if err := ds.load(); err != nil {
		return nil, err
	}
	return ds, nil
}

func (ds *DeviceStore) load() error {
	raw, err := os.ReadFile(ds.path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var list []DeviceRecord
	if err := json.Unmarshal(raw, &list); err != nil {
		// Ignore corrupted cache file rather than blocking server startup
		return nil
	}
	for _, rec := range list {
		fp := sanitizeFingerprint(rec.Fingerprint)
		alias := sanitizeOptionalName(rec.Alias)
		if fp == "" || alias == "" {
			continue
		}
		rec.Fingerprint = fp
		rec.Alias = alias
		rec.Device = sanitizeDeviceLabel(rec.Device)
		ds.records[fp] = rec
	}
	return nil
}

func (ds *DeviceStore) persistLocked() error {
	list := make([]DeviceRecord, 0, len(ds.records))
	for _, rec := range ds.records {
		list = append(list, rec)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].LastSeen != list[j].LastSeen {
			return list[i].LastSeen > list[j].LastSeen
		}
		return list[i].Fingerprint < list[j].Fingerprint
	})
	data, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	tmpPath := ds.path + ".tmp"
	if err := os.WriteFile(tmpPath, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmpPath, ds.path)
}

func (ds *DeviceStore) Lookup(fp string) (DeviceRecord, bool) {
	fp = sanitizeFingerprint(fp)
	if fp == "" {
		return DeviceRecord{}, false
	}
	ds.mu.RLock()
	rec, ok := ds.records[fp]
	ds.mu.RUnlock()
	return rec, ok
}

// Touch updates LastSeen and Device for an already-aliased fingerprint.
func (ds *DeviceStore) Touch(fp, device string) (DeviceRecord, bool) {
	fp = sanitizeFingerprint(fp)
	if fp == "" {
		return DeviceRecord{}, false
	}
	now := time.Now().UnixMilli()
	dev := sanitizeDeviceLabel(device)

	ds.mu.Lock()
	defer ds.mu.Unlock()

	rec, ok := ds.records[fp]
	if !ok {
		return DeviceRecord{}, false
	}
	changed := rec.Device != dev || now-rec.LastSeen > int64(5*time.Minute/time.Millisecond)
	rec.LastSeen = now
	if dev != "" {
		rec.Device = dev
	}
	ds.records[fp] = rec
	if changed {
		_ = ds.persistLocked()
	}
	return rec, true
}

// SetAlias stores or clears an alias for a fingerprint. Passing an empty alias removes it.
func (ds *DeviceStore) SetAlias(fp, alias, device string) (DeviceRecord, error) {
	fp = sanitizeFingerprint(fp)
	if fp == "" {
		return DeviceRecord{}, nil
	}
	cleaned := sanitizeOptionalName(alias)
	now := time.Now().UnixMilli()

	ds.mu.Lock()
	defer ds.mu.Unlock()

	if cleaned == "" {
		if _, existed := ds.records[fp]; existed {
			delete(ds.records, fp)
			return DeviceRecord{}, ds.persistLocked()
		}
		return DeviceRecord{}, nil
	}

	prev := ds.records[fp]
	dev := sanitizeDeviceLabel(device)
	if dev == "未知设备" && prev.Device != "" {
		dev = prev.Device
	}
	rec := DeviceRecord{
		Fingerprint: fp,
		Alias:       cleaned,
		Device:      dev,
		UpdatedAt:   now,
		LastSeen:    now,
	}
	ds.records[fp] = rec
	ds.evictLocked()
	if err := ds.persistLocked(); err != nil {
		return DeviceRecord{}, err
	}
	return rec, nil
}

func (ds *DeviceStore) evictLocked() {
	if len(ds.records) <= maxStoredDevices {
		return
	}
	list := make([]DeviceRecord, 0, len(ds.records))
	for _, rec := range ds.records {
		list = append(list, rec)
	}
	sort.Slice(list, func(i, j int) bool {
		return list[i].LastSeen < list[j].LastSeen
	})
	excess := len(list) - maxStoredDevices
	for i := 0; i < excess; i++ {
		delete(ds.records, list[i].Fingerprint)
	}
}

func sanitizeFingerprint(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if len(s) < 8 || len(s) > 64 {
		return ""
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isHex := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')
		if !isHex {
			return ""
		}
	}
	return s
}

func shortFingerprintTag(fp string) string {
	fp = sanitizeFingerprint(fp)
	if fp == "" {
		return ""
	}
	if len(fp) > 4 {
		fp = fp[:4]
	}
	return "#" + strings.ToUpper(fp)
}
