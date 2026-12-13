package config

import (
	"bytes"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Brand lets an installation present PlainCall under its own name. Every
// field is optional; the defaults are PlainCall's own.
type Brand struct {
	// Name appears in page titles, headers and the start page.
	Name string
	// Notice is a short plain-text line on the start and join pages, such as
	// who the calls are for or where to get help.
	Notice string
	// Accent fills primary buttons and marks focus; AccentForeground is the
	// text colour that reads on it. AccentText is the accent lightened until
	// it reads as text on the page: no single colour can carry white text and
	// also read on a dark page at 4.5:1.
	Accent           string
	AccentForeground string
	AccentText       string
	Logo             *Asset
	Favicon          *Asset
}

// Asset is an operator-supplied image, read once at startup.
type Asset struct {
	Data        []byte
	ContentType string
}

const (
	defaultBrandName   = "PlainCall"
	defaultBrandAccent = "#2563eb"
	maxBrandNameRunes  = 40
	maxBrandNotice     = 300
	maxLogoBytes       = 256 * 1024
	maxFaviconBytes    = 128 * 1024
	// surface is the lightest colour the accent is drawn on: cards and
	// panels (--panel in web/src/styles.css). The accent must stand out
	// against it, because it also draws focus rings, and accent text must
	// read on it.
	surface         = "#1c1a17"
	minAccentOnPage = 3.0
	minTextOnPage   = 4.5
)

var accentPattern = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

var imageTypes = map[string]bool{
	"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true,
	"image/x-icon": true, "image/svg+xml": true,
}

// DefaultBrand is PlainCall's own brand, used when nothing is configured.
func DefaultBrand() Brand {
	foreground, _ := accentForeground(defaultBrandAccent)
	return Brand{Name: defaultBrandName, Accent: defaultBrandAccent, AccentForeground: foreground, AccentText: textOnPage(defaultBrandAccent)}
}

// loadBrand reads PLAINCALL_BRAND_*. Image paths are read from disk.
func loadBrand(get func(string) string) (Brand, []error) {
	var errs []error
	brand := DefaultBrand()
	if name := get("PLAINCALL_BRAND_NAME"); name != "" {
		if utf8.RuneCountInString(name) > maxBrandNameRunes || strings.IndexFunc(name, unicode.IsControl) >= 0 {
			errs = append(errs, fmt.Errorf("PLAINCALL_BRAND_NAME must be 1 to %d printable characters", maxBrandNameRunes))
		} else {
			brand.Name = name
		}
	}
	if notice := get("PLAINCALL_BRAND_NOTICE"); notice != "" {
		if utf8.RuneCountInString(notice) > maxBrandNotice || strings.IndexFunc(notice, unicode.IsControl) >= 0 {
			errs = append(errs, fmt.Errorf("PLAINCALL_BRAND_NOTICE must be at most %d characters of plain text on one line", maxBrandNotice))
		} else {
			brand.Notice = notice
		}
	}
	if accent := get("PLAINCALL_BRAND_ACCENT"); accent != "" {
		if foreground, err := accentForeground(accent); err != nil {
			errs = append(errs, fmt.Errorf("PLAINCALL_BRAND_ACCENT: %w", err))
		} else {
			brand.Accent, brand.AccentForeground = strings.ToLower(accent), foreground
			brand.AccentText = textOnPage(brand.Accent)
		}
	}
	var err error
	if brand.Logo, err = loadAsset("PLAINCALL_BRAND_LOGO", get("PLAINCALL_BRAND_LOGO"), maxLogoBytes); err != nil {
		errs = append(errs, err)
	}
	if brand.Favicon, err = loadAsset("PLAINCALL_BRAND_FAVICON", get("PLAINCALL_BRAND_FAVICON"), maxFaviconBytes); err != nil {
		errs = append(errs, err)
	}
	return brand, errs
}

func loadAsset(key, path string, limit int64) (*Asset, error) {
	if path == "" {
		return nil, nil
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", key, err)
	}
	if !info.Mode().IsRegular() || info.Size() == 0 || info.Size() > limit {
		return nil, fmt.Errorf("%s must be a non-empty file of at most %d KB", key, limit/1024)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", key, err)
	}
	contentType, err := sniffImage(data)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", key, err)
	}
	return &Asset{Data: data, ContentType: contentType}, nil
}

