// The operator console binds only to loopback and uses the operator's existing
// Fly SSH identity to reach exactly one disposable sandbox.
package main

import (
	"context"
	"crypto/subtle"
	"embed"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

//go:embed ui/*
var ui embed.FS

type console struct {
	origin   string
	host     string
	password string
	command  []string
	active   chan struct{}
}

func main() {
	port := flag.Int("port", 17878, "loopback HTTP port")
	fly := flag.String("fly", "flyctl", "Fly CLI executable")
	app := flag.String("app", "", "private Fly app")
	machine := flag.String("machine", "", "exact sandbox Machine ID")
	flag.Parse()
	password := os.Getenv("REPROBOX_CONSOLE_PASSWORD")
	if *app == "" || *machine == "" || len(password) < 24 {
		log.Fatal("set --app, --machine and REPROBOX_CONSOLE_PASSWORD (at least 24 characters)")
	}
	address := fmt.Sprintf("127.0.0.1:%d", *port)
	c := console{
		origin: "http://" + address, host: address, password: password,
		command: []string{*fly, "ssh", "console", "--quiet", "--pty", "--app", *app, "--machine", *machine,
			"--command", "docker exec -it --user 10001:10001 -e TERM=dumb reprobox-client /bin/sh"},
		active: make(chan struct{}, 1),
	}
	server := &http.Server{Handler: c.handler(), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 * 1024}
	listener, err := net.Listen("tcp4", address)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("operator console at %s (username reprobox)", c.origin)
	log.Fatal(server.Serve(listener))
}

func (c console) handler() http.Handler {
	files, err := fs.Sub(ui, "ui")
	if err != nil {
		panic(err)
	}
	mux := http.NewServeMux()
	mux.Handle("GET /", http.FileServerFS(files))
	mux.HandleFunc("GET /terminal", c.terminal)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'self'; connect-src 'self' ws://"+c.host+"; frame-ancestors 'none'; form-action 'self'")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		if r.Host != c.host {
			http.Error(w, "invalid host", http.StatusForbidden)
			return
		}
		user, password, ok := r.BasicAuth()
		if !ok || user != "reprobox" || subtle.ConstantTimeCompare([]byte(password), []byte(c.password)) != 1 {
			w.Header().Set("WWW-Authenticate", `Basic realm="reprobox"`)
			http.Error(w, "authentication required", http.StatusUnauthorized)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func quoteCommand(args []string) string {
	quoted := make([]string, len(args))
	for i, arg := range args {
		quoted[i] = "'" + strings.ReplaceAll(arg, "'", "'\"'\"'") + "'"
	}
	return "stty rows 24 cols 80 && exec " + strings.Join(quoted, " ")
}

func (c console) terminal(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Origin") != c.origin {
		http.Error(w, "invalid origin", http.StatusForbidden)
		return
	}
	select {
	case c.active <- struct{}{}:
		defer func() { <-c.active }()
	default:
		http.Error(w, "terminal already open", http.StatusConflict)
		return
	}
	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return r.Header.Get("Origin") == c.origin }}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	conn.SetReadLimit(4096)
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Minute)
	defer cancel()
	command := exec.CommandContext(ctx, "script", "--quiet", "--flush", "--return", "--echo", "never", "--command", quoteCommand(c.command), "/dev/null")
	command.Env = append(os.Environ(), "TERM=dumb")
	// Keep the console credential out of the Fly CLI subprocess.
	command.Env = removePassword(command.Env)
	input, err := command.StdinPipe()
	if err != nil {
		return
	}
	output, err := command.StdoutPipe()
	if err != nil {
		return
	}
	command.Stderr = io.Discard
	if err := command.Start(); err != nil {
		_ = conn.WriteMessage(websocket.TextMessage, []byte("could not start Fly SSH\n"))
		return
	}
	defer func() {
		cancel()
		_ = input.Close()
		_ = command.Wait()
	}()
	go func() {
		defer cancel()
		for {
			_, payload, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if _, err := input.Write(payload); err != nil {
				return
			}
		}
	}()
	buffer := make([]byte, 4096)
	for {
		size, err := output.Read(buffer)
		if size > 0 {
			_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if conn.WriteMessage(websocket.BinaryMessage, buffer[:size]) != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func removePassword(env []string) []string {
	next := env[:0]
	for _, variable := range env {
		if !strings.HasPrefix(variable, "REPROBOX_CONSOLE_PASSWORD=") {
			next = append(next, variable)
		}
	}
	return next
}
