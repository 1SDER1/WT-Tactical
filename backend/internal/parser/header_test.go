package parser

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"testing"
)

func buildSyntheticChunk(sessionID uint64, part uint8, packetTimestampsMs []uint32) []byte {
	var stream bytes.Buffer
	for _, ts := range packetTimestampsMs {
		payload := []byte{0xAA, 0xBB, 0xCC, 0xDD}
		stream.WriteByte(1) // packet type
		_ = binary.Write(&stream, binary.LittleEndian, uint32(len(payload)))
		_ = binary.Write(&stream, binary.LittleEndian, ts)
		stream.Write(payload)
	}

	var compressed bytes.Buffer
	zw := zlib.NewWriter(&compressed)
	_, _ = zw.Write(stream.Bytes())
	_ = zw.Close()

	mset := []byte("fake_mset_blk_blob")
	hdr := WRPLHeader{
		Version:          2410050,
		Level:            "levels/avg_poland.bin",
		LevelSettings:    "gamedata/missions/cta/tanks/poland/poland_dom.blk",
		BattleType:       "domination",
		Environment:      "Day",
		Visibility:       "Good",
		Difficulty:       1, // realistic
		SessionID:        sessionID,
		MSetSize:         uint32(len(mset)),
		StartTime:        1734400000,
		TimeLimit:        1500,
		ReplayPartNumber: part,
		IsServerFlag:     true,
	}

	var out bytes.Buffer
	out.Write(EncodeHeader(hdr))
	out.Write(mset)
	out.Write(compressed.Bytes())
	return out.Bytes()
}

func TestParseHeaderAndMultiPartStitching(t *testing.T) {
	const sid uint64 = 0x05ae12340002d944

	c0 := buildSyntheticChunk(sid, 0, []uint32{1000, 2000})
	c2 := buildSyntheticChunk(sid, 2, []uint32{15000, 25000}) // intentional gap at part 1

	rec, err := ParseMultiPart([]NamedChunk{
		{Name: "0002.wrpl", Data: c2}, // intentionally out of order
		{Name: "0000.wrpl", Data: c0},
	}, "server_local")
	if err != nil {
		t.Fatalf("ParseMultiPart failed: %v", err)
	}

	if rec.SessionID != "05ae12340002d944" {
		t.Errorf("SessionID = %q, want 05ae12340002d944", rec.SessionID)
	}
	if rec.LevelID != "avg_poland" {
		t.Errorf("LevelID = %q, want avg_poland", rec.LevelID)
	}
	if rec.BattleType != "realistic" {
		t.Errorf("BattleType = %q, want realistic", rec.BattleType)
	}
	if !rec.IsServerReplay {
		t.Errorf("expected IsServerReplay=true")
	}
	if rec.TelemetryQuality.ChunksCount != 2 {
		t.Errorf("ChunksCount = %d, want 2", rec.TelemetryQuality.ChunksCount)
	}
	if len(rec.TelemetryQuality.MissingChunks) != 1 || rec.TelemetryQuality.MissingChunks[0] != 1 {
		t.Errorf("MissingChunks = %v, want [1]", rec.TelemetryQuality.MissingChunks)
	}
	if rec.TelemetryQuality.PacketCount != 4 {
		t.Errorf("PacketCount = %d, want 4", rec.TelemetryQuality.PacketCount)
	}
	if rec.DurationSec != 25.0 {
		t.Errorf("DurationSec = %v, want 25.0", rec.DurationSec)
	}
}

func TestSessionMismatchRejected(t *testing.T) {
	c0 := buildSyntheticChunk(0x1111, 0, []uint32{1000})
	c1 := buildSyntheticChunk(0x2222, 1, []uint32{2000})

	_, err := ParseMultiPart([]NamedChunk{
		{Name: "0000.wrpl", Data: c0},
		{Name: "0001.wrpl", Data: c1},
	}, "server_local")
	if err == nil {
		t.Fatal("expected error for mismatched SessionIDs, got nil")
	}
}

func TestDemoBattlesContract(t *testing.T) {
	battles := GenerateDemoBattles("AceCommander")
	if len(battles) != 4 {
		t.Fatalf("expected 4 demo battles, got %d", len(battles))
	}
	polandCount := 0
	for _, b := range battles {
		if b.LevelID == "avg_poland" {
			polandCount++
		}
		if len(b.Tracks["u_target"]) < 20 {
			t.Errorf("battle %s has too few target track points: %d", b.SessionID, len(b.Tracks["u_target"]))
		}
	}
	if polandCount != 3 {
		t.Errorf("expected 3 battles on avg_poland for multi-battle overlay, got %d", polandCount)
	}
}
