package parser

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"wt-replay-analyzer/internal/model"
)

// ParsedChunk holds the decoded Layer-1 sections of a single .wrpl chunk.
type ParsedChunk struct {
	Header      WRPLHeader
	SourceName  string
	MSetRaw     []byte
	StreamRaw   []byte // Inflated wrplu packet stream
	RezRaw      []byte // Optional trailing rez BLK
	ZlibFound   bool
	InflateNote string
}

// ParseChunk parses a single .wrpl binary buffer into header, m_set, inflated stream, and rez.
func ParseChunk(data []byte, sourceName string) (*ParsedChunk, error) {
	hdr, err := ParseHeader(data)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", sourceName, err)
	}

	chunk := &ParsedChunk{
		Header:     hdr,
		SourceName: sourceName,
	}

	offset := WRPLHeaderSize
	// Slice m_set BLK if MSetSize fits cleanly within the file.
	if hdr.MSetSize > 0 && offset+int(hdr.MSetSize) <= len(data) {
		chunk.MSetRaw = append([]byte(nil), data[offset:offset+int(hdr.MSetSize)]...)
		offset += int(hdr.MSetSize)
	}

	// Determine end of compressed wrplu payload (before rez BLK if present).
	streamEnd := len(data)
	if hdr.RezOffset > 0 && int(hdr.RezOffset) > offset && int(hdr.RezOffset) < len(data) {
		streamEnd = int(hdr.RezOffset)
		chunk.RezRaw = append([]byte(nil), data[streamEnd:]...)
	}

	payload := data[offset:streamEnd]
	if zIdx := findZlibHeader(payload); zIdx >= 0 {
		chunk.ZlibFound = true
		zr, zerr := zlib.NewReader(bytes.NewReader(payload[zIdx:]))
		if zerr != nil {
			chunk.InflateNote = fmt.Sprintf("zlib init warning at +%d: %v", zIdx, zerr)
		} else {
			inflated, rerr := io.ReadAll(io.LimitReader(zr, int64(MaxChunkPayload)))
			_ = zr.Close()
			if len(inflated) > 0 {
				chunk.StreamRaw = inflated
			}
			if rerr != nil && !errors.Is(rerr, io.EOF) && !errors.Is(rerr, io.ErrUnexpectedEOF) {
				chunk.InflateNote = fmt.Sprintf("zlib read warning: %v", rerr)
			}
		}
	} else {
		chunk.InflateNote = "no standard zlib header found after m_set (may use zstd or newer framing)"
	}

	return chunk, nil
}

