package server

import (
	"net/http"
	"strings"
	"testing"

	"github.com/mmrzaf/plaincall/internal/config"
)

func northwind(c *config.Config) {
	c.Brand = config.Brand{
		Name:             `Northwind & "Co"`,
		Notice:           "For Northwind staff.",
		Accent:           "#f5a524",
		AccentForeground: "#000000",
		AccentText:       "#f5a524",
		Logo:             &config.Asset{Data: []byte("<svg/>"), ContentType: "image/svg+xml"},
		Favicon:          &config.Asset{Data: []byte("\x89PNG"), ContentType: "image/png"},
	}
}

func TestDefaultBrandPage(t *testing.T) {
	h := newHarness(t)
	page := h.do(http.MethodGet, "/standup", "").Body.String()
	for _, want := range []string{
		"<title>PlainCall</title>",
		`<link rel="icon" href="/favicon.svg"`,
		`<link rel="stylesheet" href="/brand/theme.css?v=`,
		`<meta name="plaincall-brand" content="{&#34;name&#34;:&#34;PlainCall&#34;}" />`,
	} {
		if !strings.Contains(page, want) {
			t.Errorf("page lacks %s", want)
		}
	}
	css := h.do(http.MethodGet, "/brand/theme.css", "").Body.String()
	if css != ":root{--accent:#2563eb;--accent-fg:#ffffff;--accent-text:#3f76ed}\n" {
		t.Errorf("theme = %q", css)
	}
	if rec := h.do(http.MethodGet, "/brand/logo", ""); rec.Code != http.StatusNotFound {
		t.Errorf("logo without one configured = %d", rec.Code)
	}
}

func TestBrandedPage(t *testing.T) {
	h := newHarness(t, northwind)
	page := h.do(http.MethodGet, "/", "").Body.String()
	for _, want := range []string{
		"<title>Northwind &amp; &#34;Co&#34;</title>",
		`content="Northwind &amp; &#34;Co&#34;: simple`,
		"<noscript>Northwind &amp; &#34;Co&#34; needs",
		`<link rel="icon" href="/brand/favicon?v=`,
		`type="image/png"`,
		`&#34;notice&#34;:&#34;For Northwind staff.&#34;`,
		`&#34;logo&#34;:&#34;/brand/logo?v=`,
	} {
		if !strings.Contains(page, want) {
			t.Errorf("page lacks %s", want)
		}
	}
	if strings.Contains(page, "PlainCall") {
		t.Error("the page still names PlainCall")
	}
	if css := h.do(http.MethodGet, "/brand/theme.css", "").Body.String(); !strings.Contains(css, "--accent:#f5a524;--accent-fg:#000000") {
		t.Errorf("theme = %q", css)
	}

	rec := h.do(http.MethodGet, "/brand/logo", "")
	if rec.Code != http.StatusOK || rec.Body.String() != "<svg/>" || rec.Header().Get("Content-Type") != "image/svg+xml" {
		t.Errorf("logo = %d %q %q", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "sandbox") || !strings.Contains(csp, "default-src 'none'") {
		t.Errorf("logo CSP = %q", csp)
	}
	if rec := h.do(http.MethodGet, "/brand/favicon", ""); rec.Header().Get("Content-Type") != "image/png" {
		t.Errorf("favicon type = %q", rec.Header().Get("Content-Type"))
	}
}

func TestBrandIndexNeedsItsMarkers(t *testing.T) {
	if _, err := brandIndex([]byte("<html>no head</html>"), config.DefaultBrand(), newBranding(config.DefaultBrand())); err == nil {
		t.Error("a page without the expected markup was branded")
	}
}
