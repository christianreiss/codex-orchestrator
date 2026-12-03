package grok

import (
	"reflect"
	"testing"
)

func TestQuotaResetOnRunAndResumePreservesNativeArguments(t *testing.T) {
	for _, command := range []string{"run", "resume"} {
		args := []string{command, "--quota-choice-reset", "--model", "--quota-choice-reset", "--", "--quota-choice-reset"}
		o, err := parse(args)
		want := []string{"--model", "--quota-choice-reset", "--", "--quota-choice-reset"}
		if command == "resume" {
			want = append([]string{"--resume"}, want...)
		}
		if err != nil || !o.quotaChoiceReset || !reflect.DeepEqual(o.args, want) {
			t.Fatalf("%s reset=%t argv=%q err=%v", command, o.quotaChoiceReset, o.args, err)
		}
	}
}