// ParseMultiPart parses one or more .wrpl buffers belonging to the same replay,
// validates SessionID continuity, detects missing chunks, logically chains
// the inflated packet streams (never raw-concatenating compressed chunks),
// and produces a canonical BattleRecord.
func ParseMultiPart(inputs []NamedChunk, source string) (*model.BattleRecord, error) {
	if len(inputs) == 0 {
		return nil, errors.New("no .wrpl files provided")
	}

	// Prefer full Layer-2 wrpl-inspector + zstd/zlib decoding for real War Thunder replays.
	if rec, err := tryParseWithWrplV2(inputs, source); err != nil {
		return nil, err
	} else if rec != nil {
		return rec, nil
	}

	chunks := make([]*ParsedChunk, 0, len(inputs))
	for _, in := range inputs {
		c, err := ParseChunk(in.Data, in.Name)
		if err != nil {
			return nil, err
		}
		chunks = append(chunks, c)
	}

	// Sort by ReplayPartNumber first, then filename for stability.
	sort.Slice(chunks, func(i, j int) bool {
		if chunks[i].Header.ReplayPartNumber != chunks[j].Header.ReplayPartNumber {
			return chunks[i].Header.ReplayPartNumber < chunks[j].Header.ReplayPartNumber
		}
		return chunks[i].SourceName < chunks[j].SourceName
	})

	first := chunks[0]
	expectedSession := first.Header.SessionID
	notes := make([]string, 0, 4)

	// Check SessionID consistency and missing part indices.
	seenParts := make(map[int]bool, len(chunks))
	maxPart := 0
	var combinedStream bytes.Buffer
	var rezBlob []byte

	for _, c := range chunks {
		if expectedSession != 0 && c.Header.SessionID != 0 && c.Header.SessionID != expectedSession {
			return nil, fmt.Errorf("session ID mismatch in %s: got %016x, expected %016x",
				c.SourceName, c.Header.SessionID, expectedSession)
		}
		p := int(c.Header.ReplayPartNumber)
		seenParts[p] = true
		if p > maxPart {
			maxPart = p
		}
		if len(c.StreamRaw) > 0 {
			combinedStream.Write(c.StreamRaw)
		}
		if c.InflateNote != "" {
			notes = append(notes, fmt.Sprintf("%s: %s", c.SourceName, c.InflateNote))
		}
		if len(c.RezRaw) > 0 {
			rezBlob = c.RezRaw
		}
	}

	var missing []int
	if len(chunks) > 1 || maxPart > 0 {
		for idx := 0; idx <= maxPart; idx++ {
			if !seenParts[idx] {
				missing = append(missing, idx)
			}
		}
	}

	isServer := first.Header.IsServerFlag || len(chunks) > 1 || source == "server_cdn" || source == "server_local"
	if !isServer {
		notes = append(notes, "Client replay detected: unspotted enemy positions are culled by the game server.")
	}

	packetCount, maxTimestampSec := scanPacketFrames(combinedStream.Bytes())
	if packetCount == 0 && combinedStream.Len() > 0 {
		notes = append(notes, fmt.Sprintf("Inflated %d bytes of wrplu stream; enable wrpl-inspector Layer-2 adapter for full movement/camera ECS decoding.", combinedStream.Len()))
	} else if packetCount > 0 {
		notes = append(notes, fmt.Sprintf("Layer-1 decoded %d packet frames (%d inflated bytes). Full movement/camera ECS decoding requires wrpl-inspector Layer-2 adapter.", packetCount, combinedStream.Len()))
	}
	if len(rezBlob) > 0 {
		notes = append(notes, fmt.Sprintf("Found trailing rez BLK (%d bytes).", len(rezBlob)))
	}

	levelID := first.Header.LevelID()
	missionMode := InferMissionMode(first.Header.LevelSettings, first.Header.BattleType)
	missionVariant := NormalizeMissionVariantWithMode(first.Header.LevelSettings, levelID, missionMode)
	missionLabel := FormatMissionVariantLabelFull(missionVariant, missionMode, InferSubmapLabel(first.Header.LevelSettings, levelID), 0, false)
	bounds := DefaultMapBounds(levelID)
	duration := maxTimestampSec
	if duration <= 0 && first.Header.TimeLimit > 0 {
		duration = float64(first.Header.TimeLimit)
	}

	rec := &model.BattleRecord{
		SessionID:      first.Header.SessionHex(),
		Source:         source,
		IsServerReplay: isServer,
		LevelID:        levelID,
		MissionFile:    first.Header.LevelSettings,
		MissionMode:    missionMode,
		MissionVariant: missionVariant,
		MissionLabel:   missionLabel,
		BattleType:     first.Header.DifficultyName(),
		Environment:    first.Header.Environment,
		Visibility:     first.Header.Visibility,
		StartTime:      int64(first.Header.StartTime),
		DurationSec:    duration,
		Bounds:         bounds,
		Players:        []model.PlayerSummary{},
		Tracks:         map[string][]model.TrackPoint{},
		Events:         []model.BattleEvent{},
		TelemetryQuality: model.TelemetryQuality{
			HasPositions:  false,
			HasLookAngles: false,
			HasEvents:     false,
			ChunksCount:   len(chunks),
			MissingChunks: missing,
			ParserEngine:  "native_v1",
			ParserNotes:   notes,
			ReplayVersion: first.Header.Version,
			PacketCount:   packetCount,
		},
	}
	PopulateBattleBR(rec)

	return rec, nil
}

// NamedChunk pairs a filename with raw .wrpl bytes.
type NamedChunk struct {
	Name string
	Data []byte
}

// ParsePath loads a single .wrpl file, a directory of .wrpl chunks, or a .zip archive.
func ParsePath(inputPath string) (*model.BattleRecord, error) {
	info, err := os.Stat(inputPath)
	if err != nil {
		return nil, err
	}

	if info.IsDir() {
		entries, err := os.ReadDir(inputPath)
		if err != nil {
			return nil, err
		}
		var chunks []NamedChunk
		for _, e := range entries {
			if e.IsDir() || !strings.EqualFold(filepath.Ext(e.Name()), ".wrpl") {
				continue
			}
			b, rerr := os.ReadFile(filepath.Join(inputPath, e.Name()))
			if rerr != nil {
				return nil, rerr
			}
			chunks = append(chunks, NamedChunk{Name: e.Name(), Data: b})
		}
		if len(chunks) == 0 {
			return nil, fmt.Errorf("no .wrpl files found in directory %s", inputPath)
		}
		src := "server_local"
		if len(chunks) == 1 {
			src = "client_local"
		}
		return ParseMultiPart(chunks, src)
	}

	if strings.EqualFold(filepath.Ext(inputPath), ".zip") {
		return parseZipArchive(inputPath)
	}

	b, err := os.ReadFile(inputPath)
	if err != nil {
		return nil, err
	}
	return ParseMultiPart([]NamedChunk{{Name: filepath.Base(inputPath), Data: b}}, "client_local")
}

