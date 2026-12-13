package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html"
	"net/http"
	"strings"

	"github.com/mmrzaf/plaincall/internal/config"
)

const (
	brandThemePath   = "/brand/theme.css"
	brandLogoPath    = "/brand/logo"
	brandFaviconPath = "/brand/favicon"
)

// brandView is what the browser app reads from the page's plaincall-brand
// meta tag.
type brandView struct {
	Name   string `json:"name"`
	Notice string `json:"notice,omitempty"`
	Logo   string `json:"logo,omitempty"`
}

// branding is the installation's brand, ready to serve.
type branding struct {
	theme []byte
	logo  *config.Asset
	icon  *config.Asset
}

func newBranding(b config.Brand) branding {
	return branding{
		theme: []byte(fmt.Sprintf(":root{--accent:%s;--accent-fg:%s;--accent-text:%s}\n", b.Accent, b.AccentForeground, b.AccentText)),
		logo:  b.Logo,
		icon:  b.Favicon,
	}
}

// brandIndex puts the brand into the app's index page: the title and
// description, the favicon, the accent colours and what the app shows. The
// server does it, not the app, so the page never shows another name first.
func brandIndex(index []byte, b config.Brand, assets branding) ([]byte, error) {
	view := brandView{Name: b.Name, Notice: b.Notice}
	if b.Logo != nil {
		view.Logo = brandLogoPath + "?v=" + version(b.Logo.Data)
	}
	meta, err := json.Marshal(view)
	if err != nil {
		return nil, err
	}
	name := html.EscapeString(b.Name)
	head := fmt.Sprintf(`<link rel="stylesheet" href="%s?v=%s" />`+"\n    "+`<meta name="plaincall-brand" content="%s" />`+"\n  </head>",
		brandThemePath, version(assets.theme), html.EscapeString(string(meta)))
	icon := `<link rel="icon" href="/favicon.svg" type="image/svg+xml" />`
	if b.Favicon != nil {
		icon = fmt.Sprintf(`<link rel="icon" href="%s?v=%s" type="%s" />`, brandFaviconPath, version(b.Favicon.Data), b.Favicon.ContentType)
	}
	page := string(index)
	for _, edit := range []struct{ old, new string }{
		{"<title>PlainCall</title>", "<title>" + name + "</title>"},
		{`content="PlainCall: simple`, `content="` + name + `: simple`},
		{"<noscript>PlainCall needs", "<noscript>" + name + " needs"},
		{`<link rel="icon" href="/favicon.svg" type="image/svg+xml" />`, icon},
		{"</head>", head},
	} {
		if strings.Count(page, edit.old) != 1 {
			return nil, fmt.Errorf("brand the index page: expected %q once", edit.old)
		}
		page = strings.Replace(page, edit.old, edit.new, 1)
	}
	return []byte(page), nil
}

// version names content, so a changed logo or colour is fetched again.
func version(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:6])
}

func (s *Server) brandTheme(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/css; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	_, _ = w.Write(s.brand.theme)
}

// brandImage serves an operator-supplied image, read at startup and sniffed
// from its bytes. The policy keeps even a hostile SVG inert if someone opens
// it directly: no script, no network, no access to the app's origin.
func brandImage(asset *config.Asset) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		if asset == nil {
			http.NotFound(w, nil)
			return
		}
		w.Header().Set("Content-Type", asset.ContentType)
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
		w.Header().Set("Cache-Control", "public, max-age=3600")
		_, _ = w.Write(asset.Data)
	}
}
