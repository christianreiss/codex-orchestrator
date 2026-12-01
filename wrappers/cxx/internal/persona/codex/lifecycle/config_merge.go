// config_merge.go keeps MCP servers the user added to $CODEX_HOME/config.toml
// across a fleet config sync.
//
// The server bakes the whole config.toml and stays authoritative for every key
// it ships. Until now cdx replaced the file wholesale, so a `codex mcp add` or a
// hand-written [mcp_servers.<name>] block vanished on the next sync. clx already
// preserves user servers in ~/.claude.json, and cgx/ckx merge owned paths; this
// brings Codex to parity without any server change:
//
//   - The written file is the server text, byte for byte, followed by the
//     user's own [mcp_servers.<name>] tables re-encoded from the previous file.
//     Managed entries (the cdx bearer, browseros, native_settings servers) are
//     never copied from the old file, so a rotated or withdrawn credential
//     cannot survive in the merge.
//   - Ownership lives in MCPManifestFile: the server's server names from the last
//     sync. A name the fleet dropped is still in that list and is therefore not
//     mistaken for a user entry; a name the user shares with the fleet loses.
//   - Without a manifest (first sync after the upgrade) nothing is adopted: the
//     sync behaves exactly like the old wholesale write once, so a server the
//     fleet retired while the wrapper was older can never be kept by accident.
//   - Anything unexpected (server or local text unparseable, or a merged file
//     that does not re-parse to the same entries) falls back to the wholesale
//     write and reports why. A merge never leaves a user worse off than before.
//
// The manifest also records the digest of the server text and of the merged
// file, so an untouched merged file still reports the server digest and the
// bundle reply stays `unchanged` instead of re-sending the config every launch.
package lifecycle

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/pelletier/go-toml"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
)

// mcpManifest is the on-disk ownership record (codex.MCPManifestFile).
type mcpManifest struct {
	Version int      `json:"version"`
	Names   []string `json:"names"`
	// ServerSHA256 is the digest of the last server text written; MergedSHA256
	// the digest of the file as written (equal when nothing was preserved).
	ServerSHA256 string `json:"server_sha256,omitempty"`
	MergedSHA256 string `json:"merged_sha256,omitempty"`
}

func mcpManifestPath(home string) string { return filepath.Join(home, codex.MCPManifestFile) }

// loadMCPManifest returns the manifest and whether one exists and parses.
func loadMCPManifest(home string) (mcpManifest, bool) {
	raw, err := os.ReadFile(mcpManifestPath(home))
	if err != nil {
		return mcpManifest{}, false
	}
	var m mcpManifest
	if json.Unmarshal(raw, &m) != nil {
		return mcpManifest{}, false
	}
	return m, true
}

func saveMCPManifest(home string, m mcpManifest) error {
	m.Version = 1
	if m.Names == nil {
		m.Names = []string{}
	}
	body, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	return atomicWrite(mcpManifestPath(home), append(body, '\n'), 0o600)
}

// stripFleetMCP removes credentials from the active config after explicit
// trust loss. A manifest records exactly which server names the fleet owns.
func stripFleetMCP(home string) error {
	path := filepath.Join(home, "config.toml")
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	tree, err := toml.LoadBytes(raw)
	if err != nil {
		// Parser diagnostics can quote a credential from the failing line.
		return errors.New("cannot clean fleet MCP entries from invalid config.toml")
	}
	manifest, recorded := loadMCPManifest(home)
	owned := manifest.Names
	if !recorded {
		// Both names have shipped for the pre-manifest fleet connection.
		owned = []string{"cdx", "codex-orchestrator"}
	}
	changed := false
	for _, name := range owned {
		key := []string{"mcp_servers", name}
		if tree.HasPath(key) {
			if err := tree.DeletePath(key); err != nil {
				return err
			}
			changed = true
		}
	}
	if !changed {
		return nil
	}
	body, err := tree.ToTomlString()
	if err != nil {
		return errors.New("cannot encode cleaned config.toml")
	}
	current, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if !bytes.Equal(raw, current) {
		return errors.New("config.toml changed during fleet MCP cleanup; retry cleanup")
	}
	return atomicWrite(path, []byte(body), configTomlMode)
}

// bundleConfigDigest is the digest cdx reports for config.toml. While the file
// is exactly what the last merge wrote, it reports the server text the merge
// was built from, so the server can answer `unchanged`.
func bundleConfigDigest(configFile string) string {
	digest := fileDigest(configFile)
	if digest == "" {
		return ""
	}
	if m, ok := loadMCPManifest(filepath.Dir(configFile)); ok && m.MergedSHA256 != "" && m.ServerSHA256 != "" && digest == m.MergedSHA256 {
		return m.ServerSHA256
	}
	return digest
}

var (
	errMergeServerUnparseable = errors.New("server config.toml does not parse")
	errMergeLocalUnparseable  = errors.New("local config.toml does not parse")
	errMergeVerify            = errors.New("merged config.toml does not re-parse to the same MCP entries")
)

