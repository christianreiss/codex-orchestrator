package claude

import "testing"

func TestUserSettingsPerModelEffort(t *testing.T) {
	raw := []byte(`{"model":"claude-opus-5-5","effortLevel":"low","modelSettings":{"claude-opus-5-5":{"effortLevel":"xhigh","autoCompactWindow":300000},"claude-sonnet-4-6":{"effortLevel":"medium"}}}`)
	for _, tc := range []struct{ selected, effort string }{
		{"", "xhigh"}, {"claude-opus-5-5[1m]", "xhigh"}, {"claude-sonnet-4-6", "medium"},
		{"claude-haiku-5-5", ""}, {"claude-opus-4-7", "low"},
	} {
		model, effort := UserSettingsPreferences(raw, tc.selected)
		if model != "claude-opus-5-5" || effort != tc.effort {
			t.Fatalf("selected %q = %q / %q", tc.selected, model, effort)
		}
	}
}

func TestFable52UsesOnlyItsOwnUserEffort(t *testing.T) {
	for _, model := range []string{"claude-fable-5-2", "claude-fable-5-2[1m]"} {
		for _, level := range []string{"", "high"} {
			raw := []byte(`{"model":"` + model + `","effortLevel":"low","modelSettings":{"claude-fable-5-2":{"effortLevel":"` + level + `"},"claude-fable-5-1":{"effortLevel":"xhigh"}}}`)
			for _, selection := range []string{"", model} {
				gotModel, effort := UserSettingsPreferences(raw, selection)
				if gotModel != model || effort != level {
					t.Fatalf("model %q selection %q effort=%q: got %q / %q", model, selection, level, gotModel, effort)
				}
			}
		}
	}
	// Older active Fable versions retain the legacy user preference.
	for _, model := range []string{"claude-fable-5-1", "claude-fable-5"} {
		_, effort := UserSettingsPreferences([]byte(`{"model":"`+model+`","effortLevel":"low"}`), "")
		if effort != "low" {
			t.Fatalf("legacy preference lost for %s", model)
		}
	}
}

// Measured on Claude Code 2.1.358 against a local mock: the top-level key does
// not reach these selections, and an alias reads the entry of the model it
// resolves to before an entry under the alias itself.
func TestUserSettingsLegacyEffortPerSelection(t *testing.T) {
	for _, tc := range []struct{ selected, canonical, legacy string }{
		{"claude-mythos-5-2", "", ""},
		{"claude-mythos-5-1", "", "low"},
		{"claude-fable-5-1", "", "low"},
		{"opus", "claude-opus-5-6", ""},
		{"sonnet", "claude-sonnet-5-6", ""},
		{"haiku", "claude-haiku-5-5", ""},
		{"fable", "claude-fable-5-2", ""},
	} {
		for _, selected := range []string{tc.selected, tc.selected + "[1m]"} {
			if _, effort := UserSettingsPreferences([]byte(`{"effortLevel":"low"}`), selected); effort != tc.legacy {
				t.Errorf("%s: top-level effort = %q, want %q", selected, effort, tc.legacy)
			}
			if tc.canonical == "" {
				continue
			}
			for raw, want := range map[string]string{
				`{"effortLevel":"low","modelSettings":{"` + tc.canonical + `":{"effortLevel":"xhigh"},"` + tc.selected + `":{"effortLevel":"high"}}}`: "xhigh",
				`{"effortLevel":"low","modelSettings":{"` + tc.selected + `":{"effortLevel":"high"}}}`:                                                "high",
			} {
				if _, effort := UserSettingsPreferences([]byte(raw), selected); effort != want {
					t.Errorf("%s with %s: effort = %q, want %q", selected, raw, effort, want)
				}
			}
		}
	}
}
