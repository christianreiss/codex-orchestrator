package agentbus

import (
	"encoding/json"
	"testing"
)

// The catalogue owns each tool's name and schema, the table its handler. A tool
// in one and not the other is either unreachable or uncallable.
func TestMCPToolTableMatchesCatalogue(t *testing.T) {
	var catalog []struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(toolCatalogJSON(), &catalog); err != nil {
		t.Fatal(err)
	}
	listed := map[string]bool{}
	for _, tool := range catalog {
		listed[tool.Name] = true
		if entry, ok := mcpTools[tool.Name]; !ok || entry.handler == nil {
			t.Errorf("catalogue tool %s has no handler in the tool table", tool.Name)
		}
	}
	for name := range mcpTools {
		if !listed[name] {
			t.Errorf("tool table entry %s is not in the catalogue", name)
		}
	}
}
