package gamemaps

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/klauspost/compress/zstd"
)

var (
	ErrGameDirMissing = errors.New("war thunder game directory not configured or missing")
	ErrLevelNotFound  = errors.New("level .bin not found in game directory")
	ErrInvalidLevel   = errors.New("invalid level_id")
	ErrLnavNotFound   = errors.New("Lnav chunk not found in level .bin")
	validLevelRe      = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,80}$`)
)

// GameMapMesh holds decoded 3D triangles extracted directly from a War Thunder
// level's ZSTD-compressed Lnav (Detour/Recast VAND) navmesh chunk.
// Coordinates are Dagor world meters (+X East, +Y Up, +Z North).
type GameMapMesh struct {
	LevelID  string
	BMin     [3]float32
	BMax     [3]float32
	TriCount int
	// Flat xyz float32 triplets: length == TriCount * 9
	Positions []float32
	// Per-triangle Detour area byte: length == TriCount
	Areas []uint8
}

// DetectGameDir returns an existing War Thunder directory (with levels/) from
// explicit, WT_GAME_DIR, or common Windows/Linux/macOS install paths.
func DetectGameDir(explicit string) string {
	candidates := []string{}
	if s := strings.TrimSpace(explicit); s != "" {
		candidates = append(candidates, s)
	}
	if s := strings.TrimSpace(os.Getenv("WT_GAME_DIR")); s != "" {
		candidates = append(candidates, s)
	}
	candidates = append(candidates,
		`E:\WarThunder`,
		`E:\War Thunder`,
		`E:\Games\WarThunder`,
		`E:\Games\War Thunder`,
		`E:\SteamLibrary\steamapps\common\War Thunder`,
		`D:\WarThunder`,
		`D:\War Thunder`,
		`D:\Games\WarThunder2`,
		`D:\Games\WarThunder`,
		`D:\Games\War Thunder`,
		`D:\SteamLibrary\steamapps\common\War Thunder`,
		`C:\WarThunder`,
		`C:\War Thunder`,
		`C:\Games\WarThunder`,
		`C:\Games\War Thunder`,
		`C:\Program Files (x86)\Steam\steamapps\common\War Thunder`,
		`F:\WarThunder`,
		`F:\Games\WarThunder`,
		`F:\SteamLibrary\steamapps\common\War Thunder`,
	)
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		candidates = append(candidates,
			filepath.Join(home, "WarThunder"),
			filepath.Join(home, ".local", "share", "Steam", "steamapps", "common", "War Thunder"),
			filepath.Join(home, "Library", "Application Support", "Steam", "steamapps", "common", "War Thunder"),
		)
	}
	for _, c := range candidates {
		levels := filepath.Join(c, "levels")
		if info, err := os.Stat(levels); err == nil && info.IsDir() {
			return c
		}
	}
	return ""
}

// CountLevels counts *.bin files under <gameDir>/levels/.
func CountLevels(gameDir string) int {
	if gameDir == "" {
		return 0
	}
	entries, err := os.ReadDir(filepath.Join(gameDir, "levels"))
	if err != nil {
		return 0
	}
	n := 0
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(strings.ToLower(e.Name()), ".bin") {
			n++
		}
	}
	return n
}

// ExtractLevelNavMesh reads <gameDir>/levels/<levelID>.bin (read-only) and decodes
// its Lnav (VAND/Detour) 3D triangle mesh.
func ExtractLevelNavMesh(gameDir, levelID string) (*GameMapMesh, error) {
	if gameDir == "" {
		return nil, ErrGameDirMissing
	}
	lvl := strings.ToLower(strings.TrimSpace(levelID))
	if !validLevelRe.MatchString(lvl) {
		return nil, ErrInvalidLevel
	}
	path := filepath.Join(gameDir, "levels", lvl+".bin")
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrLevelNotFound
		}
		return nil, fmt.Errorf("read level %s: %w", lvl, err)
	}
	lnav, err := findDBLDChunk(data, "Lnav")
	if err != nil {
		return nil, err
	}
	raw, err := decompressLnav(lnav)
	if err != nil {
		return nil, err
	}
	mesh, err := ParseVANDMesh(lvl, raw)
	if err != nil {
		return nil, err
	}
	return mesh, nil
}

// EncodeBinary serializes GameMapMesh into compact WTGM v1 binary format:
//   [0..4]   "WTGM"
//   [4..8]   uint32 version (1)
//   [8..32]  float32[6] bmin.x, bmin.y, bmin.z, bmax.x, bmax.y, bmax.z
//   [32..36] uint32 triCount
//   [36..]   float32[triCount * 9] positions (x, y, z per vertex)
//   [...]    uint8[triCount] areas
func (m *GameMapMesh) EncodeBinary() []byte {
	hdrLen := 36
	posBytes := len(m.Positions) * 4
	areaBytes := len(m.Areas)
	buf := make([]byte, hdrLen+posBytes+areaBytes)
	copy(buf[0:4], "WTGM")
	binary.LittleEndian.PutUint32(buf[4:8], 1)
	binary.LittleEndian.PutUint32(buf[8:12], math.Float32bits(m.BMin[0]))
	binary.LittleEndian.PutUint32(buf[12:16], math.Float32bits(m.BMin[1]))
	binary.LittleEndian.PutUint32(buf[16:20], math.Float32bits(m.BMin[2]))
	binary.LittleEndian.PutUint32(buf[20:24], math.Float32bits(m.BMax[0]))
	binary.LittleEndian.PutUint32(buf[24:28], math.Float32bits(m.BMax[1]))
	binary.LittleEndian.PutUint32(buf[28:32], math.Float32bits(m.BMax[2]))
	binary.LittleEndian.PutUint32(buf[32:36], uint32(m.TriCount))
	off := hdrLen
	for _, v := range m.Positions {
		binary.LittleEndian.PutUint32(buf[off:off+4], math.Float32bits(v))
		off += 4
	}
	copy(buf[off:], m.Areas)
	return buf
}

func findDBLDChunk(data []byte, wantTag string) ([]byte, error) {
	if len(data) < 0x128 || !bytes.HasPrefix(data, []byte("DBLD")) {
		return nil, fmt.Errorf("not a DBLD level container")
	}
	pos := 0x120
	for pos+8 <= len(data) {
		sz := int(binary.LittleEndian.Uint32(data[pos : pos+4]))
		tag := string(data[pos+4 : pos+8])
		if sz < 4 || pos+4+sz > len(data) {
			break
		}
		if tag == wantTag {
			return data[pos+8 : pos+4+sz], nil
		}
		pos += 4 + sz
	}
	return nil, ErrLnavNotFound
}

func decompressLnav(payload []byte) ([]byte, error) {
	if len(payload) < 8 {
		return nil, errors.New("Lnav payload too short")
	}
	// Dagor stores [uint32 uncompSize|flags][zstd stream]
	zMagic := []byte{0x28, 0xB5, 0x2F, 0xFD}
	zIdx := bytes.Index(payload[:min(32, len(payload))], zMagic)
	if zIdx < 0 {
		if len(payload) >= 4 && string(payload[0:4]) == "VAND" {
			return payload, nil
		}
		return nil, errors.New("Lnav is not zstd-compressed or raw VAND")
	}
	hdr := binary.LittleEndian.Uint32(payload[0:4])
	uncompSize := int(hdr & 0x3FFFFFFF)
	const maxAllowed = 64 << 20 // 64 MiB safety cap
	if uncompSize < 100 || uncompSize > maxAllowed {
		uncompSize = 0
	}

	dec, err := zstd.NewReader(nil)
	if err != nil {
		return nil, fmt.Errorf("create zstd reader: %w", err)
	}
	defer dec.Close()

	var dst []byte
	if uncompSize > 0 {
		dst = make([]byte, 0, uncompSize)
	}
	out, err := dec.DecodeAll(payload[zIdx:], dst)
	// Some WT level chunks have minor trailing padding after the ZSTD frame;
	// accept partial output when it matches the declared uncompressed size and starts with VAND.
	if err != nil && !(len(out) >= 100 && string(out[0:4]) == "VAND" && (uncompSize == 0 || len(out) >= uncompSize)) {
		return nil, fmt.Errorf("decompress Lnav zstd: %w", err)
	}
	return out, nil
}

func align4(n int) int {
	return (n + 3) &^ 3
}

// ParseVANDMesh decodes a 64-bit Recast/Detour VAND mesh tile buffer.
func ParseVANDMesh(levelID string, raw []byte) (*GameMapMesh, error) {
	const headerSize = 100
	if len(raw) < headerSize || string(raw[0:4]) != "VAND" {
		return nil, errors.New("invalid VAND navmesh header")
	}
	polyCount := int(binary.LittleEndian.Uint32(raw[24:28]))
	vertCount := int(binary.LittleEndian.Uint32(raw[28:32]))
	maxLinkCount := int(binary.LittleEndian.Uint32(raw[32:36]))
	detailMeshCount := int(binary.LittleEndian.Uint32(raw[36:40]))
	detailVertCount := int(binary.LittleEndian.Uint32(raw[40:44]))
	detailTriCount := int(binary.LittleEndian.Uint32(raw[44:48]))

	if polyCount <= 0 || vertCount <= 0 || polyCount > 500000 || vertCount > 1000000 {
		return nil, fmt.Errorf("invalid VAND counts: polys=%d verts=%d", polyCount, vertCount)
	}

	bmin := [3]float32{
		math.Float32frombits(binary.LittleEndian.Uint32(raw[72:76])),
		math.Float32frombits(binary.LittleEndian.Uint32(raw[76:80])),
		math.Float32frombits(binary.LittleEndian.Uint32(raw[80:84])),
	}
	bmax := [3]float32{
		math.Float32frombits(binary.LittleEndian.Uint32(raw[84:88])),
		math.Float32frombits(binary.LittleEndian.Uint32(raw[88:92])),
		math.Float32frombits(binary.LittleEndian.Uint32(raw[92:96])),
	}

	vertsOff := headerSize
	polysOff := vertsOff + align4(vertCount*12)
	// Support both 64-bit dtLink (16 bytes) and 32-bit dtLink (12 bytes)
	linksSize := align4(maxLinkCount * 16)
	dMeshOff := polysOff + align4(polyCount*32) + linksSize
	dVertOff := dMeshOff + align4(detailMeshCount*12)
	dTriOff := dVertOff + align4(detailVertCount*12)
	needEnd := dTriOff + align4(detailTriCount*4)

	if needEnd > len(raw) {
		// Retry with 12-byte dtLink layout
		linksSize = align4(maxLinkCount * 12)
		dMeshOff = polysOff + align4(polyCount*32) + linksSize
		dVertOff = dMeshOff + align4(detailMeshCount*12)
		dTriOff = dVertOff + align4(detailVertCount*12)
		needEnd = dTriOff + align4(detailTriCount*4)
	}
	if needEnd > len(raw) {
		// Fallback to coarse base polygons if detail section is absent/truncated
		detailMeshCount = 0
		detailTriCount = 0
	}

	readVec3 := func(base, idx int) (float32, float32, float32, bool) {
		off := base + idx*12
		if off < 0 || off+12 > len(raw) {
			return 0, 0, 0, false
		}
		x := math.Float32frombits(binary.LittleEndian.Uint32(raw[off : off+4]))
		y := math.Float32frombits(binary.LittleEndian.Uint32(raw[off+4 : off+8]))
		z := math.Float32frombits(binary.LittleEndian.Uint32(raw[off+8 : off+12]))
		if math.IsNaN(float64(x)) || math.IsNaN(float64(y)) || math.IsNaN(float64(z)) {
			return 0, 0, 0, false
		}
		return x, y, z, true
	}

	estTris := detailTriCount
	if estTris <= 0 {
		estTris = polyCount * 2
	}
	positions := make([]float32, 0, estTris*9)
	areas := make([]uint8, 0, estTris)

	emitTri := func(x0, y0, z0, x1, y1, z1, x2, y2, z2 float32, area uint8) {
		positions = append(positions, x0, y0, z0, x1, y1, z1, x2, y2, z2)
		areas = append(areas, area)
	}

	useDetail := detailMeshCount == polyCount && detailTriCount > 0 && needEnd <= len(raw)

	for p := 0; p < polyCount; p++ {
		pOff := polysOff + p*32
		if pOff+32 > len(raw) {
			break
		}
		nv := int(raw[pOff+30])
		area := raw[pOff+31] & 0x3F
		if nv < 3 || nv > 6 {
			continue
		}
		var pv [6]int
		for i := 0; i < nv; i++ {
			pv[i] = int(binary.LittleEndian.Uint16(raw[pOff+4+i*2 : pOff+6+i*2]))
		}

		if useDetail {
			dmOff := dMeshOff + p*12
			vertBase := int(binary.LittleEndian.Uint32(raw[dmOff : dmOff+4]))
			triBase := int(binary.LittleEndian.Uint32(raw[dmOff+4 : dmOff+8]))
			triCount := int(raw[dmOff+9])
			for t := 0; t < triCount; t++ {
				tOff := dTriOff + (triBase+t)*4
				if tOff+3 > len(raw) {
					break
				}
				var vx, vy, vz [3]float32
				ok := true
				for k := 0; k < 3; k++ {
					ti := int(raw[tOff+k])
					if ti < nv {
						if pv[ti] >= vertCount {
							ok = false
							break
						}
						vx[k], vy[k], vz[k], ok = readVec3(vertsOff, pv[ti])
					} else {
						di := vertBase + (ti - nv)
						if di >= detailVertCount {
							ok = false
							break
						}
						vx[k], vy[k], vz[k], ok = readVec3(dVertOff, di)
					}
					if !ok {
						break
					}
				}
				if ok {
					emitTri(vx[0], vy[0], vz[0], vx[1], vy[1], vz[1], vx[2], vy[2], vz[2], area)
				}
			}
			continue
		}

		// Coarse polygon fan fallback
		if pv[0] >= vertCount {
			continue
		}
		x0, y0, z0, ok0 := readVec3(vertsOff, pv[0])
		if !ok0 {
			continue
		}
		for i := 1; i+1 < nv; i++ {
			if pv[i] >= vertCount || pv[i+1] >= vertCount {
				continue
			}
			x1, y1, z1, ok1 := readVec3(vertsOff, pv[i])
			x2, y2, z2, ok2 := readVec3(vertsOff, pv[i+1])
			if ok1 && ok2 {
				emitTri(x0, y0, z0, x1, y1, z1, x2, y2, z2, area)
			}
		}
	}

	triCount := len(areas)
	if triCount == 0 {
		return nil, errors.New("no valid triangles decoded from VAND mesh")
	}

	return &GameMapMesh{
		LevelID:   levelID,
		BMin:      bmin,
		BMax:      bmax,
		TriCount:  triCount,
		Positions: positions,
		Areas:     areas,
	}, nil
}
