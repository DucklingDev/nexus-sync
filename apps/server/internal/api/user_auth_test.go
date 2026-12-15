package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/nexus-sync/nexus/apps/server/internal/auth"
)

func TestConsoleUserRegisterLoginAndLogout(t *testing.T) {
	srv, _ := newTestServer(t)

	// 1. Initially uninitialized
	stResp, err := http.Get(srv.URL + "/api/v1/auth/status")
	if err != nil || stResp.StatusCode != http.StatusOK {
		t.Fatalf("GET auth/status failed: %v", err)
	}
	var st struct {
		Initialized   bool `json:"initialized"`
		Authenticated bool `json:"authenticated"`
	}
	_ = json.NewDecoder(stResp.Body).Decode(&st)
	_ = stResp.Body.Close()
	if st.Initialized || st.Authenticated {
		t.Fatalf("expected uninitialized & unauthenticated, got %+v", st)
	}

	// 2. First admin user registers without bootstrap secret
	regBody, _ := json.Marshal(auth.RegisterUserInput{
		Username: "haonan",
		Password: "strong-password-123",
	})
	regResp, err := http.Post(srv.URL+"/api/v1/auth/register", "application/json", bytes.NewReader(regBody))
	if err != nil || regResp.StatusCode != http.StatusCreated {
		t.Fatalf("first register failed: err=%v status=%v", err, regResp.StatusCode)
	}
	var regRes auth.AuthSessionResult
	_ = json.NewDecoder(regResp.Body).Decode(&regRes)
	_ = regResp.Body.Close()
	if regRes.Token == "" || regRes.User.Username != "haonan" {
		t.Fatalf("unexpected register result: %+v", regRes)
	}

	// 3. Second user without bootstrap secret is rejected (403)
	reg2Body, _ := json.Marshal(auth.RegisterUserInput{
		Username: "stranger",
		Password: "password123",
	})
	reg2Resp, _ := http.Post(srv.URL+"/api/v1/auth/register", "application/json", bytes.NewReader(reg2Body))
	_ = reg2Resp.Body.Close()
	if reg2Resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for second register without secret, got %d", reg2Resp.StatusCode)
	}

	// 4. Wrong password login -> 401
	badLogin, _ := json.Marshal(auth.LoginInput{Username: "haonan", Password: "wrong"})
	badResp, _ := http.Post(srv.URL+"/api/v1/auth/login", "application/json", bytes.NewReader(badLogin))
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong password, got %d", badResp.StatusCode)
	}

	// 5. Valid login -> 200 and session token accesses admin/overview
	goodLogin, _ := json.Marshal(auth.LoginInput{Username: "haonan", Password: "strong-password-123"})
	goodResp, err := http.Post(srv.URL+"/api/v1/auth/login", "application/json", bytes.NewReader(goodLogin))
	if err != nil || goodResp.StatusCode != http.StatusOK {
		t.Fatalf("login failed: err=%v status=%v", err, goodResp.StatusCode)
	}
	var loginRes auth.AuthSessionResult
	_ = json.NewDecoder(goodResp.Body).Decode(&loginRes)
	_ = goodResp.Body.Close()

	ovReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/admin/overview", nil)
	ovReq.Header.Set("Authorization", "Bearer "+loginRes.Token)
	ovResp, err := http.DefaultClient.Do(ovReq)
	if err != nil || ovResp.StatusCode != http.StatusOK {
		t.Fatalf("admin overview with user session failed: err=%v status=%v", err, ovResp.StatusCode)
	}
	_ = ovResp.Body.Close()

	// 6. Logout revokes session -> subsequent overview returns 401
	loReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/auth/logout", nil)
	loReq.Header.Set("Authorization", "Bearer "+loginRes.Token)
	loResp, _ := http.DefaultClient.Do(loReq)
	_ = loResp.Body.Close()

	afterReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/admin/overview", nil)
	afterReq.Header.Set("Authorization", "Bearer "+loginRes.Token)
	afterResp, _ := http.DefaultClient.Do(afterReq)
	_ = afterResp.Body.Close()
	if afterResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after logout, got %d", afterResp.StatusCode)
	}
}
