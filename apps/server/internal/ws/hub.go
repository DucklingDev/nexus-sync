package ws

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/nexus-sync/nexus/apps/server/internal/auth"
)

const ProtocolVersion = 1

type Message struct {
	Type    string          `json:"type"`
	ID      string          `json:"id,omitempty"`
	TS      int64           `json:"ts"`
	Payload json.RawMessage `json:"payload,omitempty"`
}

type WelcomePayload struct {
	ProtocolVersion int    `json:"protocolVersion"`
	DeviceID        string `json:"deviceId"`
	ServerTime      string `json:"serverTime"`
	OnlineDevices   int    `json:"onlineDevices"`
}

type client struct {
	deviceID string
	conn     *websocket.Conn
	send     chan []byte
}

type Hub struct {
	changes  chan struct{}
	mu       sync.RWMutex
	clients  map[string]*client
	authSvc  *auth.Service
	upgrader websocket.Upgrader
}

func NewHub(authSvc *auth.Service) *Hub {
	return &Hub{
		changes: make(chan struct{}),
		clients: make(map[string]*client),
		authSvc: authSvc,
		upgrader: websocket.Upgrader{
			ReadBufferSize:  4096,
			WriteBufferSize: 4096,
			CheckOrigin: func(r *http.Request) bool {
				// Obsidian desktop/mobile clients connect from app:// or capacitor:// origins.
				return true
			},
		},
	}
}

func (h *Hub) IsOnline(deviceID string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	_, ok := h.clients[deviceID]
	return ok
}

func (h *Hub) OnlineCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.clients)
}

func (h *Hub) Disconnect(deviceID string) {
	h.mu.Lock()
	c, ok := h.clients[deviceID]
	if ok {
		delete(h.clients, deviceID)
	}
	h.mu.Unlock()
	if ok {
		_ = c.conn.Close()
		h.NotifyConsole()
	}
}

// Subscriptions only signal invalidation. No device payload or user
// credentials are forwarded to the browser.
func (h *Hub) Changes() <-chan struct{} {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.changes
}
func (h *Hub) NotifyConsole() {
	h.mu.Lock()
	defer h.mu.Unlock()
	close(h.changes)
	h.changes = make(chan struct{})
}

// BroadcastExcept sends a typed JSON message to all online devices except excludeDeviceID.
func (h *Hub) BroadcastExcept(excludeDeviceID, msgType string, payload any) {
	h.NotifyConsole()
	rawPayload, err := json.Marshal(payload)
	if err != nil {
		return
	}
	raw, err := json.Marshal(Message{
		Type:    msgType,
		TS:      time.Now().UnixMilli(),
		Payload: rawPayload,
	})
	if err != nil {
		return
	}

	h.mu.RLock()
	defer h.mu.RUnlock()
	for id, c := range h.clients {
		if id == excludeDeviceID {
			continue
		}
		select {
		case c.send <- raw:
		default:
		}
	}
}

func (h *Hub) ServeWS(w http.ResponseWriter, r *http.Request, device *auth.Device) {
	conn, err := h.upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("ws upgrade failed for device %s: %v", device.ID, err)
		return
	}

	c := &client{
		deviceID: device.ID,
		conn:     conn,
		send:     make(chan []byte, 32),
	}

	h.mu.Lock()
	if prev, exists := h.clients[device.ID]; exists {
		_ = prev.conn.Close()
	}
	h.clients[device.ID] = c
	onlineCount := len(h.clients)
	h.mu.Unlock()

	_ = h.authSvc.TouchLastSeen(context.Background(), device.ID)
	h.NotifyConsole()
	h.enqueueJSON(c, "welcome", WelcomePayload{
		ProtocolVersion: ProtocolVersion,
		DeviceID:        device.ID,
		ServerTime:      time.Now().UTC().Format(time.RFC3339),
		OnlineDevices:   onlineCount,
	})

	go h.writeLoop(c)
	h.readLoop(c)
}

func (h *Hub) readLoop(c *client) {
	defer func() {
		h.mu.Lock()
		if current, ok := h.clients[c.deviceID]; ok && current == c {
			delete(h.clients, c.deviceID)
		}
		h.mu.Unlock()
		h.NotifyConsole()
		close(c.send)
		_ = c.conn.Close()
		_ = h.authSvc.TouchLastSeen(context.Background(), c.deviceID)
	}()

	c.conn.SetReadLimit(1 << 20)
	_ = c.conn.SetReadDeadline(time.Now().Add(90 * time.Second))
	c.conn.SetPongHandler(func(string) error {
		_ = c.conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		return nil
	})

	for {
		_, data, err := c.conn.ReadMessage()
		if err != nil {
			return
		}
		_ = c.conn.SetReadDeadline(time.Now().Add(90 * time.Second))

		var msg Message
		if err := json.Unmarshal(data, &msg); err != nil {
			continue
		}

		switch msg.Type {
		case "ping":
			h.enqueueJSON(c, "pong", map[string]any{"serverTime": time.Now().UTC().Format(time.RFC3339)})
		case "hello":
			var hello struct {
				PluginVersion string `json:"pluginVersion"`
			}
			_ = json.Unmarshal(msg.Payload, &hello)
			_ = h.authSvc.UpdateDevicePluginVersion(context.Background(), c.deviceID, hello.PluginVersion)
			h.NotifyConsole()
		}
	}
}

func (h *Hub) writeLoop(c *client) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case data, ok := <-c.send:
			_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if !ok {
				_ = c.conn.WriteMessage(websocket.CloseMessage, []byte{})
				return
			}
			if err := c.conn.WriteMessage(websocket.TextMessage, data); err != nil {
				return
			}
		case <-ticker.C:
			_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}

func (h *Hub) enqueueJSON(c *client, msgType string, payload any) {
	rawPayload, err := json.Marshal(payload)
	if err != nil {
		return
	}
	raw, err := json.Marshal(Message{
		Type:    msgType,
		TS:      time.Now().UnixMilli(),
		Payload: rawPayload,
	})
	if err != nil {
		return
	}
	select {
	case c.send <- raw:
	default:
	}
}
