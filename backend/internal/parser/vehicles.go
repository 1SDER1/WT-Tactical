package parser

import (
	"encoding/json"
	"os"
	"strings"
	"sync"
)

var (
	vehicleCatalogMu  sync.RWMutex
	vehicleCatalogMap = map[string]string{}
)

// LoadVehicleCatalog loads data/catalog/vehicles_catalog.json (built from E:\WarThunder\char.vromfs.bin)
// so ClassifyVehicle returns exact War Thunder classes for all 2500+ vehicles.
func LoadVehicleCatalog(jsonPath string) error {
	b, err := os.ReadFile(jsonPath)
	if err != nil {
		return err
	}
	var m map[string]string
	if err := json.Unmarshal(b, &m); err != nil {
		return err
	}
	vehicleCatalogMu.Lock()
	defer vehicleCatalogMu.Unlock()
	for k, v := range m {
		vehicleCatalogMap[strings.ToLower(strings.TrimSpace(k))] = v
	}
	return nil
}

// ClassifyVehicle maps a War Thunder vehicle internal ID to one of:
// light_tank | medium_tank | heavy_tank | spg | spaa | fighter | attacker | bomber | helicopter | ship.
func ClassifyVehicle(vehicleID string) string {
	id := cleanVehicleID(vehicleID)
	if id == "" {
		return "medium_tank"
	}

	vehicleCatalogMu.RLock()
	if cls, ok := vehicleCatalogMap[id]; ok && cls != "" {
		vehicleCatalogMu.RUnlock()
		return cls
	}
	vehicleCatalogMu.RUnlock()

	// Heuristic fallback when catalog isn't loaded yet (e.g. unit tests)
	switch {
	case strings.Contains(id, "ka_5") || strings.Contains(id, "mi_2") || strings.Contains(id, "mi_8") ||
		strings.Contains(id, "ah_64") || strings.Contains(id, "ah_1") || strings.Contains(id, "uh_1") ||
		strings.Contains(id, "ec_665") || strings.Contains(id, "z_10") || strings.Contains(id, "heli"):
		return "helicopter"
	case strings.Contains(id, "zsu") || strings.Contains(id, "flak") || strings.Contains(id, "gepard") ||
		strings.Contains(id, "shilka") || strings.Contains(id, "tunguska") || strings.Contains(id, "pantsir") ||
		strings.Contains(id, "adats") || strings.Contains(id, "ostwind") || strings.Contains(id, "wirbelwind") ||
		strings.Contains(id, "dshk") || strings.Contains(id, "strela") || strings.Contains(id, "roland") ||
		strings.Contains(id, "otomatic") || strings.Contains(id, "sidam") || strings.Contains(id, "m163") ||
		strings.Contains(id, "m247") || strings.Contains(id, "lav_ad") || strings.Contains(id, "itpsv"):
		return "spaa"
	case strings.Contains(id, "bmp") || strings.Contains(id, "bmd") || strings.Contains(id, "bradley") ||
		strings.Contains(id, "cv_90") || strings.Contains(id, "strf_90") || strings.Contains(id, "puma") ||
		strings.Contains(id, "marder") || strings.Contains(id, "pt_76") || strings.Contains(id, "hstvl") ||
		strings.Contains(id, "sprut") || strings.Contains(id, "tam") || strings.Contains(id, "radkampfwagen") ||
		strings.Contains(id, "centauro") || strings.Contains(id, "type_16") || strings.Contains(id, "begleit") ||
		strings.Contains(id, "m18") || strings.Contains(id, "m41") || strings.Contains(id, "m24") ||
		strings.Contains(id, "amx_13") || strings.Contains(id, "ebr") || strings.Contains(id, "bt_"):
		return "light_tank"
	case strings.Contains(id, "stug") || strings.Contains(id, "su_85") || strings.Contains(id, "su_100") ||
		strings.Contains(id, "su_152") || strings.Contains(id, "isu_") || strings.Contains(id, "jagd") ||
		strings.Contains(id, "ferdinand") || strings.Contains(id, "elefant") || strings.Contains(id, "nashorn") ||
		strings.Contains(id, "m10") || strings.Contains(id, "m36") || strings.Contains(id, "shturm") ||
		strings.Contains(id, "khrizantema") || strings.Contains(id, "m109") || strings.Contains(id, "pzh") ||
		strings.Contains(id, "2s1") || strings.Contains(id, "2s3") || strings.Contains(id, "vidar"):
		return "spg"
	case strings.Contains(id, "tiger") || strings.Contains(id, "kv_") || strings.Contains(id, "is_1") ||
		strings.Contains(id, "is_2") || strings.Contains(id, "is_3") || strings.Contains(id, "is_4") ||
		strings.Contains(id, "is_6") || strings.Contains(id, "is_7") || strings.Contains(id, "maus") ||
		strings.Contains(id, "churchill") || strings.Contains(id, "conqueror") || strings.Contains(id, "t29") ||
		strings.Contains(id, "t32") || strings.Contains(id, "t34_heavy") || strings.Contains(id, "m103"):
		return "heavy_tank"
	case strings.Contains(id, "pe-2") || strings.Contains(id, "pe_2") || strings.Contains(id, "tu-") ||
		strings.Contains(id, "tu_") || strings.Contains(id, "b-17") || strings.Contains(id, "b-29") ||
		strings.Contains(id, "he-111") || strings.Contains(id, "ju-88") || strings.Contains(id, "ju-288") ||
		strings.Contains(id, "lancaster") || strings.Contains(id, "ar-234"):
		return "bomber"
	case strings.Contains(id, "su_25") || strings.Contains(id, "su-25") || strings.Contains(id, "a_10") ||
		strings.Contains(id, "a-10") || strings.Contains(id, "il-2") || strings.Contains(id, "il_2") ||
		strings.Contains(id, "su_34") || strings.Contains(id, "su_24") || strings.Contains(id, "f_111") ||
		strings.Contains(id, "harrier") || strings.Contains(id, "av_8") || strings.Contains(id, "tornado") ||
		strings.Contains(id, "a_6") || strings.Contains(id, "a_7") || strings.Contains(id, "amx_a") ||
		strings.Contains(id, "strike") || strings.Contains(id, "ucav") || strings.Contains(id, "orion"):
		return "attacker"
	case strings.Contains(id, "f_16") || strings.Contains(id, "f-16") || strings.Contains(id, "f_15") ||
		strings.Contains(id, "f_14") || strings.Contains(id, "f_4") || strings.Contains(id, "mig_") ||
		strings.Contains(id, "mig-") || strings.Contains(id, "su_27") || strings.Contains(id, "su_30") ||
		strings.Contains(id, "bf_109") || strings.Contains(id, "bf-109") || strings.Contains(id, "fw_190") ||
		strings.Contains(id, "spitfire") || strings.Contains(id, "p-51") || strings.Contains(id, "p-47") ||
		strings.Contains(id, "yak-") || strings.Contains(id, "yak_") || strings.Contains(id, "la-") ||
		strings.Contains(id, "mirage") || strings.Contains(id, "gripen") || strings.Contains(id, "eurofighter") ||
		strings.Contains(id, "rafale") || strings.Contains(id, "f_18"):
		return "fighter"
	default:
		return "medium_tank"
	}
}
