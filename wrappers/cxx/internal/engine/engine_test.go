package engine_test

import (
	"reflect"
	"slices"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
)

// Every engine sets every fact. A new field must be set for all four, and a
// new engine needs every field.
func TestEveryDescriptorFieldIsSet(t *testing.T) {
	all := engine.All()
	if got := engine.Names(); !slices.Equal(got, []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi}) {
		t.Fatalf("engines %v", got)
	}
	seen := map[string]map[string]bool{}
	for _, d := range all {
		v := reflect.ValueOf(d)
		for i := range v.NumField() {
			field := v.Type().Field(i)
			switch value := v.Field(i); value.Kind() {
			case reflect.String:
				if value.String() == "" {
					t.Errorf("%s: %s is empty", d.Name, field.Name)
				}
				if seen[field.Name] == nil {
					seen[field.Name] = map[string]bool{}
				}
				if seen[field.Name][value.String()] {
					t.Errorf("%s: %s %q is shared with another engine", d.Name, field.Name, value.String())
				}
				seen[field.Name][value.String()] = true
			default:
				t.Errorf("%s: field %s has kind %s; extend this test", d.Name, field.Name, value.Kind())
			}
		}
		if got, ok := engine.Lookup(d.Name); !ok || got != d {
			t.Errorf("Lookup(%q) = %+v %t", d.Name, got, ok)
		}
		if got, ok := engine.ForWrapper(d.Wrapper); !ok || got != d {
			t.Errorf("ForWrapper(%q) = %+v %t", d.Wrapper, got, ok)
		}
		if !engine.IsHandOffMarker(d.RestartedEnv) {
			t.Errorf("%s: %s is not a hand-off marker", d.Name, d.RestartedEnv)
		}
	}
	for _, name := range []string{"", "Codex", "other", "cxx"} {
		if _, ok := engine.Lookup(name); ok {
			t.Errorf("Lookup(%q) found an engine", name)
		}
		if _, ok := engine.ForWrapper(name); ok {
			t.Errorf("ForWrapper(%q) found an engine", name)
		}
	}
}

// The config file and variable must agree with the config loader.
func TestDescriptorsMatchTheConfigLoader(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", "/xdg")
	for _, d := range engine.All() {
		t.Setenv(d.ConfigEnv, "")
		path, err := config.DefaultPathForEngine(d.Name)
		if err != nil || path != "/xdg/codex-orchestrator/"+d.ConfigFile {
			t.Errorf("%s: default path %q %v", d.Name, path, err)
		}
		t.Setenv(d.ConfigEnv, "/explicit.json")
		if path, err := config.DefaultPathForEngine(d.Name); err != nil || path != "/explicit.json" {
			t.Errorf("%s: %s not honoured: %q %v", d.Name, d.ConfigEnv, path, err)
		}
	}
}

// Callers cannot change the shared tables.
func TestAccessorsReturnCopies(t *testing.T) {
	engine.All()[0].Name = "changed"
	engine.HandOffMarkers()[0] = "changed"
	if engine.All()[0].Name != config.EngineCodex || engine.HandOffMarkers()[0] != "CXX_UPDATE_WRAPPER_DONE" {
		t.Fatal("shared table changed through an accessor")
	}
}
