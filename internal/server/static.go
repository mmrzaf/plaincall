package server

import (
	"bytes"
	"compress/gzip"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strings"
	"time"
)

// packAssets compresses the app's scripts and styles once, at startup. The
// calling library is over half a megabyte, and everyone's first call waits for it.
func packAssets(assets fs.FS) map[string][]byte {
	packed := make(map[string][]byte)
	for _, pattern := range []string{"assets/*.js", "assets/*.css"} {
		names, _ := fs.Glob(assets, pattern) // the patterns are well-formed
		for _, name := range names {
			data, err := fs.ReadFile(assets, name)
			if err != nil {
				continue // served, or refused, as it is
			}
			var out bytes.Buffer
			z, _ := gzip.NewWriterLevel(&out, gzip.BestCompression) // a valid level
			_, _ = z.Write(data)                                    // a buffer takes every write
			_ = z.Close()
			if out.Len() < len(data) {
				packed[name] = out.Bytes()
			}
		}
	}
	return packed
}

// acceptsGzip reports whether the browser takes gzip. One that lists it with
// q=0 refuses it.
func acceptsGzip(r *http.Request) bool {
	for entry := range strings.SplitSeq(r.Header.Get("Accept-Encoding"), ",") {
		coding, quality, _ := strings.Cut(strings.ReplaceAll(entry, " ", ""), ";")
		if strings.EqualFold(coding, "gzip") {
			return strings.Trim(strings.TrimPrefix(strings.ToLower(quality), "q="), "0.") != "" || quality == ""
		}
	}
	return false
}

func (s *Server) healthz(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = io.WriteString(w, "ok\n")
}

// static serves the web app. Any path that is not a file is a room address, so
// it gets the app's index page and the app reads the room name from the URL.
func (s *Server) static(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		writeError(w, http.StatusNotFound, "not_found", "No such endpoint.")
		return
	}

	name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if name != "" && name != "index.html" && isFile(s.assets, name) {
		if strings.HasPrefix(name, "assets/") {
			// Build output is named by content hash, so it never changes.
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "public, max-age=3600")
		}
		if packed := s.packed[name]; packed != nil {
			w.Header().Set("Vary", "Accept-Encoding")
			if acceptsGzip(r) {
				w.Header().Set("Content-Encoding", "gzip")
				w.Header().Set("Content-Type", mime.TypeByExtension(path.Ext(name)))
				http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(packed))
				return
			}
		}
		http.ServeFileFS(w, r, s.assets, name)
		return
	}

	if s.index == nil {
		http.Error(w, "The web app has not been built. Run 'make web' first.", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(s.index)
}

func isFile(fsys fs.FS, name string) bool {
	info, err := fs.Stat(fsys, name)
	return err == nil && info.Mode().IsRegular()
}
