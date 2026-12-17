package collector

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestParseSessionInput(t *testing.T) {
	cases := []struct {
		name        string
		input       string
		wantPrimary string
	}{
		{
			name:        "Russian portal URL",
			input:       "https://warthunder.com/ru/tournament/replay/409376298174288131",
			wantPrimary: "05ae659300249103",
		},
		{
			name:        "Short hex without leading zero",
			input:       "6af4eea001e6afe",
			wantPrimary: "06af4eea001e6afe",
		},
		{
			name:        "0x prefixed hex",
			input:       "0x1bc1f270002d944",
			wantPrimary: "01bc1f270002d944",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res, err := ParseSessionInput(tc.input)
			if err != nil {
				t.Fatalf("ParseSessionInput(%q) error: %v", tc.input, err)
			}
			if res.PrimaryHex != tc.wantPrimary {
				t.Errorf("PrimaryHex = %q, want %q", res.PrimaryHex, tc.wantPrimary)
			}
		})
	}
}

func TestDownloadReplayStopsOn404(t *testing.T) {
	const hexID = "01bc1f270002d944"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/" + hexID + "/0000.wrpl":
			_, _ = w.Write([]byte("chunk0-bytes"))
		case "/" + hexID + "/0001.wrpl":
			_, _ = w.Write([]byte("chunk1-bytes"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client := &CDNClient{BaseURL: srv.URL, HTTPClient: srv.Client()}
	tmpDir := t.TempDir()

	res, err := client.DownloadReplay(context.Background(), "0x"+hexID, tmpDir)
	if err != nil {
		t.Fatalf("DownloadReplay error: %v", err)
	}
	if len(res.ChunkPaths) != 2 || res.Downloaded != 2 {
		t.Fatalf("got %d chunks (downloaded=%d), want 2", len(res.ChunkPaths), res.Downloaded)
	}
	if _, err := os.Stat(filepath.Join(tmpDir, hexID, "0001.wrpl")); err != nil {
		t.Errorf("expected cached chunk 0001.wrpl: %v", err)
	}

	// Second call should hit cache cleanly.
	res2, err := client.DownloadReplay(context.Background(), "0x"+hexID, tmpDir)
	if err != nil {
		t.Fatalf("second DownloadReplay error: %v", err)
	}
	if res2.FromCache != 2 || res2.Downloaded != 0 {
		t.Errorf("expected FromCache=2 Downloaded=0, got FromCache=%d Downloaded=%d", res2.FromCache, res2.Downloaded)
	}
}
