package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeFile(t *testing.T, name, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestBrandDefaults(t *testing.T) {
	cfg, err := Load(env(validEnv()))
	if err != nil {
		t.Fatal(err)
	}
	b := cfg.Brand
	if b.Name != "PlainCall" || b.Accent != "#2563eb" || b.AccentForeground != "#ffffff" || b.Logo != nil || b.Favicon != nil || b.Notice != "" {
		t.Errorf("brand = %+v", b)
	}
	// web/src/styles.css carries the same default; keep them in step.
	if b.AccentText != "#3f76ed" {
		t.Errorf("AccentText = %s", b.AccentText)
	}
	if got := contrast(relativeLuminance(b.AccentText), relativeLuminance(background)); got < minTextOnPage {
		t.Errorf("accent text contrast = %.2f", got)
	}
}

func TestBrandFromEnvironment(t *testing.T) {
	values := validEnv()
	values["PLAINCALL_BRAND_NAME"] = "Northwind Calls"
	values["PLAINCALL_BRAND_NOTICE"] = "For Northwind staff and guests."
	values["PLAINCALL_BRAND_ACCENT"] = "#F5A524"
	values["PLAINCALL_BRAND_LOGO"] = writeFile(t, "logo.svg", `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>`)
	values["PLAINCALL_BRAND_FAVICON"] = writeFile(t, "icon.png", "\x89PNG\r\n\x1a\n0000IHDR")
	cfg, err := Load(env(values))
	if err != nil {
		t.Fatal(err)
	}
	b := cfg.Brand
	if b.Name != "Northwind Calls" || b.Notice != "For Northwind staff and guests." {
		t.Errorf("text = %q, %q", b.Name, b.Notice)
	}
	// A light accent gets dark text.
	if b.Accent != "#f5a524" || b.AccentForeground != "#000000" {
		t.Errorf("accent = %s on %s", b.Accent, b.AccentForeground)
	}
	// Already readable on the page, so text uses it as it is.
	if b.AccentText != "#f5a524" {
		t.Errorf("AccentText = %s", b.AccentText)
	}
	if b.Logo == nil || b.Logo.ContentType != "image/svg+xml" || b.Favicon == nil || b.Favicon.ContentType != "image/png" {
		t.Errorf("images = %+v, %+v", b.Logo, b.Favicon)
	}
}

func TestBrandRefusals(t *testing.T) {
	tests := map[string]struct{ key, value, want string }{
		"accent not a colour":    {"PLAINCALL_BRAND_ACCENT", "blue", "#rrggbb"},
		"accent lost on page":    {"PLAINCALL_BRAND_ACCENT", "#1a1d24", "too dark"},
		"name too long":          {"PLAINCALL_BRAND_NAME", strings.Repeat("x", 41), "PLAINCALL_BRAND_NAME"},
		"notice on two lines":    {"PLAINCALL_BRAND_NOTICE", "one\ntwo", "PLAINCALL_BRAND_NOTICE"},
		"missing logo":           {"PLAINCALL_BRAND_LOGO", "/nonexistent/logo.png", "PLAINCALL_BRAND_LOGO"},
		"logo is not an image":   {"PLAINCALL_BRAND_LOGO", "text", "unsupported image type"},
		"svg with script":        {"PLAINCALL_BRAND_LOGO", `<svg><script>alert(1)</script></svg>`, "scripts"},
		"svg with handler":       {"PLAINCALL_BRAND_FAVICON", `<svg onload="alert(1)"></svg>`, "scripts"},
		"svg with foreignObject": {"PLAINCALL_BRAND_FAVICON", `<svg><foreignObject/></svg>`, "scripts"},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			values := validEnv()
			value := tc.value
			if (tc.key == "PLAINCALL_BRAND_LOGO" || tc.key == "PLAINCALL_BRAND_FAVICON") && !strings.HasPrefix(value, "/") {
				value = writeFile(t, "image", value)
			}
			values[tc.key] = value
			_, err := Load(env(values))
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Errorf("err = %v, want it to mention %q", err, tc.want)
			}
		})
	}
}
