package parser

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"path"
	"strings"
)

const (
	WRPLMagic       uint32 = 0x1000ace5 // Bytes: E5 AC 00 10
	WRPLHeaderSize  int    = 0x4AC      // 1196 bytes standard header
	MaxChunkPayload int    = 64 * 1024 * 1024
)

var (
	ErrTooShort = errors.New("wrpl buffer shorter than header size")
	ErrBadMagic = errors.New("invalid wrpl magic bytes (expected E5 AC 00 10)")
)

// WRPLHeader represents the fixed binary header at the start of every .wrpl file
// (both single client replays and each 0000.wrpl..00NN.wrpl server replay chunk).
type WRPLHeader struct {
	Magic            uint32
	Version          uint32
	Level            string // e.g. "levels/avg_poland.bin"
	LevelSettings    string // e.g. "gamedata/missions/cta/tanks/poland/poland_dom.blk"
	BattleType       string // e.g. "domination" / raw string
	Environment      string
	Visibility       string
	RezOffset        uint32
	Difficulty       uint8
	SessionType      uint32
	SessionID        uint64
	MSetSize         uint32
	StartTime        uint32
	TimeLimit        uint32
	ReplayPartNumber uint8
	IsServerFlag     bool
}

// ParseHeader decodes the fixed WRPL binary header from a byte slice.
func ParseHeader(data []byte) (WRPLHeader, error) {
	if len(data) < WRPLHeaderSize {
		return WRPLHeader{}, fmt.Errorf("%w: got %d bytes, need %d", ErrTooShort, len(data), WRPLHeaderSize)
	}
	magic := binary.LittleEndian.Uint32(data[0x000:0x004])
	if magic != WRPLMagic {
		return WRPLHeader{}, fmt.Errorf("%w: got 0x%08x", ErrBadMagic, magic)
	}

	h := WRPLHeader{
		Magic:            magic,
		Version:          binary.LittleEndian.Uint32(data[0x004:0x008]),
		Level:            readCString(data[0x008:0x088]),
		LevelSettings:    readCString(data[0x088:0x18C]),
		BattleType:       readCString(data[0x18C:0x20C]),
		Environment:      readCString(data[0x20C:0x28C]),
		Visibility:       readCString(data[0x28C:0x2AC]),
		RezOffset:        binary.LittleEndian.Uint32(data[0x2AC:0x2B0]),
		Difficulty:       data[0x2B0],
		SessionType:      binary.LittleEndian.Uint32(data[0x2B4:0x2B8]),
		SessionID:        binary.LittleEndian.Uint64(data[0x2DC:0x2E4]),
		MSetSize:         binary.LittleEndian.Uint32(data[0x2E8:0x2EC]),
		StartTime:        binary.LittleEndian.Uint32(data[0x368:0x36C]),
		TimeLimit:        binary.LittleEndian.Uint32(data[0x374:0x378]),
		ReplayPartNumber: data[0x3A4],
	}
	// Server replays typically carry part numbers or non-zero server session markers;
	// multi-part ingestion also explicitly sets IsServerFlag when >1 chunk is present.
	h.IsServerFlag = h.ReplayPartNumber > 0 || (h.SessionType&0x01) != 0
	return h, nil
}

// SessionHex returns the canonical 16-character zero-padded lowercase hex session ID
// used by wt-game-replays.warthunder.com CDN and local storage.
func (h WRPLHeader) SessionHex() string {
	return fmt.Sprintf("%016x", h.SessionID)
}

// LevelID normalizes "levels/avg_poland.bin" -> "avg_poland".
func (h WRPLHeader) LevelID() string {
	s := strings.ReplaceAll(strings.TrimSpace(h.Level), "\\", "/")
	if s == "" {
		return "unknown"
	}
	base := path.Base(s)
	base = strings.TrimSuffix(base, ".bin")
	base = strings.TrimSuffix(base, ".blk")
	if base == "" || base == "." || base == "/" {
		return "unknown"
	}
	return strings.ToLower(base)
}

// DifficultyName maps the low difficulty bits to a human-readable War Thunder mode.
func (h WRPLHeader) DifficultyName() string {
	switch h.Difficulty & 0x0F {
	case 0:
		return "arcade"
	case 1:
		return "realistic"
	case 2:
		return "simulator"
	default:
		if h.BattleType != "" {
			return strings.ToLower(h.BattleType)
		}
		return fmt.Sprintf("mode_%d", h.Difficulty)
	}
}

// EncodeHeader serializes a WRPLHeader back into a 0x4AC-byte binary header.
// Primarily used for tests and deterministic fixture generation.
func EncodeHeader(h WRPLHeader) []byte {
	buf := make([]byte, WRPLHeaderSize)
	binary.LittleEndian.PutUint32(buf[0x000:0x004], WRPLMagic)
	binary.LittleEndian.PutUint32(buf[0x004:0x008], h.Version)
	writeCString(buf[0x008:0x088], h.Level)
	writeCString(buf[0x088:0x18C], h.LevelSettings)
	writeCString(buf[0x18C:0x20C], h.BattleType)
	writeCString(buf[0x20C:0x28C], h.Environment)
	writeCString(buf[0x28C:0x2AC], h.Visibility)
	binary.LittleEndian.PutUint32(buf[0x2AC:0x2B0], h.RezOffset)
	buf[0x2B0] = h.Difficulty
	st := h.SessionType
	if h.IsServerFlag {
		st |= 0x01
	}
	binary.LittleEndian.PutUint32(buf[0x2B4:0x2B8], st)
	binary.LittleEndian.PutUint64(buf[0x2DC:0x2E4], h.SessionID)
	binary.LittleEndian.PutUint32(buf[0x2E8:0x2EC], h.MSetSize)
	binary.LittleEndian.PutUint32(buf[0x368:0x36C], h.StartTime)
	binary.LittleEndian.PutUint32(buf[0x374:0x378], h.TimeLimit)
	buf[0x3A4] = h.ReplayPartNumber
	return buf
}

func readCString(b []byte) string {
	if idx := bytes.IndexByte(b, 0); idx >= 0 {
		b = b[:idx]
	}
	return strings.TrimSpace(string(b))
}

func writeCString(dst []byte, s string) {
	n := len(s)
	if n >= len(dst) {
		n = len(dst) - 1
	}
	copy(dst[:n], s[:n])
}
