package gamemaps

import (
	"encoding/binary"
	"math"
	"os"
	"path/filepath"
	"testing"
)

func putF32(dst []byte, off int, v float32) {
	binary.LittleEndian.PutUint32(dst[off:off+4], math.Float32bits(v))
}

func TestParseVANDMeshSingleTriangle(t *testing.T) {
	// Construct minimal valid VAND buffer: 1 poly (3 verts), 0 links, 1 detail mesh, 0 detail verts, 1 detail tri
	headerSize := 100
	vertsSize := 3 * 12
	polysSize := 32
	dMeshSize := 12
	dTriSize := 4
	raw := make([]byte, headerSize+vertsSize+polysSize+dMeshSize+dTriSize)

	copy(raw[0:4], "VAND")
	binary.LittleEndian.PutUint32(raw[4:8], 7)
	binary.LittleEndian.PutUint32(raw[24:28], 1) // polyCount
	binary.LittleEndian.PutUint32(raw[28:32], 3) // vertCount
	binary.LittleEndian.PutUint32(raw[32:36], 0) // maxLinkCount
	binary.LittleEndian.PutUint32(raw[36:40], 1) // detailMeshCount
	binary.LittleEndian.PutUint32(raw[40:44], 0) // detailVertCount
	binary.LittleEndian.PutUint32(raw[44:48], 1) // detailTriCount
	putF32(raw, 72, 0)
	putF32(raw, 76, 0)
	putF32(raw, 80, 0)
	putF32(raw, 84, 100)
	putF32(raw, 88, 25)
	putF32(raw, 92, 100)

	// Verts
	putF32(raw, headerSize+0, 10)
	putF32(raw, headerSize+4, 5)
	putF32(raw, headerSize+8, 20)
	putF32(raw, headerSize+12, 30)
	putF32(raw, headerSize+16, 6)
	putF32(raw, headerSize+20, 20)
	putF32(raw, headerSize+24, 20)
	putF32(raw, headerSize+28, 7)
	putF32(raw, headerSize+32, 40)

	// Poly
	pOff := headerSize + vertsSize
	binary.LittleEndian.PutUint16(raw[pOff+4:pOff+6], 0)
	binary.LittleEndian.PutUint16(raw[pOff+6:pOff+8], 1)
	binary.LittleEndian.PutUint16(raw[pOff+8:pOff+10], 2)
	raw[pOff+30] = 3    // vertCount
	raw[pOff+31] = 0x3f // area

	// Detail mesh
	dmOff := pOff + polysSize
	raw[dmOff+9] = 1 // triCount

	// Detail tri
	dtOff := dmOff + dMeshSize
	raw[dtOff+0] = 0
	raw[dtOff+1] = 1
	raw[dtOff+2] = 2

	mesh, err := ParseVANDMesh("avg_test", raw)
	if err != nil {
		t.Fatalf("ParseVANDMesh failed: %v", err)
	}
	if mesh.TriCount != 1 {
		t.Fatalf("expected 1 tri, got %d", mesh.TriCount)
	}
	if len(mesh.Positions) != 9 || mesh.Positions[0] != 10 || mesh.Positions[4] != 6 || mesh.Positions[8] != 40 {
		t.Fatalf("unexpected positions: %v", mesh.Positions)
	}
	if mesh.Areas[0] != 0x3f {
		t.Fatalf("unexpected area: %d", mesh.Areas[0])
	}
	bin := mesh.EncodeBinary()
	if string(bin[0:4]) != "WTGM" {
		t.Fatalf("bad magic: %q", bin[0:4])
	}
}

func TestExtractLevelNavMeshRejectsTraversal(t *testing.T) {
	if _, err := ExtractLevelNavMesh(`D:\Games\WarThunder2`, "../etc/passwd"); err != ErrInvalidLevel {
		t.Fatalf("expected ErrInvalidLevel, got %v", err)
	}
}

func TestDetectGameDirPriority(t *testing.T) {
	explicitDir := filepath.Join(t.TempDir(), "explicit_wt")
	envDir := filepath.Join(t.TempDir(), "env_wt")
	invalidDir := filepath.Join(t.TempDir(), "missing_levels")

	if err := os.MkdirAll(filepath.Join(explicitDir, "levels"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(envDir, "levels"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(invalidDir, 0o755); err != nil {
		t.Fatal(err)
	}

	t.Setenv("WT_GAME_DIR", envDir)

	if got := DetectGameDir(explicitDir); got != explicitDir {
		t.Fatalf("expected explicit dir %q, got %q", explicitDir, got)
	}
	if got := DetectGameDir(invalidDir); got != envDir {
		t.Fatalf("expected fallback to WT_GAME_DIR %q when explicit lacks levels/, got %q", envDir, got)
	}
	if got := DetectGameDir(""); got != envDir {
		t.Fatalf("expected WT_GAME_DIR %q when explicit is empty, got %q", envDir, got)
	}
}
