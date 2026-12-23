// Command plaincall serves the PlainCall web app and issues LiveKit tokens.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/mmrzaf/plaincall/internal/config"
	"github.com/mmrzaf/plaincall/internal/metrics"
	"github.com/mmrzaf/plaincall/internal/rtc"
	"github.com/mmrzaf/plaincall/internal/server"
	"github.com/mmrzaf/plaincall/web"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "healthcheck":
			os.Exit(healthcheck())
		case "version", "-version", "--version":
			fmt.Println(version)
			return
		}
	}

	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(logger); err != nil {
		logger.Error("plaincall stopped", "error", err)
		os.Exit(1)
	}
}

func run(logger *slog.Logger) error {
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		return fmt.Errorf("invalid configuration:\n%w", err)
	}
	assets, err := web.Assets()
	if err != nil {
		return fmt.Errorf("load web app: %w", err)
	}

	livekit := rtc.New(cfg.LiveKitAPIURL, cfg.LiveKitAPIKey, cfg.LiveKitAPISecret)
	srv := server.New(server.Options{
		Config:  cfg,
		LiveKit: livekit,
		Assets:  assets,
		Logger:  logger,
		Metrics: metrics.New(),
	})
	livekit.Observe(srv.ObserveLiveKit)

	httpServer := &http.Server{
		Addr:              cfg.Addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		// Longer than a waiting guest's request is held, plus LiveKit's answers.
		WriteTimeout: 45 * time.Second,
		IdleTimeout:  60 * time.Second,
	}
	httpServer.RegisterOnShutdown(srv.Drain)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go srv.Maintain(ctx)

	servers := []*http.Server{httpServer}
	if cfg.MetricsAddr != "" {
		servers = append(servers, &http.Server{
			Addr:              cfg.MetricsAddr,
			Handler:           srv.MetricsHandler(),
			ReadHeaderTimeout: 5 * time.Second,
			WriteTimeout:      10 * time.Second,
		})
	}

	failed := make(chan error, len(servers))
	logger.Info("listening", "addr", cfg.Addr, "metrics_addr", cfg.MetricsAddr, "version", version, "livekit", cfg.LiveKitURL, "keys", cfg.Keys.Len())
	for _, server := range servers {
		go func() { failed <- server.ListenAndServe() }()
	}

	// Either server failing to listen, or a signal, stops both.
	var stopped error
	select {
	case stopped = <-failed:
	case <-ctx.Done():
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for _, server := range servers {
		stopped = errors.Join(stopped, server.Shutdown(shutdown))
	}
	return stopped
}

// healthcheck probes the running server, for use as a container health check.
// It returns the process exit code.
func healthcheck() int {
	addr := os.Getenv("PLAINCALL_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return 1
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}

	client := http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get("http://" + net.JoinHostPort(host, port) + "/healthz")
	if err != nil {
		return 1
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}