// configMerge is the result of mergeCodexConfig.
type configMerge struct {
	Body []byte
	// Managed lists the server's MCP server names; nil when the server text
	// could not be parsed (ownership then stays as it was).
	Managed []string
	// Kept lists the user MCP servers carried over, sorted.
	Kept []string
	// Dropped lists local servers not carried over because the fleet owns or
	// owned the name, sorted.
	Dropped []string
	// Fallback explains why Body is the plain server text although user
	// servers may have existed (nil when the merge ran or nothing to keep).
	Fallback error
}

// mergeCodexConfig is the pure merge. prevManaged/haveManifest come from the
// manifest of the previous sync.
func mergeCodexConfig(server, local []byte, prevManaged []string, haveManifest bool) configMerge {
	res := configMerge{Body: server}
	serverTree, err := toml.LoadBytes(server)
	if err != nil {
		res.Fallback = fmt.Errorf("%w: %v", errMergeServerUnparseable, err)
		return res
	}
	res.Managed = mcpServerNames(serverTree)
	if !haveManifest || len(bytes.TrimSpace(local)) == 0 {
		return res
	}
	localTree, err := toml.LoadBytes(local)
	if err != nil {
		res.Fallback = fmt.Errorf("%w: %v", errMergeLocalUnparseable, err)
		return res
	}
	owned := map[string]bool{}
	for _, n := range res.Managed {
		owned[n] = true
	}
	for _, n := range prevManaged {
		owned[n] = true
	}
	userServers := map[string]map[string]any{}
	for _, name := range mcpServerNames(localTree) {
		if owned[name] {
			if !containsString(res.Managed, name) {
				res.Dropped = append(res.Dropped, name)
			}
			continue
		}
		sub, ok := localTree.GetPath([]string{"mcp_servers", name}).(*toml.Tree)
		if !ok {
			continue // not a table (malformed); never guess
		}
		userServers[name] = sub.ToMap()
	}
	if len(userServers) == 0 {
		return res
	}
	names := make([]string, 0, len(userServers))
	for n := range userServers {
		names = append(names, n)
	}
	sort.Strings(names)

	var b bytes.Buffer
	b.Write(server)
	if len(server) > 0 && !bytes.HasSuffix(server, []byte("\n")) {
		b.WriteByte('\n')
	}
	b.WriteString("\n# MCP servers added locally (codex mcp add or by hand). Not fleet-managed;\n")
	b.WriteString("# cdx keeps them across syncs. A server of the same name from the fleet wins.\n")
	for _, n := range names {
		if err := encodeTable(&b, []string{"mcp_servers", n}, userServers[n]); err != nil {
			res.Fallback = fmt.Errorf("%w: encode %s: %v", errMergeVerify, n, err)
			return res
		}
	}
	merged := b.Bytes()

	// Verify by re-parsing: every managed entry identical to the server text,
	// every kept entry identical to what the user had.
	out, err := toml.LoadBytes(merged)
	if err != nil {
		res.Fallback = fmt.Errorf("%w: %v", errMergeVerify, err)
		return res
	}
	for _, n := range res.Managed {
		if !reflect.DeepEqual(subMap(serverTree, n), subMap(out, n)) {
			res.Fallback = fmt.Errorf("%w: managed %s changed", errMergeVerify, n)
			return res
		}
	}
	for _, n := range names {
		if !reflect.DeepEqual(userServers[n], subMap(out, n)) {
			res.Fallback = fmt.Errorf("%w: local %s changed", errMergeVerify, n)
			return res
		}
	}
	res.Body = merged
	res.Kept = names
	return res
}

func mcpServerNames(t *toml.Tree) []string {
	sub, ok := t.Get("mcp_servers").(*toml.Tree)
	if !ok {
		return nil
	}
	names := sub.Keys()
	sort.Strings(names)
	return names
}

func subMap(t *toml.Tree, name string) map[string]any {
	sub, ok := t.GetPath([]string{"mcp_servers", name}).(*toml.Tree)
	if !ok {
		return nil
	}
	return sub.ToMap()
}

