package main

import (
	"reflect"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
)

// Every engine has every host operation, and no operation table exists for an
// engine internal/engine does not know.
func TestEveryEngineHasEveryHostOperation(t *testing.T) {
	if len(hostEngineOps) != len(engine.All()) {
		t.Fatalf("%d operation tables for %d engines", len(hostEngineOps), len(engine.All()))
	}
	for _, d := range engine.All() {
		ops, ok := hostEngineOps[d.Name]
		if !ok {
			t.Errorf("%s: no operations", d.Name)
			continue
		}
		v := reflect.ValueOf(ops)
		for i := range v.NumField() {
			if v.Field(i).IsNil() {
				t.Errorf("%s: %s is not set", d.Name, v.Type().Field(i).Name)
			}
		}
	}
}
