package collector

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultCDNBaseURL = "https://wt-game-replays.warthunder.com"
	MaxChunksSafety   = 256
)

var (
	replayURLRegex = regexp.MustCompile(`tournament/replay/(?:type/replays/)?(\d+)`)
	hexOnlyRegex   = regexp.MustCompile(`^[0-9a-fA-F]{1,16}$`)
	decOnlyRegex   = regexp.MustCompile(`^\d{1,20}$`)
)

// SessionResolution holds the normalized 16-char hex session ID and optional
// fallback candidate when raw numeric input could be either decimal or hex.
type SessionResolution struct {
	PrimaryHex  string
	FallbackHex string
}

// ParseSessionInput converts a War Thunder replay URL, decimal Session ID, or
// hex Session ID (with or without leading zeros / 0x prefix) into canonical
// 16-character zero-padded lowercase hex for the server replay CDN.
func ParseSessionInput(raw string) (SessionResolution, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return SessionResolution{}, errors.New("empty replay URL or session ID")
	}

	// Case 1: Official portal URL (e.g. https://warthunder.com/ru/tournament/replay/409376298174288131)
	if m := replayURLRegex.FindStringSubmatch(s); len(m) == 2 {
		id, err := strconv.ParseUint(m[1], 10, 64)
		if err != nil {
			return SessionResolution{}, fmt.Errorf("invalid decimal session ID in URL: %w", err)
		}
		return SessionResolution{PrimaryHex: fmt.Sprintf("%016x", id)}, nil
	}

	// Case 2: Explicit 0x hex prefix
	if strings.HasPrefix(strings.ToLower(s), "0x") {
		trimmed := strings.TrimPrefix(strings.ToLower(s), "0x")
		if !hexOnlyRegex.MatchString(trimmed) {
			return SessionResolution{}, fmt.Errorf("invalid hex session ID: %q", raw)
		}
		return SessionResolution{PrimaryHex: fmt.Sprintf("%016s", trimmed)}, nil
	}

	// Case 3: Pure digits (could be decimal portal ID or numeric-only hex ID)
	if decOnlyRegex.MatchString(s) {
		id, err := strconv.ParseUint(s, 10, 64)
		if err != nil {
			return SessionResolution{}, fmt.Errorf("numeric session ID out of uint64 range: %w", err)
		}
		decToHex := fmt.Sprintf("%016x", id)
		res := SessionResolution{PrimaryHex: decToHex}
		if len(s) <= 16 {
			hexPadded := fmt.Sprintf("%016s", strings.ToLower(s))
			if hexPadded != decToHex {
				res.FallbackHex = hexPadded
			}
		}
		return res, nil
	}

	// Case 4: Contains hex letters a-f -> unambiguously hexadecimal
	if hexOnlyRegex.MatchString(s) {
		return SessionResolution{PrimaryHex: fmt.Sprintf("%016s", strings.ToLower(s))}, nil
	}

	return SessionResolution{}, fmt.Errorf("unrecognized replay URL or session ID format: %q", raw)
}

// DownloadResult summarizes a multi-part server replay CDN download.
type DownloadResult struct {
	SessionHex string   `json:"session_hex"`
	Dir        string   `json:"dir"`
	ChunkPaths []string `json:"chunk_paths"`
	FromCache  int      `json:"from_cache"`
	Downloaded int      `json:"downloaded"`
}

// CDNClient downloads multi-part War Thunder server replays (0000.wrpl..00NN.wrpl)
// directly from wt-game-replays.warthunder.com without login or CAPTCHA.
type CDNClient struct {
	BaseURL    string
	HTTPClient *http.Client
}

func NewCDNClient() *CDNClient {
	return &CDNClient{
		BaseURL: DefaultCDNBaseURL,
		HTTPClient: &http.Client{
			Timeout: 30 * time.Second,
		},
	}
}

