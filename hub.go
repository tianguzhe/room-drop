package main

import (
	"encoding/json"
	"sort"
	"sync"
)

type PeerInfo struct {
	ID          string `json:"id"`
	Fingerprint string `json:"fingerprint,omitempty"`
	Name        string `json:"name"`
	Device      string `json:"device"`
}

type sseEvent struct {
	Event string
	Data  []byte
}

type sseClient struct {
	peerID      string
	fingerprint string
	name        string
	device      string
	ch          chan sseEvent
}

type Hub struct {
	mu    sync.RWMutex
	rooms map[string]map[*sseClient]struct{}
}

func NewHub() *Hub {
	return &Hub{
		rooms: make(map[string]map[*sseClient]struct{}),
	}
}

func (h *Hub) Subscribe(roomKey, peerID, fingerprint, name, device string) (*sseClient, []string, []PeerInfo) {
	if name == "" {
		name = device
	}
	c := &sseClient{
		peerID:      peerID,
		fingerprint: fingerprint,
		name:        name,
		device:      device,
		ch:          make(chan sseEvent, 128),
	}
	h.mu.Lock()
	if h.rooms[roomKey] == nil {
		h.rooms[roomKey] = make(map[*sseClient]struct{})
	}
	h.rooms[roomKey][c] = struct{}{}
	peers, infos := h.peersLocked(roomKey)
	h.mu.Unlock()
	return c, peers, infos
}

func (h *Hub) UpdatePeerName(roomKey, peerID, fingerprint, name string) ([]string, []PeerInfo, PeerInfo, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	subs, ok := h.rooms[roomKey]
	if !ok {
		return []string{}, []PeerInfo{}, PeerInfo{}, false
	}

	// If peerID is supplied, discover its fingerprint so sibling tabs with the same fingerprint update too.
	targetFP := fingerprint
	if targetFP == "" && peerID != "" {
		for c := range subs {
			if c.peerID == peerID && c.fingerprint != "" {
				targetFP = c.fingerprint
				break
			}
		}
	}

	var actor PeerInfo
	found := false
	for c := range subs {
		matched := (peerID != "" && c.peerID == peerID) || (targetFP != "" && c.fingerprint == targetFP)
		if !matched {
			continue
		}
		if name == "" {
			c.name = c.device
		} else {
			c.name = name
		}
		if !found || (peerID != "" && c.peerID == peerID) {
			actor = PeerInfo{ID: c.peerID, Fingerprint: c.fingerprint, Name: c.name, Device: c.device}
		}
		found = true
	}
	if !found {
		return []string{}, []PeerInfo{}, PeerInfo{}, false
	}
	peers, infos := h.peersLocked(roomKey)
	return peers, infos, actor, true
}

func (h *Hub) Unsubscribe(roomKey string, c *sseClient) ([]string, []PeerInfo, PeerInfo) {
	h.mu.Lock()
	var peers []string
	var infos []PeerInfo
	actor := PeerInfo{ID: c.peerID, Fingerprint: c.fingerprint, Name: c.name, Device: c.device}
	if subs, ok := h.rooms[roomKey]; ok {
		delete(subs, c)
		if len(subs) == 0 {
			delete(h.rooms, roomKey)
		} else {
			peers, infos = h.peersLocked(roomKey)
		}
	}
	h.mu.Unlock()
	close(c.ch)
	if peers == nil {
		peers = []string{}
	}
	if infos == nil {
		infos = []PeerInfo{}
	}
	return peers, infos, actor
}

func (h *Hub) OnlineCount(roomKey string) int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.rooms[roomKey])
}

func (h *Hub) Peers(roomKey string) []string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	peers, _ := h.peersLocked(roomKey)
	return peers
}

func (h *Hub) peersLocked(roomKey string) ([]string, []PeerInfo) {
	subs := h.rooms[roomKey]
	if len(subs) == 0 {
		return []string{}, []PeerInfo{}
	}
	byID := make(map[string]PeerInfo, len(subs))
	for c := range subs {
		if c.peerID == "" {
			continue
		}
		if _, exists := byID[c.peerID]; !exists {
			name := c.name
			if name == "" {
				name = c.device
			}
			byID[c.peerID] = PeerInfo{ID: c.peerID, Fingerprint: c.fingerprint, Name: name, Device: c.device}
		}
	}
	ids := make([]string, 0, len(byID))
	for id := range byID {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	infos := make([]PeerInfo, 0, len(ids))
	for _, id := range ids {
		infos = append(infos, byID[id])
	}
	return ids, infos
}

func (h *Hub) Broadcast(roomKey string, event string, payload any) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	ev := sseEvent{Event: event, Data: raw}

	h.mu.RLock()
	subs := h.rooms[roomKey]
	for c := range subs {
		select {
		case c.ch <- ev:
		default:
		}
	}
	h.mu.RUnlock()
}