func containsString(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// ---- minimal TOML encoder for the preserved tables ----

var bareKey = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

func tomlKey(k string) string {
	if bareKey.MatchString(k) {
		return k
	}
	return tomlString(k)
}

func tomlPath(path []string) string {
	parts := make([]string, len(path))
	for i, p := range path {
		parts[i] = tomlKey(p)
	}
	return strings.Join(parts, ".")
}

func tomlString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\t':
			b.WriteString(`\t`)
		case '\n':
			b.WriteString(`\n`)
		case '\f':
			b.WriteString(`\f`)
		case '\r':
			b.WriteString(`\r`)
		default:
			if r < 0x20 || r == 0x7f {
				fmt.Fprintf(&b, `\u%04X`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}

// encodeTable writes [path] with scalar/array keys first, then sub-tables and
// arrays of tables, keys sorted for a stable file.
func encodeTable(b *bytes.Buffer, path []string, m map[string]any) error {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	fmt.Fprintf(b, "\n[%s]\n", tomlPath(path))
	var tables, tableArrays []string
	for _, k := range keys {
		switch v := m[k].(type) {
		case map[string]any:
			tables = append(tables, k)
		case []map[string]any:
			tableArrays = append(tableArrays, k)
		default:
			s, err := tomlValue(v)
			if err != nil {
				return fmt.Errorf("%s: %w", k, err)
			}
			fmt.Fprintf(b, "%s = %s\n", tomlKey(k), s)
		}
	}
	for _, k := range tables {
		if err := encodeTable(b, append(append([]string{}, path...), k), m[k].(map[string]any)); err != nil {
			return err
		}
	}
	for _, k := range tableArrays {
		for _, item := range m[k].([]map[string]any) {
			sub := append(append([]string{}, path...), k)
			var inner bytes.Buffer
			if err := encodeTable(&inner, sub, item); err != nil {
				return err
			}
			// encodeTable emits "[x]"; an array element needs "[[x]]".
			text := inner.String()
			header := "\n[" + tomlPath(sub) + "]\n"
			b.WriteString("\n[[" + tomlPath(sub) + "]]\n")
			b.WriteString(strings.TrimPrefix(text, header))
		}
	}
	return nil
}

type tomlStringer interface{ String() string }

func tomlValue(v any) (string, error) {
	switch x := v.(type) {
	case string:
		return tomlString(x), nil
	case bool:
		return strconv.FormatBool(x), nil
	case int64:
		return strconv.FormatInt(x, 10), nil
	case uint64:
		return strconv.FormatUint(x, 10), nil
	case int:
		return strconv.Itoa(x), nil
	case float64:
		switch {
		case math.IsNaN(x):
			return "nan", nil
		case math.IsInf(x, 1):
			return "inf", nil
		case math.IsInf(x, -1):
			return "-inf", nil
		}
		s := strconv.FormatFloat(x, 'g', -1, 64)
		if !strings.ContainsAny(s, ".eE") {
			s += ".0"
		}
		return s, nil
	case time.Time:
		return x.Format(time.RFC3339Nano), nil
	case []any:
		parts := make([]string, 0, len(x))
		for _, e := range x {
			s, err := tomlValue(e)
			if err != nil {
				return "", err
			}
			parts = append(parts, s)
		}
		return "[" + strings.Join(parts, ", ") + "]", nil
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, 0, len(keys))
		for _, k := range keys {
			s, err := tomlValue(x[k])
			if err != nil {
				return "", err
			}
			parts = append(parts, tomlKey(k)+" = "+s)
		}
		return "{" + strings.Join(parts, ", ") + "}", nil
	case tomlStringer: // toml.LocalDate, LocalTime, LocalDateTime
		return x.String(), nil
	}
	return "", fmt.Errorf("unsupported TOML value %T", v)
}

// writeMergedConfig writes the server's config.toml, keeping the user's own MCP
// servers, and records ownership. Codex itself may rewrite config.toml (project
// trust, `codex mcp add`), so the local file is re-read right before the
// rename; if it changed meanwhile the merge is redone from the new contents.
func writeMergedConfig(configFile string, server []byte, logger *slog.Logger) error {
	home := filepath.Dir(configFile)
	prev, haveManifest := loadMCPManifest(home)
	var res configMerge
	for attempt := 0; ; attempt++ {
		local, err := os.ReadFile(configFile)
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		res = mergeCodexConfig(server, local, prev.Names, haveManifest)
		again, _ := os.ReadFile(configFile)
		if bytes.Equal(local, again) || attempt >= 2 {
			break
		}
	}
	if res.Fallback != nil {
		logger.Warn("config.toml written from the fleet text alone; local MCP servers were not preserved this sync", "err", res.Fallback)
	}
	if len(res.Kept) > 0 {
		logger.Info("config.toml: kept locally added MCP servers", "servers", strings.Join(res.Kept, ","))
	}
	if len(res.Dropped) > 0 {
		logger.Info("config.toml: removed MCP servers the fleet no longer ships", "servers", strings.Join(res.Dropped, ","))
	}
	if err := atomicWrite(configFile, res.Body, configTomlMode); err != nil {
		return err
	}
	next := mcpManifest{Names: res.Managed, ServerSHA256: sha256Hex(server), MergedSHA256: sha256Hex(res.Body)}
	if res.Managed == nil {
		if !haveManifest {
			return nil // stay in bootstrap: ownership unknown
		}
		next.Names = prev.Names
	}
	if err := saveMCPManifest(home, next); err != nil {
		logger.Warn("MCP ownership manifest not written; the next sync adopts no local MCP servers", "err", err)
	}
	return nil
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}
