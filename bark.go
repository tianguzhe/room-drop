package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

type BarkConfig struct {
	Endpoint      string // e.g. https://api.day.app/<device_key>
	Group         string // default: RoomDrop
	PublicBaseURL string // e.g. https://send.example.com
	Events        string // comma-separated: create,join,clear,expire,evict (empty = all)
}

type barkPayload struct {
	Title string `json:"title"`
	Body  string `json:"body"`
	Group string `json:"group,omitempty"`
	URL   string `json:"url,omitempty"`
}

type barkJob struct {
	event   string
	payload barkPayload
}

type BarkNotifier struct {
	endpoint      string
	group         string
	publicBaseURL string
	allowedEvents map[string]bool
	client        *http.Client
	ch            chan barkJob
	stopOnce      sync.Once
	stopCh        chan struct{}
	wg            sync.WaitGroup
}

func NewBarkNotifier(cfg BarkConfig, transport http.RoundTripper) *BarkNotifier {
	endpoint := strings.TrimRight(strings.TrimSpace(cfg.Endpoint), "/")
	if endpoint == "" {
		return nil
	}
	group := strings.TrimSpace(cfg.Group)
	if group == "" {
		group = "RoomDrop"
	}
	baseURL := strings.TrimRight(strings.TrimSpace(cfg.PublicBaseURL), "/")

	allowed := map[string]bool{
		"create": true,
		"join":   true,
		"clear":  true,
		"expire": true,
		"evict":  true,
	}
	if raw := strings.TrimSpace(cfg.Events); raw != "" {
		allowed = make(map[string]bool)
		for _, part := range strings.Split(raw, ",") {
			if k := strings.ToLower(strings.TrimSpace(part)); k != "" {
				allowed[k] = true
			}
		}
	}

	httpClient := &http.Client{
		Timeout:   5 * time.Second,
		Transport: transport,
	}

	b := &BarkNotifier{
		endpoint:      endpoint,
		group:         group,
		publicBaseURL: baseURL,
		allowedEvents: allowed,
		client:        httpClient,
		ch:            make(chan barkJob, 64),
		stopCh:        make(chan struct{}),
	}
	b.wg.Add(1)
	go b.worker()
	return b
}

func (b *BarkNotifier) Enabled(event string) bool {
	if b == nil {
		return false
	}
	return b.allowedEvents[event]
}

func (b *BarkNotifier) RoomURL(roomID string) string {
	if b == nil || b.publicBaseURL == "" || roomID == "" {
		return ""
	}
	return b.publicBaseURL + "/r/" + url.PathEscape(roomID)
}

func (b *BarkNotifier) Notify(event, title, body, roomID string) {
	if !b.Enabled(event) {
		return
	}
	job := barkJob{
		event: event,
		payload: barkPayload{
			Title: title,
			Body:  body,
			Group: b.group,
			URL:   b.RoomURL(roomID),
		},
	}
	select {
	case b.ch <- job:
	default:
		log.Printf("[bark] queue full, dropped event=%s title=%q", event, title)
	}
}

func (b *BarkNotifier) Close() {
	if b == nil {
		return
	}
	b.stopOnce.Do(func() {
		close(b.stopCh)
	})
	b.wg.Wait()
}

func (b *BarkNotifier) worker() {
	defer b.wg.Done()
	for {
		select {
		case job := <-b.ch:
			b.deliver(job)
		case <-b.stopCh:
			// Drain queued notifications quickly on shutdown
			for {
				select {
				case job := <-b.ch:
					b.deliver(job)
				default:
					return
				}
			}
		}
	}
}

func (b *BarkNotifier) deliver(job barkJob) {
	raw, err := json.Marshal(job.payload)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.endpoint, bytes.NewReader(raw))
	if err != nil {
		log.Printf("[bark] build request failed: %v", err)
		return
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")

	resp, err := b.client.Do(req)
	if err != nil {
		log.Printf("[bark] send event=%s failed: %v", job.event, err)
		return
	}
	_ = resp.Body.Close()
	if resp.StatusCode >= 300 {
		log.Printf("[bark] send event=%s returned HTTP %d", job.event, resp.StatusCode)
	}
}

func formatBytesHuman(n int64) string {
	switch {
	case n < 1024:
		return fmt.Sprintf("%d B", n)
	case n < 1024*1024:
		return fmt.Sprintf("%.1f KB", float64(n)/1024.0)
	default:
		return fmt.Sprintf("%.2f MB", float64(n)/(1024.0*1024.0))
	}
}
