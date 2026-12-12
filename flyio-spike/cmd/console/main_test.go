package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestOperatorConsoleAccess(t *testing.T) {
	const password = "test-password-unused-outside-the-test"
	c := console{host: "127.0.0.1:17878", origin: "http://127.0.0.1:17878", password: password}
	for _, tc := range []struct {
		name, url, origin string
		authenticated     bool
		want              int
	}{
		{"unauthenticated page", c.origin + "/", "", false, http.StatusUnauthorized},
		{"authenticated page", c.origin + "/", "", true, http.StatusOK},
		{"foreign host", "http://example.test/", "", true, http.StatusForbidden},
		{"foreign terminal origin", c.origin + "/terminal", "http://example.test", true, http.StatusForbidden},
		{"missing terminal origin", c.origin + "/terminal", "", true, http.StatusForbidden},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, tc.url, nil)
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			if tc.authenticated {
				req.SetBasicAuth("reprobox", password)
			}
			result := httptest.NewRecorder()
			c.handler().ServeHTTP(result, req)
			if result.Code != tc.want {
				t.Fatalf("status is %d, want %d", result.Code, tc.want)
			}
		})
	}
}