// DownloadReplay downloads all chunks 0000.wrpl..00NN.wrpl until HTTP 404.
func (c *CDNClient) DownloadReplay(ctx context.Context, rawInput, cacheRoot string) (*DownloadResult, error) {
	res, err := ParseSessionInput(rawInput)
	if err != nil {
		return nil, err
	}

	hexID := res.PrimaryHex
	firstChunkURL := fmt.Sprintf("%s/%s/0000.wrpl", strings.TrimRight(c.BaseURL, "/"), hexID)

	// Probe 0000.wrpl; if 404 and we have a fallback hex candidate, try it.
	exists, status, err := c.probeChunk(ctx, firstChunkURL)
	if err != nil {
		return nil, fmt.Errorf("failed to reach replay CDN: %w", err)
	}
	if !exists && res.FallbackHex != "" {
		altURL := fmt.Sprintf("%s/%s/0000.wrpl", strings.TrimRight(c.BaseURL, "/"), res.FallbackHex)
		altExists, altStatus, altErr := c.probeChunk(ctx, altURL)
		if altErr == nil && altExists {
			hexID = res.FallbackHex
			exists = true
		} else {
			status = altStatus
		}
	}
	if !exists {
		return nil, fmt.Errorf("replay %s not found on CDN (HTTP %d); match may be expired or still processing", hexID, status)
	}

	targetDir := filepath.Join(cacheRoot, hexID)
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		return nil, err
	}

	out := &DownloadResult{
		SessionHex: hexID,
		Dir:        targetDir,
	}

	for idx := 0; idx < MaxChunksSafety; idx++ {
		chunkName := fmt.Sprintf("%04d.wrpl", idx)
		dstPath := filepath.Join(targetDir, chunkName)

		// Reuse cached non-empty chunk if present.
		if st, serr := os.Stat(dstPath); serr == nil && st.Size() > 0 {
			out.ChunkPaths = append(out.ChunkPaths, dstPath)
			out.FromCache++
			continue
		}

		chunkURL := fmt.Sprintf("%s/%s/%s", strings.TrimRight(c.BaseURL, "/"), hexID, chunkName)
		ok, err := c.downloadOne(ctx, chunkURL, dstPath)
		if err != nil {
			return nil, fmt.Errorf("chunk %s: %w", chunkName, err)
		}
		if !ok {
			// HTTP 404 marks clean end of chunk sequence.
			break
		}
		out.ChunkPaths = append(out.ChunkPaths, dstPath)
		out.Downloaded++
	}

	if len(out.ChunkPaths) == 0 {
		return nil, fmt.Errorf("no chunks downloaded for session %s", hexID)
	}
	return out, nil
}

func (c *CDNClient) probeChunk(ctx context.Context, url string) (bool, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, url, nil)
	if err != nil {
		return false, 0, err
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return false, 0, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusOK {
		return true, resp.StatusCode, nil
	}
	if resp.StatusCode == http.StatusMethodNotAllowed {
		// Some servers disallow HEAD; fall back to a Range GET of 1 byte.
		greq, gerr := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if gerr != nil {
			return false, 0, gerr
		}
		greq.Header.Set("Range", "bytes=0-3")
		gresp, gerr := c.HTTPClient.Do(greq)
		if gerr != nil {
			return false, 0, gerr
		}
		defer gresp.Body.Close()
		return gresp.StatusCode == http.StatusOK || gresp.StatusCode == http.StatusPartialContent, gresp.StatusCode, nil
	}
	return false, resp.StatusCode, nil
}

func (c *CDNClient) downloadOne(ctx context.Context, url, dstPath string) (bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return false, err
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return false, nil
	}
	if resp.StatusCode != http.StatusOK {
		return false, fmt.Errorf("unexpected HTTP %d", resp.StatusCode)
	}

	tmpPath := dstPath + ".tmp"
	f, err := os.Create(tmpPath)
	if err != nil {
		return false, err
	}
	if _, err := io.Copy(f, resp.Body); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return false, err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return false, err
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		_ = os.Remove(tmpPath)
		return false, err
	}
	return true, nil
}