var errActiveSVG = errors.New("SVG must not contain scripts, event handlers or foreignObject")

var onEventAttribute = regexp.MustCompile(`[\s"'/]on[a-z]+\s*=`)

// sniffImage trusts the bytes, never the file name. SVG is accepted only
// without script, because it is served from the app's own origin.
func sniffImage(data []byte) (string, error) {
	if looksLikeSVG(data) {
		lower := bytes.ToLower(data)
		for _, forbidden := range []string{"<script", "<foreignobject", "javascript:"} {
			if bytes.Contains(lower, []byte(forbidden)) {
				return "", errActiveSVG
			}
		}
		if onEventAttribute.Match(lower) {
			return "", errActiveSVG
		}
		return "image/svg+xml", nil
	}
	contentType := http.DetectContentType(data)
	if !imageTypes[contentType] {
		return "", fmt.Errorf("unsupported image type %q (use PNG, JPEG, GIF, WebP, ICO or SVG)", contentType)
	}
	return contentType, nil
}

// looksLikeSVG reports whether the file opens as an SVG document, allowing an
// XML prolog, doctype or comments before the root element.
func looksLikeSVG(data []byte) bool {
	head := bytes.ToLower(bytes.TrimSpace(data))
	if len(head) > 1024 {
		head = head[:1024]
	}
	if bytes.HasPrefix(head, []byte("<svg")) {
		return true
	}
	prologue := bytes.HasPrefix(head, []byte("<?xml")) || bytes.HasPrefix(head, []byte("<!--")) || bytes.HasPrefix(head, []byte("<!doctype svg"))
	return prologue && bytes.Contains(head, []byte("<svg"))
}

// accentForeground validates an accent colour and picks black or white text
// for it, whichever reads better. Every colour has one of the two at 4.5:1 or
// more.
func accentForeground(accent string) (string, error) {
	if !accentPattern.MatchString(accent) {
		return "", errors.New("must be a #rrggbb colour")
	}
	luminance := relativeLuminance(accent)
	if contrast(luminance, relativeLuminance(surface)) < minAccentOnPage {
		return "", fmt.Errorf("too dark: it needs at least %.0f:1 contrast against the panel colour %s", minAccentOnPage, surface)
	}
	if contrast(1, luminance) >= contrast(luminance, 0) {
		return "#ffffff", nil
	}
	return "#000000", nil
}

// textOnPage mixes the accent towards white until it reads as text on the
// page, keeping as much of its hue as that allows.
func textOnPage(accent string) string {
	page := relativeLuminance(surface)
	for step := 0; step <= 100; step++ {
		mixed := mixWithWhite(accent, float64(step)/100)
		if contrast(relativeLuminance(mixed), page) >= minTextOnPage {
			return mixed
		}
	}
	return "#ffffff"
}

func mixWithWhite(hex string, amount float64) string {
	var out strings.Builder
	out.WriteByte('#')
	for i := 1; i < 7; i += 2 {
		v, _ := strconv.ParseUint(hex[i:i+2], 16, 8)
		fmt.Fprintf(&out, "%02x", int(math.Round(float64(v)+(255-float64(v))*amount)))
	}
	return out.String()
}

func relativeLuminance(hex string) float64 {
	channel := func(s string) float64 {
		v, _ := strconv.ParseUint(s, 16, 8)
		c := float64(v) / 255
		if c <= 0.03928 {
			return c / 12.92
		}
		return math.Pow((c+0.055)/1.055, 2.4)
	}
	return 0.2126*channel(hex[1:3]) + 0.7152*channel(hex[3:5]) + 0.0722*channel(hex[5:7])
}

// contrast is the WCAG contrast ratio of two relative luminances.
func contrast(a, b float64) float64 {
	if a < b {
		a, b = b, a
	}
	return (a + 0.05) / (b + 0.05)
}