func parseZipArchive(zipPath string) (*model.BattleRecord, error) {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return nil, err
	}
	defer zr.Close()

	var chunks []NamedChunk
	for _, f := range zr.File {
		if f.FileInfo().IsDir() || !strings.EqualFold(filepath.Ext(f.Name), ".wrpl") {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return nil, err
		}
		b, err := io.ReadAll(io.LimitReader(rc, int64(MaxChunkPayload)))
		_ = rc.Close()
		if err != nil {
			return nil, err
		}
		chunks = append(chunks, NamedChunk{Name: filepath.Base(f.Name), Data: b})
	}
	if len(chunks) == 0 {
		return nil, fmt.Errorf("no .wrpl files found inside zip %s", zipPath)
	}
	src := "server_local"
	if len(chunks) == 1 {
		src = "client_local"
	}
	return ParseMultiPart(chunks, src)
}

// findZlibHeader scans for a valid zlib stream header (CMF=0x78 with valid FCHECK).
func findZlibHeader(b []byte) int {
	for i := 0; i+1 < len(b); i++ {
		if b[i] == 0x78 {
			flg := b[i+1]
			if flg == 0x01 || flg == 0x5E || flg == 0x9C || flg == 0xDA {
				if (int(b[i])*256+int(flg))%31 == 0 {
					return i
				}
			}
		}
	}
	return -1
}

// scanPacketFrames walks the standard wrplu packet framing (type:u8, size:u32, ts_ms:u32, payload)
// in a best-effort non-destructive way to count frames and estimate replay duration.
func scanPacketFrames(stream []byte) (int, float64) {
	if len(stream) < 10 {
		return 0, 0
	}
	pos := 0
	count := 0
	var maxMs uint32

	for pos+9 <= len(stream) {
		pktType := stream[pos]
		// Common wrplu packet types are small integers (0..15).
		if pktType > 32 {
			break
		}
		size := int(binary.LittleEndian.Uint32(stream[pos+1 : pos+5]))
		tsMs := binary.LittleEndian.Uint32(stream[pos+5 : pos+9])
		if size <= 0 || pos+9+size > len(stream) {
			break
		}
		if tsMs > maxMs && tsMs < 4*3600*1000 { // sanity bound < 4h
			maxMs = tsMs
		}
		pos += 9 + size
		count++
	}
	return count, float64(maxMs) / 1000.0
}

// DefaultMapBounds returns known world-meter bounds for common War Thunder tank maps,
// falling back to standard [-2048, 2048] ground bounds when unknown.
func DefaultMapBounds(levelID string) model.MapBounds {
	switch strings.ToLower(levelID) {
	case "avg_poland", "avg_poland_snow":
		return model.MapBounds{MapMin: [2]float64{-2048, -2048}, MapMax: [2]float64{2048, 2048}, GridSteps: [2]float64{225, 225}}
	case "avg_normandy":
		return model.MapBounds{MapMin: [2]float64{-2048, -2048}, MapMax: [2]float64{2048, 2048}, GridSteps: [2]float64{250, 250}}
	case "avg_berlin":
		return model.MapBounds{MapMin: [2]float64{-1024, -1024}, MapMax: [2]float64{1024, 1024}, GridSteps: [2]float64{175, 175}}
	case "avg_eastern_europe":
		return model.MapBounds{MapMin: [2]float64{-2048, -2048}, MapMax: [2]float64{2048, 2048}, GridSteps: [2]float64{225, 225}}
	case "avg_fulda":
		return model.MapBounds{MapMin: [2]float64{-2048, -2048}, MapMax: [2]float64{2048, 2048}, GridSteps: [2]float64{400, 400}}
	default:
		if strings.HasPrefix(strings.ToLower(levelID), "air_") {
			return model.MapBounds{MapMin: [2]float64{-32768, -32768}, MapMax: [2]float64{32768, 32768}, GridSteps: [2]float64{4000, 4000}}
		}
		return model.MapBounds{MapMin: [2]float64{-2048, -2048}, MapMax: [2]float64{2048, 2048}, GridSteps: [2]float64{250, 250}}
	}
}
