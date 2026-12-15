package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/nexus-sync/nexus/apps/server/internal/auth"
	"github.com/nexus-sync/nexus/apps/server/internal/ws"
)

type Server struct {
	authSvc *auth.Service
	hub     *ws.Hub
	mux     *http.ServeMux
}

func NewServer(authSvc *auth.Service, hub *ws.Hub) *Server {
	s := &Server{
		authSvc: authSvc,
		hub:     hub,
		mux:     http.NewServeMux(),
	}
	s.routes()
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	s.mux.ServeHTTP(w, r)
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /api/v1/health", s.handleHealth)
	s.mux.HandleFunc("POST /api/v1/devices/register", s.handleRegisterDevice)
	s.mux.HandleFunc("GET /api/v1/devices", s.handleListDevices)
	s.mux.HandleFunc("POST /api/v1/devices/{id}/revoke", s.handleRevokeDevice)
	s.mux.HandleFunc("GET /api/v1/ws", s.handleWS)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":          "ok",
		"protocolVersion": ws.ProtocolVersion,
		"serverTime":      time.Now().UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleRegisterDevice(w http.ResponseWriter, r *http.Request) {
	var input auth.RegisterInput
	if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}

	res, err := s.authSvc.RegisterDevice(r.Context(), input)
	if err != nil {
		switch {
		case errors.Is(err, auth.ErrInvalidBootstrapSecret):
			writeError(w, http.StatusUnauthorized, err.Error())
		case errors.Is(err, auth.ErrInvalidPlatform):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to register device")
		}
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleListDevices(w http.ResponseWriter, r *http.Request) {
	if _, err := s.authenticateRequest(r); err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	devices, err := s.authSvc.ListDevices(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list devices")
		return
	}
	for i := range devices {
		devices[i].Online = s.hub.IsOnline(devices[i].ID)
	}
	writeJSON(w, http.StatusOK, map[string]any{"devices": devices})
}

func (s *Server) handleRevokeDevice(w http.ResponseWriter, r *http.Request) {
	if _, err := s.authenticateRequest(r); err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	deviceID := r.PathValue("id")
	if err := s.authSvc.RevokeDevice(r.Context(), deviceID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to revoke device")
		return
	}
	s.hub.Disconnect(deviceID)
	writeJSON(w, http.StatusOK, map[string]any{"revoked": true, "deviceId": deviceID})
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	device, err := s.authenticateRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	s.hub.ServeWS(w, r, device)
}

func (s *Server) authenticateRequest(r *http.Request) (*auth.Device, error) {
	token := ""
	if header := r.Header.Get("Authorization"); strings.HasPrefix(header, "Bearer ") {
		token = strings.TrimPrefix(header, "Bearer ")
	} else if q := r.URL.Query().Get("token"); q != "" {
		// Browser/Mobile WebSocket API cannot set custom Authorization headers.
		token = q
	}
	return s.authSvc.Authenticate(r.Context(), token)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}
